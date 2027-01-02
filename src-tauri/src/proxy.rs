use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::Manager;
use tauri_plugin_http::reqwest;

use crate::bridge::write_secure_file_0600;
use crate::net_security::is_public_ip;

const CREDENTIALS_FILENAME: &str = "proxy-credentials.json";
const MAX_FORWARDER_HEAD_BYTES: usize = 64 * 1024;
const FORWARDER_IO_TIMEOUT: Duration = Duration::from_secs(30);
const FORWARDER_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CONCURRENT_FORWARDER_CONNS: usize = 128;
pub const MAX_PROXIES: usize = 64;
pub const MAX_RULES: usize = 256;
pub const MAX_CREDENTIALS_BYTES: u64 = 128 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProxyProtocol {
    Http,
    Https,
}

impl ProxyProtocol {
    pub fn as_str(self) -> &'static str {
        match self {
            ProxyProtocol::Http => "http",
            ProxyProtocol::Https => "https",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ProxyDefaultMode {
    #[default]
    Direct,
    Proxy,
    Pool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyEntry {
    pub id: String,
    pub name: String,
    pub protocol: ProxyProtocol,
    pub host: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default)]
    pub has_password: bool,
    pub enabled: bool,
    #[serde(default)]
    pub priority: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyRule {
    pub id: String,
    pub pattern: String,
    /// "direct" | "pool" | <proxyId>
    pub target: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConfig {
    pub enabled: bool,
    #[serde(default)]
    pub allow_local_proxy: bool,
    #[serde(default)]
    pub default_mode: ProxyDefaultMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_proxy_id: Option<String>,
    #[serde(default)]
    pub proxies: Vec<ProxyEntry>,
    #[serde(default)]
    pub rules: Vec<ProxyRule>,
}

impl Default for ProxyConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            allow_local_proxy: false,
            default_mode: ProxyDefaultMode::Direct,
            default_proxy_id: None,
            proxies: Vec::new(),
            rules: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConfigStatus {
    pub config: ProxyConfig,
    pub revision: u64,
    pub credential_backend: &'static str,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredCredential {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    username: Option<String>,
    password: String,
}

#[derive(Debug, Clone)]
pub struct ResolvedProxy {
    pub id: String,
    pub protocol: ProxyProtocol,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<String>,
    pub allow_local_proxy: bool,
}

impl ResolvedProxy {
    pub fn has_credentials(&self) -> bool {
        self.username.as_deref().is_some_and(|u| !u.is_empty())
            || self.password.as_deref().is_some_and(|p| !p.is_empty())
    }

    pub fn host_for_url(&self) -> String {
        if self.host.contains(':') && !self.host.starts_with('[') {
            format!("[{}]", self.host)
        } else {
            self.host.clone()
        }
    }

    /// Formats the proxy URL WITHOUT credentials (safe for logs/UI).
    pub fn sanitized_url(&self) -> String {
        format!(
            "{}://{}:{}",
            self.protocol.as_str(),
            self.host_for_url(),
            self.port
        )
    }

    /// Formats the proxy URL WITH credentials for trusted internal consumers
    /// (e.g. `0600` temp yt-dlp config file). Never log this string.
    pub fn url_with_credentials(&self) -> String {
        let host = self.host_for_url();
        let scheme = self.protocol.as_str();
        match (self.username.as_deref(), self.password.as_deref()) {
            (Some(u), Some(p)) if !u.is_empty() || !p.is_empty() => {
                format!(
                    "{}://{}:{}@{}:{}",
                    scheme,
                    percent_encode_userinfo(u),
                    percent_encode_userinfo(p),
                    host,
                    self.port
                )
            }
            (None, Some(p)) if !p.is_empty() => {
                format!(
                    "{}://:{}@{}:{}",
                    scheme,
                    percent_encode_userinfo(p),
                    host,
                    self.port
                )
            }
            (Some(u), None) if !u.is_empty() => {
                format!(
                    "{}://{}@{}:{}",
                    scheme,
                    percent_encode_userinfo(u),
                    host,
                    self.port
                )
            }
            _ => format!("{}://{}:{}", scheme, host, self.port),
        }
    }

    pub fn to_reqwest_proxy(&self) -> Result<reqwest::Proxy, String> {
        let mut proxy = reqwest::Proxy::all(self.sanitized_url()).map_err(|e| {
            format!(
                "Invalid proxy URL '{}': {}",
                self.sanitized_url(),
                redact_proxy_userinfo(&e.to_string())
            )
        })?;
        if let Some(ref user) = self.username {
            let pass = self.password.as_deref().unwrap_or("");
            if !user.is_empty() || !pass.is_empty() {
                proxy = proxy.basic_auth(user, pass);
            }
        }
        Ok(proxy)
    }
}

fn percent_encode_userinfo(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let is_unreserved =
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~');
        if is_unreserved {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

/// Redacts `user:pass@` userinfo from any URLs appearing in error or log messages.
pub fn redact_proxy_userinfo(input: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let mut remaining = input;

    while let Some(scheme_pos) = remaining.find("://") {
        let prefix_end = scheme_pos + 3;
        result.push_str(&remaining[..prefix_end]);
        let after_scheme = &remaining[prefix_end..];

        // Find end of authority (first '/', '?', '#', whitespace, or quotes)
        let auth_end = after_scheme
            .find(['/', '?', '#', ' ', '\t', '\r', '\n', '"', '\'', ')'])
            .unwrap_or(after_scheme.len());
        let authority = &after_scheme[..auth_end];

        if let Some(at_pos) = authority.rfind('@') {
            result.push_str("[REDACTED]@");
            result.push_str(&authority[at_pos + 1..]);
        } else {
            result.push_str(authority);
        }
        remaining = &after_scheme[auth_end..];
    }

    result.push_str(remaining);
    result
}

pub(crate) fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn validate_proxy_id(id: &str) -> Result<(), String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err("Proxy ID must be between 1 and 64 characters".to_string());
    }
    if trimmed == "direct" || trimmed == "pool" {
        return Err(format!("Proxy ID '{}' is reserved", trimmed));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("Proxy ID must contain only ASCII letters, digits, '_' or '-'".to_string());
    }
    Ok(())
}

fn is_obfuscated_ip_literal(host: &str) -> bool {
    let labels: Vec<&str> = host.split('.').collect();
    if labels.is_empty() {
        return false;
    }
    let all_numeric_or_hex = labels.iter().all(|l| {
        if let Some(hex) = l.strip_prefix("0x").or_else(|| l.strip_prefix("0X")) {
            !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit())
        } else {
            !l.is_empty() && l.bytes().all(|b| b.is_ascii_digit())
        }
    });
    all_numeric_or_hex
}

fn is_valid_rfc_hostname(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    host.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

pub fn validate_proxy_entry(entry: &ProxyEntry, allow_local_proxy: bool) -> Result<(), String> {
    validate_proxy_id(&entry.id)?;

    let name = entry.name.trim();
    if name.is_empty() || name.len() > 128 || name.chars().any(|c| c.is_control()) {
        return Err(format!("Proxy '{}': invalid name", entry.id));
    }

    if entry.port == 0 {
        return Err(format!(
            "Proxy '{}': port must be between 1 and 65535",
            entry.name
        ));
    }

    let host_raw = entry.host.trim();
    if host_raw.is_empty() {
        return Err(format!("Proxy '{}': host must not be empty", entry.name));
    }
    if host_raw
        .chars()
        .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(format!(
            "Proxy '{}': host must not contain whitespace or control characters",
            entry.name
        ));
    }
    if host_raw.contains('@')
        || host_raw.contains('/')
        || host_raw.contains('\\')
        || host_raw.contains('?')
        || host_raw.contains('#')
        || host_raw.contains("://")
    {
        return Err(format!(
            "Proxy '{}': host must be a bare hostname or IP without scheme, path, or userinfo",
            entry.name
        ));
    }

    let unbracketed = host_raw
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');
    if unbracketed.is_empty() {
        return Err(format!("Proxy '{}': host must not be empty", entry.name));
    }

    let parsed_ip = unbracketed.parse::<IpAddr>().ok();
    if parsed_ip.is_none() {
        if unbracketed.contains(':') {
            return Err(format!(
                "Proxy '{}': host contains ':' but is not a valid IPv6 literal",
                entry.name
            ));
        }
        if is_obfuscated_ip_literal(unbracketed) {
            return Err(format!(
                "Proxy '{}': obfuscated or shorthand numeric IP literal '{}' is not allowed",
                entry.name, host_raw
            ));
        }
        if !is_valid_rfc_hostname(unbracketed) {
            return Err(format!(
                "Proxy '{}': host '{}' is not a valid hostname or IP address",
                entry.name, host_raw
            ));
        }
    }

    if !allow_local_proxy {
        let lower = unbracketed.to_ascii_lowercase();
        if lower == "localhost"
            || lower.ends_with(".localhost")
            || lower.ends_with(".local")
            || lower.ends_with(".internal")
        {
            return Err(format!(
                "Proxy '{}': local/private host '{}' is blocked unless 'Allow local/LAN proxy' is enabled",
                entry.name, host_raw
            ));
        }
        if let Some(ip) = parsed_ip {
            if !is_public_ip(ip) {
                return Err(format!(
                    "Proxy '{}': non-public IP '{}' is blocked unless 'Allow local/LAN proxy' is enabled",
                    entry.name, ip
                ));
            }
        }
    }

    if let Some(ref user) = entry.username {
        if user.chars().any(|c| c.is_control()) || user.contains(':') {
            return Err(format!(
                "Proxy '{}': username must not contain ':' or control characters",
                entry.name
            ));
        }
    }

    Ok(())
}

pub fn validate_proxy_config(config: &ProxyConfig) -> Result<(), String> {
    if config.proxies.len() > MAX_PROXIES {
        return Err(format!(
            "Too many proxies configured (maximum is {})",
            MAX_PROXIES
        ));
    }
    if config.rules.len() > MAX_RULES {
        return Err(format!(
            "Too many routing rules configured (maximum is {})",
            MAX_RULES
        ));
    }

    let mut seen_ids = std::collections::HashSet::new();
    for entry in &config.proxies {
        validate_proxy_entry(entry, config.allow_local_proxy)?;
        if !seen_ids.insert(entry.id.as_str()) {
            return Err(format!("Duplicate proxy ID '{}'", entry.id));
        }
    }

    let mut seen_rule_ids = std::collections::HashSet::new();
    for rule in &config.rules {
        let rid = rule.id.trim();
        if rid.is_empty() || rid.len() > 64 {
            return Err("Rule ID must be between 1 and 64 characters".to_string());
        }
        if !seen_rule_ids.insert(rid) {
            return Err(format!("Duplicate rule ID '{}'", rid));
        }
        let pattern = rule.pattern.trim();
        if pattern.is_empty()
            || pattern.len() > 253
            || pattern.chars().any(|c| c.is_whitespace() || c.is_control())
            || pattern.contains("://")
            || pattern.contains('/')
        {
            return Err(format!("Invalid domain rule pattern '{}'", rule.pattern));
        }
        let target = rule.target.trim();
        if target != "direct" && target != "pool" && !seen_ids.contains(target) {
            return Err(format!(
                "Rule '{}' references unknown proxy ID '{}'",
                rule.pattern, target
            ));
        }
    }

    if config.default_mode == ProxyDefaultMode::Proxy {
        let pid = config.default_proxy_id.as_deref().map(str::trim);
        match pid {
            Some(id) if !id.is_empty() => {
                if !seen_ids.contains(id) {
                    return Err(format!("Default proxy ID '{}' does not exist", id));
                }
            }
            _ if config.enabled => {
                return Err(
                    "Default proxy ID is required when defaultMode is 'proxy' and proxy routing is enabled"
                        .to_string(),
                );
            }
            _ => {}
        }
    }

    Ok(())
}

/// Checks raw JSON before typed deserialization so `socks5` yields a clear Gate G3 message.
pub fn parse_and_validate_proxy_config_json(
    raw: &serde_json::Value,
) -> Result<ProxyConfig, String> {
    if let Some(proxies) = raw.get("proxies").and_then(|v| v.as_array()) {
        for p in proxies {
            if let Some(proto) = p.get("protocol").and_then(|v| v.as_str()) {
                if proto.eq_ignore_ascii_case("socks5") || proto.eq_ignore_ascii_case("socks4") {
                    return Err(
                        "SOCKS5/SOCKS4 proxies are not enabled in this build (requires Gate G3 feature approval). Use 'http' or 'https'.".to_string(),
                    );
                }
            }
        }
    }
    let config: ProxyConfig = serde_json::from_value(raw.clone())
        .map_err(|e| format!("Invalid proxy configuration: {}", e))?;
    validate_proxy_config(&config)?;
    Ok(config)
}

/// Matches a domain rule pattern (`example.com` or `*.example.com`, case-insensitive).
pub fn match_domain_pattern(pattern: &str, host: &str) -> bool {
    let pat = pattern.trim().trim_end_matches('.').to_ascii_lowercase();
    let h = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();

    if pat.is_empty() || h.is_empty() {
        return false;
    }

    if let Some(suffix) = pat.strip_prefix("*.") {
        if suffix.is_empty() {
            return false;
        }
        // Matches subdomains like `sub.example.com` or `a.b.example.com`, not `notexample.com`
        h.len() > suffix.len() + 1
            && h.ends_with(suffix)
            && h.as_bytes()[h.len() - suffix.len() - 1] == b'.'
    } else {
        h == pat
    }
}

fn load_credentials_file(path: &Path) -> HashMap<String, StoredCredential> {
    let Ok(link_meta) = std::fs::symlink_metadata(path) else {
        return HashMap::new();
    };
    if link_meta.file_type().is_symlink() || !link_meta.is_file() {
        log::warn!(
            "Refusing to read proxy credentials from non-regular file or symlink '{}'",
            path.display()
        );
        return HashMap::new();
    }

    let mut open_opts = std::fs::OpenOptions::new();
    open_opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.custom_flags(libc::O_NOFOLLOW);
    }
    let Ok(file) = open_opts.open(path) else {
        return HashMap::new();
    };
    let Ok(fd_meta) = file.metadata() else {
        return HashMap::new();
    };
    if !fd_meta.is_file() {
        return HashMap::new();
    }
    let mut bytes = Vec::new();
    if file
        .take(MAX_CREDENTIALS_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return HashMap::new();
    }
    if bytes.len() as u64 > MAX_CREDENTIALS_BYTES {
        log::warn!(
            "Refusing to load oversized proxy credentials file '{}' (> {} bytes)",
            path.display(),
            MAX_CREDENTIALS_BYTES
        );
        return HashMap::new();
    }
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn save_credentials_file(
    path: &Path,
    creds: &HashMap<String, StoredCredential>,
) -> Result<(), String> {
    let serialized = serde_json::to_vec_pretty(creds)
        .map_err(|e| format!("Failed to serialize proxy credentials: {}", e))?;
    write_secure_file_0600(path, &serialized)
}

struct ForwarderInstance {
    port: u16,
    revision: u64,
    auth_token: String,
    shutdown: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

impl ForwarderInstance {
    fn shutdown(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        // Unblock TcpListener::accept immediately via loopback connect (best-effort).
        let _ = TcpStream::connect_timeout(
            &SocketAddr::from(([127, 0, 0, 1], self.port)),
            Duration::from_millis(100),
        );
        if let Some(handle) = self.handle.take() {
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            while !handle.is_finished() && std::time::Instant::now() < deadline {
                thread::sleep(Duration::from_millis(5));
            }
            if handle.is_finished() {
                let _ = handle.join();
            } else {
                log::warn!(
                    "Proxy forwarder thread on port {} did not exit within shutdown timeout",
                    self.port
                );
            }
        }
    }
}

impl Drop for ForwarderInstance {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4)
}

pub(crate) type DnsResolverRef = dyn Fn(&str, u16) -> Result<Vec<SocketAddr>, String> + Send + Sync;
pub(crate) type DnsResolverFn = Arc<DnsResolverRef>;
pub(crate) type ConnectFn =
    Arc<dyn Fn(&SocketAddr, Duration) -> io::Result<TcpStream> + Send + Sync>;

#[derive(Clone)]
pub(crate) struct ForwarderUpstream {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) auth_header: Option<String>,
    pub(crate) allow_local_proxy: bool,
}

fn system_dns_resolver(host: &str, port: u16) -> Result<Vec<SocketAddr>, String> {
    let lookup_host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');
    (lookup_host, port)
        .to_socket_addrs()
        .map(|iter| iter.collect())
        .map_err(|e| format!("Failed to resolve host '{}': {}", host, e))
}

fn default_connect_timeout(addr: &SocketAddr, timeout: Duration) -> io::Result<TcpStream> {
    TcpStream::connect_timeout(addr, timeout)
}

/// Resolves `(host, port)` ONCE via `resolver`, rejects obfuscated IP literals,
/// empty results, or ANY non-public IP (preventing mixed A/AAAA and DNS-rebinding TOCTOU),
/// and returns the exact pinned `SocketAddr`s to dial.
pub(crate) fn resolve_and_pin_public_addrs(
    host: &str,
    port: u16,
    resolver: &DnsResolverRef,
) -> Result<Vec<SocketAddr>, String> {
    let lookup_host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');
    if lookup_host.is_empty() {
        return Err("Empty host".to_string());
    }
    if lookup_host.parse::<IpAddr>().is_err() && is_obfuscated_ip_literal(lookup_host) {
        return Err(format!("Blocked obfuscated IP literal '{}'", host));
    }
    let addrs = resolver(lookup_host, port)?;
    if addrs.is_empty() {
        return Err(format!("Host '{}' resolved to no addresses", host));
    }
    for addr in &addrs {
        if !is_public_ip(addr.ip()) {
            return Err(format!(
                "Blocked non-public IP '{}' resolved for host '{}'",
                addr.ip(),
                host
            ));
        }
    }
    Ok(addrs)
}

pub(crate) fn resolve_checked_upstream_addrs(
    host: &str,
    port: u16,
    allow_local_proxy: bool,
) -> Result<Vec<SocketAddr>, String> {
    if !allow_local_proxy {
        return resolve_and_pin_public_addrs(host, port, &system_dns_resolver);
    }
    let addrs = system_dns_resolver(host, port)?;
    if addrs.is_empty() {
        return Err("Upstream proxy host resolved to no addresses".to_string());
    }
    Ok(addrs)
}

fn is_http_status_200(resp_head: &str) -> bool {
    let Some(status_line) = resp_head.lines().next() else {
        return false;
    };
    let mut parts = status_line.split_whitespace();
    let Some(version) = parts.next() else {
        return false;
    };
    let Some(code) = parts.next() else {
        return false;
    };
    version.starts_with("HTTP/1.") && code == "200"
}

/// Validates HTTP/1.x header lines per RFC 9112 §5.1: every non-empty header line
/// must contain `:`, have a non-empty field-name, and contain no ASCII whitespace
/// in the field-name (which also rejects obsolete line folding / leading whitespace).
fn validate_header_lines(header_lines: &[&str]) -> bool {
    for line in header_lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, _val)) = line.split_once(':') else {
            return false;
        };
        if name.is_empty() || name.bytes().any(|b| b.is_ascii_whitespace()) {
            return false;
        }
    }
    true
}

fn has_disallowed_browser_origin_headers(lines: &[&str]) -> bool {
    lines.iter().any(|line| {
        let Some((name, _)) = line.split_once(':') else {
            return false;
        };
        let trimmed = name.trim();
        trimmed.eq_ignore_ascii_case("origin")
            || trimmed.eq_ignore_ascii_case("sec-fetch-site")
            || trimmed.eq_ignore_ascii_case("sec-fetch-mode")
    })
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn has_valid_proxy_auth(header_lines: &[&str], expected_b64_token: &str) -> bool {
    let mut found = false;
    for line in header_lines {
        if let Some((name, val)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("proxy-authorization") {
                if found {
                    return false;
                }
                let Some((scheme, credentials)) = val.trim().split_once(' ') else {
                    return false;
                };
                if !scheme.eq_ignore_ascii_case("basic") {
                    return false;
                }
                if !constant_time_eq(credentials.trim().as_bytes(), expected_b64_token.as_bytes()) {
                    return false;
                }
                found = true;
            }
        }
    }
    found
}

fn is_valid_http_token(s: &str) -> bool {
    !s.is_empty()
        && s.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
}

fn parse_strict_request_line(line: &str) -> Option<(&str, &str, &str)> {
    let mut parts = line.split(' ');
    let method = parts.next()?;
    let target = parts.next()?;
    let version = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if !is_valid_http_token(method) || target.is_empty() {
        return None;
    }
    if version != "HTTP/1.1" && version != "HTTP/1.0" {
        return None;
    }
    Some((method, target, version))
}

fn parse_strict_connect_target(target: &str) -> Option<(String, u16)> {
    if target.contains('/')
        || target.contains('?')
        || target.contains('#')
        || target.contains('@')
        || target.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    let (host_part, port_str) = if let Some(rest) = target.strip_prefix('[') {
        let (ipv6, after) = rest.split_once("]:")?;
        if ipv6.is_empty() || ipv6.contains('[') || ipv6.contains(']') {
            return None;
        }
        (format!("[{}]", ipv6), after)
    } else {
        let (h, p) = target.rsplit_once(':')?;
        if h.is_empty() || h.contains(':') || h.contains('[') || h.contains(']') {
            return None;
        }
        (h.to_string(), p)
    };
    if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port: u16 = port_str.parse().ok()?;
    if port == 0 {
        return None;
    }
    Some((host_part, port))
}

#[derive(Debug, PartialEq, Eq)]
enum RequestBodyFraming {
    None,
    ContentLength(u64),
    TransferEncoding,
}

fn parse_request_body_framing(header_lines: &[&str]) -> Result<RequestBodyFraming, &'static str> {
    let mut content_length: Option<u64> = None;
    let mut has_transfer_encoding = false;
    for line in header_lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, val)) = line.split_once(':') else {
            continue;
        };
        let trimmed_name = name.trim();
        if trimmed_name.eq_ignore_ascii_case("transfer-encoding") {
            has_transfer_encoding = true;
        } else if trimmed_name.eq_ignore_ascii_case("content-length") {
            let trimmed_val = val.trim();
            if trimmed_val.is_empty() || !trimmed_val.bytes().all(|b| b.is_ascii_digit()) {
                return Err("invalid Content-Length");
            }
            let parsed: u64 = trimmed_val.parse().map_err(|_| "Content-Length overflow")?;
            if let Some(prev) = content_length {
                if prev != parsed {
                    return Err("conflicting Content-Length");
                }
            } else {
                content_length = Some(parsed);
            }
        }
    }
    if has_transfer_encoding && content_length.is_some() {
        return Err("both Content-Length and Transfer-Encoding");
    }
    if has_transfer_encoding {
        Ok(RequestBodyFraming::TransferEncoding)
    } else if let Some(n) = content_length {
        Ok(RequestBodyFraming::ContentLength(n))
    } else {
        Ok(RequestBodyFraming::None)
    }
}

fn build_canonical_host_header(parsed_target: &reqwest::Url) -> Option<String> {
    let host_str = parsed_target.host_str()?;
    let mut out = String::with_capacity(host_str.len() + 8);
    out.push_str(host_str);
    if let Some(port) = parsed_target.port() {
        out.push(':');
        out.push_str(&port.to_string());
    }
    Some(out)
}

fn collect_connection_tokens(header_lines: &[&str]) -> Vec<String> {
    let mut tokens = Vec::new();
    for line in header_lines {
        if let Some((name, val)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("connection") {
                for tok in val.split(',') {
                    let t = tok.trim().to_ascii_lowercase();
                    if !t.is_empty() {
                        tokens.push(t);
                    }
                }
            }
        }
    }
    tokens
}

fn build_direct_origin_request(
    method: &str,
    parsed_target: &reqwest::Url,
    version: &str,
    header_lines: &[&str],
    head_len: usize,
) -> String {
    let mut origin_target = parsed_target.path().to_string();
    if origin_target.is_empty() {
        origin_target.push('/');
    }
    if let Some(q) = parsed_target.query() {
        origin_target.push('?');
        origin_target.push_str(q);
    }
    let conn_tokens = collect_connection_tokens(header_lines);
    let mut rebuilt = String::with_capacity(head_len + 64);
    rebuilt.push_str(method);
    rebuilt.push(' ');
    rebuilt.push_str(&origin_target);
    rebuilt.push(' ');
    rebuilt.push_str(version);
    rebuilt.push_str("\r\n");

    if let Some(canonical_host) = build_canonical_host_header(parsed_target) {
        rebuilt.push_str("Host: ");
        rebuilt.push_str(&canonical_host);
        rebuilt.push_str("\r\n");
    }

    for line in header_lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, _)) = line.split_once(':') else {
            continue;
        };
        let trimmed_name = name.trim();
        let lower = trimmed_name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host" | "keep-alive" | "proxy-authorization" | "proxy-connection" | "connection"
        ) || conn_tokens.iter().any(|t| t == &lower)
        {
            continue;
        }
        rebuilt.push_str(line);
        rebuilt.push_str("\r\n");
    }
    rebuilt.push_str("Connection: close\r\n\r\n");
    rebuilt
}

fn relay_bidirectional(mut client: TcpStream, mut upstream: TcpStream, thread_name: &str) {
    // Clear read timeouts for active relays so long downloads or silent clients
    // do not trigger premature FIN/EOF after the header handshake timeout.
    let _ = client.set_read_timeout(None);
    let _ = upstream.set_read_timeout(None);
    let (Ok(mut c_read), Ok(mut u_write)) = (client.try_clone(), upstream.try_clone()) else {
        return;
    };
    let t1 = match thread::Builder::new()
        .name(thread_name.to_string())
        .spawn(move || {
            let _ = io::copy(&mut c_read, &mut u_write);
            let _ = u_write.shutdown(std::net::Shutdown::Write);
        }) {
        Ok(h) => h,
        Err(err) => {
            log::warn!("Failed to spawn proxy copy thread: {}", err);
            let _ = client.shutdown(std::net::Shutdown::Both);
            let _ = upstream.shutdown(std::net::Shutdown::Both);
            return;
        }
    };
    let _ = io::copy(&mut upstream, &mut client);
    // Upstream has finished sending EOF. Shut down both directions on client so
    // the client->upstream copy thread unblocks promptly instead of waiting forever
    // on a half-open peer socket.
    let _ = client.shutdown(std::net::Shutdown::Both);
    let _ = t1.join();
}

fn forward_http_response_only(
    mut client: TcpStream,
    mut upstream: TcpStream,
    framing: RequestBodyFraming,
    leftover: &[u8],
    thread_name: &str,
) {
    let _ = client.set_read_timeout(None);
    let _ = upstream.set_read_timeout(None);
    match framing {
        RequestBodyFraming::None => {
            let _ = io::copy(&mut upstream, &mut client);
            let _ = client.shutdown(std::net::Shutdown::Write);
        }
        RequestBodyFraming::ContentLength(total) => {
            let leftover_len = leftover.len() as u64;
            if !leftover.is_empty() && upstream.write_all(leftover).is_err() {
                return;
            }
            let remaining = total.saturating_sub(leftover_len);
            if remaining == 0 {
                let _ = io::copy(&mut upstream, &mut client);
                let _ = client.shutdown(std::net::Shutdown::Write);
                return;
            }
            let (Ok(c_read), Ok(mut u_write)) = (client.try_clone(), upstream.try_clone()) else {
                return;
            };
            let t1 = match thread::Builder::new()
                .name(thread_name.to_string())
                .spawn(move || {
                    let mut limited = c_read.take(remaining);
                    let _ = io::copy(&mut limited, &mut u_write);
                    let _ = u_write.shutdown(std::net::Shutdown::Write);
                }) {
                Ok(h) => h,
                Err(err) => {
                    log::warn!("Failed to spawn proxy body copy thread: {}", err);
                    let _ = client.shutdown(std::net::Shutdown::Both);
                    let _ = upstream.shutdown(std::net::Shutdown::Both);
                    return;
                }
            };
            let _ = io::copy(&mut upstream, &mut client);
            let _ = client.shutdown(std::net::Shutdown::Both);
            let _ = t1.join();
        }
        RequestBodyFraming::TransferEncoding => {
            if !leftover.is_empty() && upstream.write_all(leftover).is_err() {
                return;
            }
            relay_bidirectional(client, upstream, thread_name);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_forwarder_connection(
    mut client: TcpStream,
    upstream: Option<ForwarderUpstream>,
    expected_client_auth: String,
    resolver: DnsResolverFn,
    dialer: ConnectFn,
    active_conns: Arc<AtomicUsize>,
) {
    struct ConnGuard(Arc<AtomicUsize>);
    impl Drop for ConnGuard {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::AcqRel);
        }
    }
    let _guard = ConnGuard(active_conns);

    let _ = client.set_read_timeout(Some(FORWARDER_IO_TIMEOUT));
    let _ = client.set_write_timeout(Some(FORWARDER_IO_TIMEOUT));

    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        match client.read(&mut chunk) {
            Ok(0) => return,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if let Some(pos) = find_header_end(&buf) {
                    break pos;
                }
                if buf.len() > MAX_FORWARDER_HEAD_BYTES {
                    let _ =
                        client.write_all(b"HTTP/1.1 431 Request Header Fields Too Large\r\n\r\n");
                    return;
                }
            }
            Err(_) => return,
        }
    };

    let head_bytes = &buf[..header_end - 4];
    let leftover = &buf[header_end..];
    let head_str = String::from_utf8_lossy(head_bytes);
    let lines: Vec<&str> = head_str.split("\r\n").collect();
    if lines.is_empty() {
        let _ = client.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
        return;
    }
    // Reject bare CR/LF inside any header line (request smuggling defense).
    if lines.iter().any(|l| l.contains('\r') || l.contains('\n')) {
        let _ = client.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
        return;
    }
    let header_lines = &lines[1..];
    if !validate_header_lines(header_lines) {
        let _ = client.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
        return;
    }
    if has_disallowed_browser_origin_headers(header_lines) {
        let _ = client.write_all(b"HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
    }
    if !has_valid_proxy_auth(header_lines, &expected_client_auth) {
        let _ = client.write_all(
            b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"PDM\"\r\n\r\n",
        );
        return;
    }

    let request_line = lines[0];
    let Some((method, target, version)) = parse_strict_request_line(request_line) else {
        let _ = client.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
        return;
    };

    let is_connect = method.eq_ignore_ascii_case("CONNECT");
    let canonical_connect_target = if is_connect {
        let Some((connect_host, connect_port)) = parse_strict_connect_target(target) else {
            let _ = client.write_all(b"HTTP/1.1 403 Forbidden\r\n\r\n");
            return;
        };
        Some(format!("{}:{}", connect_host, connect_port))
    } else {
        None
    };
    let body_framing = if !is_connect {
        let framing = match parse_request_body_framing(header_lines) {
            Ok(f) => f,
            Err(_) => {
                let _ = client.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
                return;
            }
        };
        match framing {
            RequestBodyFraming::None if !leftover.is_empty() => {
                let _ = client.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
                return;
            }
            RequestBodyFraming::ContentLength(n) if (leftover.len() as u64) > n => {
                let _ = client.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
                return;
            }
            _ => framing,
        }
    } else {
        RequestBodyFraming::None
    };
    let target_url_to_validate = if let Some(ref canon) = canonical_connect_target {
        format!("https://{}", canon)
    } else {
        target.to_string()
    };
    let parsed_target =
        match crate::net_security::validate_public_url_syntax(&target_url_to_validate) {
            Ok(u) => u,
            Err(_) => {
                let _ = client.write_all(b"HTTP/1.1 403 Forbidden\r\n\r\n");
                return;
            }
        };
    let Some(target_host) = parsed_target.host_str() else {
        let _ = client.write_all(b"HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
    };
    let target_port = parsed_target
        .port_or_known_default()
        .unwrap_or(if is_connect { 443 } else { 80 });

    match upstream {
        None => {
            if !is_connect && parsed_target.scheme() != "http" {
                let _ = client.write_all(b"HTTP/1.1 403 Forbidden\r\n\r\n");
                return;
            }
            // Direct egress mode: resolve DNS ONCE, verify every returned IP is public,
            // and dial the exact pinned SocketAddr (no second DNS lookup / TOCTOU).
            let pinned_addrs =
                match resolve_and_pin_public_addrs(target_host, target_port, resolver.as_ref()) {
                    Ok(a) => a,
                    Err(_) => {
                        let _ = client.write_all(b"HTTP/1.1 403 Forbidden\r\n\r\n");
                        return;
                    }
                };
            let mut origin_opt = None;
            for addr in pinned_addrs {
                if let Ok(s) = dialer(&addr, FORWARDER_CONNECT_TIMEOUT) {
                    origin_opt = Some(s);
                    break;
                }
            }
            let Some(mut origin) = origin_opt else {
                let _ = client.write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n");
                return;
            };
            let _ = origin.set_read_timeout(Some(FORWARDER_IO_TIMEOUT));
            let _ = origin.set_write_timeout(Some(FORWARDER_IO_TIMEOUT));

            if is_connect {
                if client
                    .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    .is_err()
                {
                    return;
                }
                if !leftover.is_empty() && origin.write_all(leftover).is_err() {
                    return;
                }
                relay_bidirectional(client, origin, "pdm-egress-connect-copy");
            } else {
                let rebuilt = build_direct_origin_request(
                    method,
                    &parsed_target,
                    version,
                    header_lines,
                    head_bytes.len(),
                );
                if origin.write_all(rebuilt.as_bytes()).is_err() {
                    return;
                }
                forward_http_response_only(
                    client,
                    origin,
                    body_framing,
                    leftover,
                    "pdm-egress-http-copy",
                );
            }
        }
        Some(up) => {
            if !up.allow_local_proxy
                && resolve_and_pin_public_addrs(target_host, target_port, resolver.as_ref())
                    .is_err()
            {
                let _ = client.write_all(b"HTTP/1.1 403 Forbidden\r\n\r\n");
                return;
            }

            let mut rebuilt = String::with_capacity(head_bytes.len() + 128);
            if let Some(ref canon) = canonical_connect_target {
                rebuilt.push_str("CONNECT ");
                rebuilt.push_str(canon);
                rebuilt.push_str(" HTTP/1.1\r\n");
            } else {
                rebuilt.push_str(request_line);
                rebuilt.push_str("\r\n");
            }
            for line in header_lines {
                if line.is_empty() {
                    continue;
                }
                let Some((name, _)) = line.split_once(':') else {
                    continue;
                };
                let trimmed_name = name.trim();
                if trimmed_name.eq_ignore_ascii_case("proxy-authorization")
                    || trimmed_name.eq_ignore_ascii_case("proxy-connection")
                    || (!is_connect && trimmed_name.eq_ignore_ascii_case("connection"))
                {
                    continue;
                }
                rebuilt.push_str(line);
                rebuilt.push_str("\r\n");
            }
            if let Some(ref auth) = up.auth_header {
                rebuilt.push_str("Proxy-Authorization: ");
                rebuilt.push_str(auth);
                rebuilt.push_str("\r\n");
            }
            if !is_connect {
                rebuilt.push_str("Connection: close\r\n");
            }
            rebuilt.push_str("\r\n");

            let upstream_addrs = if !up.allow_local_proxy {
                resolve_and_pin_public_addrs(&up.host, up.port, resolver.as_ref())
            } else {
                let lookup = resolver(&up.host, up.port);
                match lookup {
                    Ok(addrs) if !addrs.is_empty() => Ok(addrs),
                    Ok(_) => Err("Upstream proxy host resolved to no addresses".to_string()),
                    Err(e) => Err(e),
                }
            };
            let upstream_addrs = match upstream_addrs {
                Ok(a) => a,
                Err(_) => {
                    let _ = client.write_all(b"HTTP/1.1 403 Forbidden\r\n\r\n");
                    return;
                }
            };

            let mut upstream_opt = None;
            for addr in upstream_addrs {
                if let Ok(s) = dialer(&addr, FORWARDER_CONNECT_TIMEOUT) {
                    upstream_opt = Some(s);
                    break;
                }
            }
            let Some(mut upstream_stream) = upstream_opt else {
                let _ = client.write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n");
                return;
            };
            let _ = upstream_stream.set_read_timeout(Some(FORWARDER_IO_TIMEOUT));
            let _ = upstream_stream.set_write_timeout(Some(FORWARDER_IO_TIMEOUT));

            if upstream_stream.write_all(rebuilt.as_bytes()).is_err() {
                return;
            }

            if is_connect {
                // Do NOT forward leftover client bytes until upstream responds HTTP/1.x 200.
                let mut resp_buf = Vec::with_capacity(1024);
                let resp_end = loop {
                    match upstream_stream.read(&mut chunk) {
                        Ok(0) => return,
                        Ok(n) => {
                            resp_buf.extend_from_slice(&chunk[..n]);
                            if let Some(pos) = find_header_end(&resp_buf) {
                                break pos;
                            }
                            if resp_buf.len() > MAX_FORWARDER_HEAD_BYTES {
                                return;
                            }
                        }
                        Err(_) => return,
                    }
                };
                if client.write_all(&resp_buf).is_err() {
                    return;
                }
                let status_head = String::from_utf8_lossy(&resp_buf[..resp_end]);
                if !is_http_status_200(&status_head) {
                    return;
                }
                if !leftover.is_empty() && upstream_stream.write_all(leftover).is_err() {
                    return;
                }
                relay_bidirectional(client, upstream_stream, "pdm-proxy-fwd-connect-copy");
            } else {
                forward_http_response_only(
                    client,
                    upstream_stream,
                    body_framing,
                    leftover,
                    "pdm-proxy-fwd-copy",
                );
            }
        }
    }
}

fn spawn_forwarder_with_deps(
    thread_label: &str,
    upstream: Option<ForwarderUpstream>,
    revision: u64,
    resolver: DnsResolverFn,
    dialer: ConnectFn,
) -> Result<ForwarderInstance, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Failed to bind loopback proxy forwarder: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read forwarder port: {}", e))?
        .port();

    let auth_token = crate::bridge::generate_ephemeral_token()
        .map_err(|e| format!("Failed to generate proxy forwarder token: {}", e))?;
    let expected_client_auth = base64_encode(format!("pdm:{}", auth_token).as_bytes());

    let shutdown = Arc::new(AtomicBool::new(false));
    let shutdown_for_thread = Arc::clone(&shutdown);
    let active_conns = Arc::new(AtomicUsize::new(0));
    let handle = thread::Builder::new()
        .name(format!("pdm-proxy-fwd-{}", thread_label))
        .spawn(move || loop {
            if shutdown_for_thread.load(Ordering::Acquire) {
                break;
            }
            let stream = match listener.accept() {
                Ok((s, _)) => s,
                Err(ref e) if e.kind() == io::ErrorKind::Interrupted => {
                    continue;
                }
                Err(_) => {
                    if shutdown_for_thread.load(Ordering::Acquire) {
                        break;
                    }
                    thread::sleep(Duration::from_millis(10));
                    continue;
                }
            };
            if shutdown_for_thread.load(Ordering::Acquire) {
                break;
            }
            if active_conns.load(Ordering::Acquire) >= MAX_CONCURRENT_FORWARDER_CONNS {
                continue;
            }
            active_conns.fetch_add(1, Ordering::AcqRel);
            let up = upstream.clone();
            let client_auth = expected_client_auth.clone();
            let res = Arc::clone(&resolver);
            let dial = Arc::clone(&dialer);
            let conns = Arc::clone(&active_conns);
            let spawn_res = thread::Builder::new()
                .name("pdm-proxy-fwd-conn".to_string())
                .spawn(move || {
                    handle_forwarder_connection(stream, up, client_auth, res, dial, conns);
                });
            if spawn_res.is_err() {
                active_conns.fetch_sub(1, Ordering::AcqRel);
            }
        })
        .map_err(|e| format!("Failed to spawn proxy forwarder thread: {}", e))?;

    Ok(ForwarderInstance {
        port,
        revision,
        auth_token,
        shutdown,
        handle: Some(handle),
    })
}

fn spawn_forwarder(proxy: &ResolvedProxy, revision: u64) -> Result<ForwarderInstance, String> {
    let auth_header = if proxy.has_credentials() {
        let user = proxy.username.as_deref().unwrap_or("");
        let pass = proxy.password.as_deref().unwrap_or("");
        Some(format!(
            "Basic {}",
            base64_encode(format!("{}:{}", user, pass).as_bytes())
        ))
    } else {
        None
    };
    spawn_forwarder_with_deps(
        &proxy.id,
        Some(ForwarderUpstream {
            host: proxy.host.clone(),
            port: proxy.port,
            auth_header,
            allow_local_proxy: proxy.allow_local_proxy,
        }),
        revision,
        Arc::new(system_dns_resolver),
        Arc::new(default_connect_timeout),
    )
}

fn spawn_direct_egress(revision: u64) -> Result<ForwarderInstance, String> {
    spawn_forwarder_with_deps(
        "egress",
        None,
        revision,
        Arc::new(system_dns_resolver),
        Arc::new(default_connect_timeout),
    )
}

pub struct ProxyRouterState {
    config: RwLock<ProxyConfig>,
    credentials: RwLock<HashMap<String, StoredCredential>>,
    credentials_path: RwLock<Option<PathBuf>>,
    forwarders: Mutex<HashMap<String, ForwarderInstance>>,
    direct_egress: Mutex<Option<ForwarderInstance>>,
    revision: AtomicU64,
    pool_cursor: AtomicUsize,
}

impl Default for ProxyRouterState {
    fn default() -> Self {
        Self {
            config: RwLock::new(ProxyConfig::default()),
            credentials: RwLock::new(HashMap::new()),
            credentials_path: RwLock::new(None),
            forwarders: Mutex::new(HashMap::new()),
            direct_egress: Mutex::new(None),
            revision: AtomicU64::new(1),
            pool_cursor: AtomicUsize::new(0),
        }
    }
}

impl ProxyRouterState {
    pub fn init_with_config(&self, config: ProxyConfig, credentials_path: PathBuf) {
        let creds = load_credentials_file(&credentials_path);
        if let Ok(mut guard) = self.credentials_path.write() {
            *guard = Some(credentials_path);
        }
        if let Ok(mut guard) = self.credentials.write() {
            *guard = creds;
        }
        if let Ok(mut guard) = self.config.write() {
            *guard = config;
        }
        self.revision.fetch_add(1, Ordering::AcqRel);
    }

    pub fn revision(&self) -> u64 {
        self.revision.load(Ordering::Acquire)
    }

    pub fn set_config(&self, config: ProxyConfig) -> Result<ProxyConfigStatus, String> {
        validate_proxy_config(&config)?;
        let valid_ids: std::collections::HashSet<&str> =
            config.proxies.iter().map(|p| p.id.as_str()).collect();
        let cred_path = self.credentials_path.read().ok().and_then(|g| g.clone());
        {
            let mut cfg_guard = self
                .config
                .write()
                .map_err(|_| "Proxy config lock poisoned".to_string())?;
            let mut creds_guard = self
                .credentials
                .write()
                .map_err(|_| "Proxy credentials lock poisoned".to_string())?;
            if creds_guard.keys().any(|k| !valid_ids.contains(k.as_str())) {
                let mut next_creds = creds_guard.clone();
                next_creds.retain(|k, _| valid_ids.contains(k.as_str()));
                if let Some(ref path) = cred_path {
                    save_credentials_file(path, &next_creds)?;
                }
                *creds_guard = next_creds;
            }
            *cfg_guard = config;
        }
        let rev = self.revision.fetch_add(1, Ordering::AcqRel) + 1;
        self.shutdown_upstream_forwarders();
        Ok(self.build_status_with_rev(rev))
    }

    pub fn set_credential(
        &self,
        proxy_id: &str,
        username: Option<String>,
        password: String,
    ) -> Result<(), String> {
        validate_proxy_id(proxy_id)?;
        let normalized_user = username.and_then(|u| {
            let t = u.trim().to_string();
            if t.is_empty() {
                None
            } else {
                Some(t)
            }
        });
        if let Some(ref u) = normalized_user {
            if u.chars().any(|c| c.is_control()) || u.contains(':') {
                return Err("Username must not contain ':' or control characters".to_string());
            }
        }
        if !password.is_empty() && normalized_user.is_none() {
            return Err("Username is required when setting a proxy password".to_string());
        }
        if password.chars().any(|c| c.is_control()) {
            return Err("Password must not contain control characters".to_string());
        }

        let path = self
            .credentials_path
            .read()
            .ok()
            .and_then(|g| g.clone())
            .ok_or_else(|| "Proxy credential store path is not initialized".to_string())?;

        // Persist to disk BEFORE mutating in-memory state so failures leave memory consistent.
        // Hold config read lock across credential write to prevent racing with set_config pruning.
        let cfg_guard = self
            .config
            .read()
            .map_err(|_| "Proxy config lock poisoned".to_string())?;
        if !cfg_guard.proxies.iter().any(|p| p.id == proxy_id) {
            return Err(format!("Unknown proxy ID '{}'", proxy_id));
        }

        let mut creds = self
            .credentials
            .write()
            .map_err(|_| "Proxy credentials lock poisoned".to_string())?;
        let mut next_creds = creds.clone();
        next_creds.insert(
            proxy_id.to_string(),
            StoredCredential {
                username: normalized_user,
                password,
            },
        );
        save_credentials_file(&path, &next_creds)?;
        *creds = next_creds;
        drop(creds);
        drop(cfg_guard);

        self.revision.fetch_add(1, Ordering::AcqRel);
        self.shutdown_upstream_forwarders();
        Ok(())
    }

    pub fn delete_credential(&self, proxy_id: &str) -> Result<(), String> {
        validate_proxy_id(proxy_id)?;
        let path = self
            .credentials_path
            .read()
            .ok()
            .and_then(|g| g.clone())
            .ok_or_else(|| "Proxy credential store path is not initialized".to_string())?;

        let mut creds = self
            .credentials
            .write()
            .map_err(|_| "Proxy credentials lock poisoned".to_string())?;
        let mut next_creds = creds.clone();
        next_creds.remove(proxy_id);
        save_credentials_file(&path, &next_creds)?;
        *creds = next_creds;
        drop(creds);

        self.revision.fetch_add(1, Ordering::AcqRel);
        self.shutdown_upstream_forwarders();
        Ok(())
    }

    pub fn status(&self) -> ProxyConfigStatus {
        self.build_status_with_rev(self.revision())
    }

    fn build_status_with_rev(&self, revision: u64) -> ProxyConfigStatus {
        let mut config = self.config.read().map(|g| g.clone()).unwrap_or_default();
        let creds = self.credentials.read().ok();
        for entry in &mut config.proxies {
            let has_pw = creds
                .as_ref()
                .and_then(|m| m.get(&entry.id))
                .is_some_and(|c| !c.password.is_empty());
            entry.has_password = has_pw;
        }
        ProxyConfigStatus {
            config,
            revision,
            credential_backend: "file-0600",
        }
    }

    pub fn resolve_for_url(&self, target_url: &str) -> Result<Option<ResolvedProxy>, String> {
        let (proxy, _) = self.resolve_for_url_with_rev(target_url)?;
        Ok(proxy)
    }

    pub fn resolve_for_url_with_rev(
        &self,
        target_url: &str,
    ) -> Result<(Option<ResolvedProxy>, u64), String> {
        let parsed = reqwest::Url::parse(target_url.trim()).map_err(|e| {
            format!(
                "Invalid target URL: {}",
                redact_proxy_userinfo(&e.to_string())
            )
        })?;
        let Some(host) = parsed.host_str() else {
            return Ok((None, self.revision()));
        };
        let (config, rev) = {
            let guard = self
                .config
                .read()
                .map_err(|_| "Proxy config lock poisoned".to_string())?;
            (guard.clone(), self.revision.load(Ordering::Acquire))
        };

        if !config.enabled {
            return Ok((None, rev));
        }

        let pick_pool = |entries: &[ProxyEntry]| -> Option<ProxyEntry> {
            let mut enabled: Vec<&ProxyEntry> = entries.iter().filter(|p| p.enabled).collect();
            if enabled.is_empty() {
                return None;
            }
            enabled.sort_by_key(|p| (p.priority, p.id.as_str()));
            let idx = self.pool_cursor.fetch_add(1, Ordering::Relaxed) % enabled.len();
            Some(enabled[idx].clone())
        };

        let chosen: Option<ProxyEntry> = {
            let mut matched_target: Option<&str> = None;
            for rule in &config.rules {
                if !rule.enabled {
                    continue;
                }
                if match_domain_pattern(&rule.pattern, host) {
                    matched_target = Some(rule.target.trim());
                    break;
                }
            }

            if let Some(target) = matched_target {
                if target == "direct" {
                    None
                } else if target == "pool" {
                    pick_pool(&config.proxies)
                } else {
                    config
                        .proxies
                        .iter()
                        .find(|p| p.id == target && p.enabled)
                        .cloned()
                }
            } else {
                match config.default_mode {
                    ProxyDefaultMode::Direct => None,
                    ProxyDefaultMode::Pool => pick_pool(&config.proxies),
                    ProxyDefaultMode::Proxy => config
                        .default_proxy_id
                        .as_deref()
                        .and_then(|pid| config.proxies.iter().find(|p| p.id == pid && p.enabled))
                        .cloned(),
                }
            }
        };

        let Some(entry) = chosen else {
            return Ok((None, rev));
        };

        let stored_cred = self
            .credentials
            .read()
            .ok()
            .and_then(|m| m.get(&entry.id).cloned());
        // Prefer edited entry.username over stored_cred.username so UI updates take effect.
        let username = entry
            .username
            .filter(|u| !u.trim().is_empty())
            .or_else(|| stored_cred.as_ref().and_then(|c| c.username.clone()));
        let password = stored_cred.map(|c| c.password);

        Ok((
            Some(ResolvedProxy {
                id: entry.id,
                protocol: entry.protocol,
                host: entry.host,
                port: entry.port,
                username,
                password,
                allow_local_proxy: config.allow_local_proxy,
            }),
            rev,
        ))
    }

    pub fn ensure_direct_egress_proxy(&self) -> Result<(String, String), String> {
        {
            let guard = self
                .direct_egress
                .lock()
                .map_err(|_| "Direct egress proxy lock poisoned".to_string())?;
            if let Some(ref existing) = *guard {
                return Ok((
                    format!("http://127.0.0.1:{}", existing.port),
                    existing.auth_token.clone(),
                ));
            }
        }
        let instance = spawn_direct_egress(self.revision())?;
        let new_url = format!("http://127.0.0.1:{}", instance.port);
        let new_token = instance.auth_token.clone();
        let mut to_shutdown: Option<ForwarderInstance> = None;
        let result = {
            let mut guard = match self.direct_egress.lock() {
                Ok(g) => g,
                Err(_) => {
                    let mut inst = instance;
                    inst.shutdown();
                    return Err("Direct egress proxy lock poisoned".to_string());
                }
            };
            if let Some(ref existing) = *guard {
                let existing_url = format!("http://127.0.0.1:{}", existing.port);
                let existing_token = existing.auth_token.clone();
                to_shutdown = Some(instance);
                Ok((existing_url, existing_token))
            } else {
                *guard = Some(instance);
                Ok((new_url, new_token))
            }
        };
        if let Some(mut stale) = to_shutdown {
            stale.shutdown();
        }
        result
    }

    pub fn ensure_aria2_egress_proxy(
        &self,
        proxy: Option<&ResolvedProxy>,
    ) -> Result<(String, String), String> {
        let Some(proxy) = proxy else {
            return self.ensure_direct_egress_proxy();
        };
        if proxy.protocol == ProxyProtocol::Https {
            return Err(
                "HTTPS-upstream proxies are not supported by aria2c (it does not speak TLS to proxies); use an HTTP proxy for aria2c downloads."
                    .to_string(),
            );
        }

        let current_rev = self.revision();
        let detached_old = {
            let mut guard = self
                .forwarders
                .lock()
                .map_err(|_| "Proxy forwarder map lock poisoned".to_string())?;
            if let Some(existing) = guard.get(&proxy.id) {
                if existing.revision == current_rev {
                    return Ok((
                        format!("http://127.0.0.1:{}", existing.port),
                        existing.auth_token.clone(),
                    ));
                }
            }
            guard.remove(&proxy.id)
        };
        if let Some(mut old) = detached_old {
            old.shutdown();
        }
        let instance = spawn_forwarder(proxy, current_rev)?;
        let (url, token_opt) = self.insert_forwarder_checked(&proxy.id, instance, current_rev)?;
        let token =
            token_opt.ok_or_else(|| "Forwarder failed to return ephemeral token".to_string())?;
        Ok((url, token))
    }

    #[cfg(test)]
    pub fn ensure_aria2_forwarder(
        &self,
        proxy: &ResolvedProxy,
    ) -> Result<(String, Option<String>), String> {
        let (url, token) = self.ensure_aria2_egress_proxy(Some(proxy))?;
        Ok((url, Some(token)))
    }

    fn insert_forwarder_checked(
        &self,
        proxy_id: &str,
        instance: ForwarderInstance,
        expected_rev: u64,
    ) -> Result<(String, Option<String>), String> {
        let new_url = format!("http://127.0.0.1:{}", instance.port);
        let new_token = instance.auth_token.clone();
        let mut to_shutdown: Option<ForwarderInstance> = None;
        let result = {
            let mut guard = match self.forwarders.lock() {
                Ok(g) => g,
                Err(_) => {
                    let mut inst = instance;
                    inst.shutdown();
                    return Err("Proxy forwarder map lock poisoned".to_string());
                }
            };
            if self.revision() != expected_rev {
                to_shutdown = Some(instance);
                Err("Proxy configuration changed; retry request".to_string())
            } else if let Some(existing) = guard.get(proxy_id) {
                if existing.revision == expected_rev {
                    let existing_url = format!("http://127.0.0.1:{}", existing.port);
                    let existing_token = existing.auth_token.clone();
                    to_shutdown = Some(instance);
                    Ok((existing_url, Some(existing_token)))
                } else {
                    to_shutdown = guard.insert(proxy_id.to_string(), instance);
                    Ok((new_url, Some(new_token)))
                }
            } else {
                guard.insert(proxy_id.to_string(), instance);
                Ok((new_url, Some(new_token)))
            }
        };
        // Shut down stale/duplicate forwarders outside the map lock.
        if let Some(mut stale) = to_shutdown {
            stale.shutdown();
        }
        result
    }

    /// Shuts down only upstream proxy forwarders (called on config/credential changes),
    /// keeping `direct_egress` alive for resumed/in-flight `aria2c` downloads.
    pub fn shutdown_upstream_forwarders(&self) {
        let detached: Vec<ForwarderInstance> = match self.forwarders.lock() {
            Ok(mut guard) => guard.drain().map(|(_, fwd)| fwd).collect(),
            Err(_) => return,
        };
        for mut fwd in detached {
            fwd.shutdown();
        }
    }

    pub fn shutdown_all_forwarders(&self) {
        self.shutdown_upstream_forwarders();
        let direct = match self.direct_egress.lock() {
            Ok(mut guard) => guard.take(),
            Err(_) => None,
        };
        if let Some(mut fwd) = direct {
            fwd.shutdown();
        }
    }
}

impl Drop for ProxyRouterState {
    fn drop(&mut self) {
        self.shutdown_all_forwarders();
    }
}

pub fn resolve_credentials_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("Failed to resolve app_local_data_dir: {}", e))?;
    Ok(dir.join(CREDENTIALS_FILENAME))
}

#[tauri::command]
pub async fn update_proxy_config(
    state: tauri::State<'_, Arc<ProxyRouterState>>,
    log_buf: tauri::State<'_, crate::diagnostics::DiagnosticsLogBuffer>,
    config: serde_json::Value,
) -> Result<ProxyConfigStatus, String> {
    let state_arc = Arc::clone(state.inner());
    let status = tauri::async_runtime::spawn_blocking(move || {
        let validated = parse_and_validate_proxy_config_json(&config)?;
        state_arc.set_config(validated)
    })
    .await
    .map_err(|e| format!("Proxy config update task failed: {}", e))??;
    log_buf.push(
        "info",
        "proxy",
        &format!(
            "Updated proxy configuration (enabled={}, proxies={}, rules={})",
            status.config.enabled,
            status.config.proxies.len(),
            status.config.rules.len()
        ),
    );
    Ok(status)
}

#[tauri::command]
pub fn get_proxy_config_status(
    state: tauri::State<'_, Arc<ProxyRouterState>>,
) -> ProxyConfigStatus {
    state.status()
}

#[tauri::command]
pub async fn set_proxy_credential(
    state: tauri::State<'_, Arc<ProxyRouterState>>,
    proxy_id: String,
    username: Option<String>,
    password: String,
) -> Result<(), String> {
    let state_arc = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state_arc.set_credential(&proxy_id, username, password)
    })
    .await
    .map_err(|e| format!("Proxy credential save task failed: {}", e))?
}

#[tauri::command]
pub async fn delete_proxy_credential(
    state: tauri::State<'_, Arc<ProxyRouterState>>,
    proxy_id: String,
) -> Result<(), String> {
    let state_arc = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state_arc.delete_credential(&proxy_id))
        .await
        .map_err(|e| format!("Proxy credential delete task failed: {}", e))?
}

#[tauri::command]
pub async fn resolve_aria2_proxy_options(
    state: tauri::State<'_, Arc<ProxyRouterState>>,
    target_url: String,
) -> Result<Option<HashMap<String, String>>, String> {
    let state_arc = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let proxy = state_arc.resolve_for_url(&target_url)?;
        let (proxy_url, forwarder_token) = state_arc.ensure_aria2_egress_proxy(proxy.as_ref())?;
        let mut opts = HashMap::new();
        opts.insert("all-proxy".to_string(), proxy_url);
        opts.insert("all-proxy-user".to_string(), "pdm".to_string());
        opts.insert("all-proxy-passwd".to_string(), forwarder_token);
        Ok(Some(opts))
    })
    .await
    .map_err(|e| format!("Proxy resolution task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_proxy(id: &str, host: &str, port: u16, priority: u32) -> ProxyEntry {
        ProxyEntry {
            id: id.to_string(),
            name: id.to_string(),
            protocol: ProxyProtocol::Http,
            host: host.to_string(),
            port,
            username: None,
            has_password: false,
            enabled: true,
            priority,
        }
    }

    #[test]
    fn test_domain_rule_matching() {
        assert!(match_domain_pattern("example.com", "example.com"));
        assert!(match_domain_pattern("EXAMPLE.COM", "example.com."));
        assert!(!match_domain_pattern("example.com", "sub.example.com"));

        assert!(match_domain_pattern("*.example.com", "sub.example.com"));
        assert!(match_domain_pattern("*.example.com", "a.b.example.com"));
        assert!(!match_domain_pattern("*.example.com", "example.com"));
        assert!(!match_domain_pattern("*.example.com", "notexample.com"));
    }

    #[test]
    fn test_rule_ordering_and_direct_override() {
        let state = ProxyRouterState::default();
        let cfg = ProxyConfig {
            enabled: true,
            allow_local_proxy: false,
            default_mode: ProxyDefaultMode::Proxy,
            default_proxy_id: Some("p1".to_string()),
            proxies: vec![
                sample_proxy("p1", "1.1.1.1", 8080, 10),
                sample_proxy("p2", "8.8.8.8", 8080, 5),
            ],
            rules: vec![
                ProxyRule {
                    id: "r1".to_string(),
                    pattern: "direct.example.com".to_string(),
                    target: "direct".to_string(),
                    enabled: true,
                },
                ProxyRule {
                    id: "r2".to_string(),
                    pattern: "*.example.com".to_string(),
                    target: "p2".to_string(),
                    enabled: true,
                },
            ],
        };
        state.set_config(cfg).expect("valid config");

        assert!(state
            .resolve_for_url("https://direct.example.com/file.zip")
            .unwrap()
            .is_none());
        assert_eq!(
            state
                .resolve_for_url("https://cdn.example.com/file.zip")
                .unwrap()
                .unwrap()
                .id,
            "p2"
        );
        assert_eq!(
            state
                .resolve_for_url("https://other.org/file.zip")
                .unwrap()
                .unwrap()
                .id,
            "p1"
        );
    }

    #[test]
    fn test_proxy_endpoint_ssrf_vs_allow_local() {
        let local = sample_proxy("local", "127.0.0.1", 7890, 1);
        assert!(validate_proxy_entry(&local, false).is_err());
        assert!(validate_proxy_entry(&local, true).is_ok());

        let lan = sample_proxy("lan", "10.0.0.5", 3128, 1);
        assert!(validate_proxy_entry(&lan, false).is_err());
        assert!(validate_proxy_entry(&lan, true).is_ok());

        let smuggling = sample_proxy("bad", "user:pass@1.1.1.1", 8080, 1);
        assert!(validate_proxy_entry(&smuggling, true).is_err());

        let socks = serde_json::json!({
            "enabled": true,
            "allowLocalProxy": false,
            "defaultMode": "direct",
            "proxies": [{
                "id": "s1",
                "name": "SOCKS",
                "protocol": "socks5",
                "host": "1.1.1.1",
                "port": 1080,
                "enabled": true,
                "priority": 1
            }],
            "rules": []
        });
        let err = parse_and_validate_proxy_config_json(&socks).unwrap_err();
        assert!(err.contains("Gate G3"));
    }

    #[test]
    fn test_redaction_and_0600_credential_file() {
        let msg = "failed connecting via http://alice:s3cr3t@1.2.3.4:8080/path";
        let redacted = redact_proxy_userinfo(msg);
        assert!(!redacted.contains("alice"));
        assert!(!redacted.contains("s3cr3t"));
        assert!(redacted.contains("[REDACTED]@1.2.3.4:8080/path"));

        let tmp_dir = std::env::temp_dir().join(format!(
            "pdm-proxy-cred-test-{}",
            crate::bridge::generate_ephemeral_token().unwrap()
        ));
        let cred_path = tmp_dir.join("proxy-credentials.json");
        let mut creds = HashMap::new();
        creds.insert(
            "p1".to_string(),
            StoredCredential {
                username: Some("bob".to_string()),
                password: "top-secret-password".to_string(),
            },
        );
        save_credentials_file(&cred_path, &creds).expect("save 0600 creds");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&cred_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let loaded = load_credentials_file(&cred_path);
        assert_eq!(loaded["p1"].password, "top-secret-password");
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_loopback_forwarder_injects_proxy_auth_header() {
        // Mock upstream HTTP proxy that records received Proxy-Authorization header
        let upstream = TcpListener::bind("127.0.0.1:0").expect("bind mock upstream");
        let upstream_port = upstream.local_addr().unwrap().port();
        let captured_auth = Arc::new(Mutex::new(String::new()));
        let captured_for_thread = Arc::clone(&captured_auth);

        let upstream_thread = thread::spawn(move || {
            let (mut sock, _) = upstream.accept().expect("accept from forwarder");
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).expect("read request");
            let req = String::from_utf8_lossy(&buf[..n]);
            for line in req.lines() {
                if line
                    .to_ascii_lowercase()
                    .starts_with("proxy-authorization:")
                {
                    *captured_for_thread.lock().unwrap() = line.to_string();
                }
            }
            let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        });

        let state = ProxyRouterState::default();
        let proxy = ResolvedProxy {
            id: "mock".to_string(),
            protocol: ProxyProtocol::Http,
            host: "127.0.0.1".to_string(),
            port: upstream_port,
            username: Some("alice".to_string()),
            password: Some("pw123".to_string()),
            allow_local_proxy: true,
        };

        let (fwd_url, fwd_token) = state
            .ensure_aria2_forwarder(&proxy)
            .expect("start forwarder");
        let fwd_token = fwd_token.expect("ephemeral forwarder auth token");
        assert!(!fwd_url.contains("alice"));
        assert!(!fwd_url.contains("pw123"));
        assert!(!fwd_url.contains(&fwd_token));
        assert!(fwd_url.starts_with("http://127.0.0.1:"));

        let fwd_port: u16 = fwd_url.rsplit(':').next().unwrap().parse().unwrap();
        let client_auth = base64_encode(format!("pdm:{}", fwd_token).as_bytes());
        let mut client = TcpStream::connect(("127.0.0.1", fwd_port)).expect("connect forwarder");
        client
            .write_all(
                format!(
                    "GET http://example.com/test HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: Basic {}\r\n\r\n",
                    client_auth
                )
                .as_bytes(),
            )
            .expect("send request");
        let mut resp = String::new();
        client.read_to_string(&mut resp).expect("read response");
        assert!(resp.contains("200 OK"));
        assert!(resp.ends_with("ok"));

        upstream_thread.join().expect("upstream join");
        let expected = format!(
            "Proxy-Authorization: Basic {}",
            base64_encode(b"alice:pw123")
        );
        let received = captured_auth.lock().unwrap().clone();
        assert_eq!(received, expected);
        assert!(!received.contains(&client_auth));

        state.shutdown_all_forwarders();
    }

    #[test]
    fn test_obfuscated_ip_hosts_and_dns_guard_rejected() {
        for bad_host in [
            "2130706433",
            "0x7f000001",
            "127.1",
            "0177.0.0.1",
            "bad host",
        ] {
            let entry = sample_proxy("p", bad_host, 8080, 1);
            assert!(
                validate_proxy_entry(&entry, false).is_err(),
                "expected '{}' to be rejected",
                bad_host
            );
        }
        assert!(resolve_checked_upstream_addrs("127.0.0.1", 8080, false).is_err());
        assert!(resolve_checked_upstream_addrs("127.0.0.1", 8080, true).is_ok());
        assert!(resolve_checked_upstream_addrs("[::1]", 8080, false).is_err());
        assert!(resolve_checked_upstream_addrs("[::1]", 8080, true).is_ok());
    }

    #[test]
    fn test_https_proxy_rejected_unconditionally_for_aria2c() {
        let state = ProxyRouterState::default();
        let unauth_https = ResolvedProxy {
            id: "h1".to_string(),
            protocol: ProxyProtocol::Https,
            host: "127.0.0.1".to_string(),
            port: 8443,
            username: None,
            password: None,
            allow_local_proxy: true,
        };
        let auth_https = ResolvedProxy {
            id: "h2".to_string(),
            protocol: ProxyProtocol::Https,
            host: "127.0.0.1".to_string(),
            port: 8443,
            username: Some("alice".to_string()),
            password: Some("secret".to_string()),
            allow_local_proxy: true,
        };
        assert!(state.ensure_aria2_forwarder(&unauth_https).is_err());
        assert!(state.ensure_aria2_forwarder(&auth_https).is_err());
    }

    #[test]
    fn test_default_mode_proxy_requires_default_proxy_id_when_enabled() {
        let mut cfg = ProxyConfig {
            enabled: true,
            allow_local_proxy: false,
            default_mode: ProxyDefaultMode::Proxy,
            default_proxy_id: None,
            proxies: vec![sample_proxy("p1", "1.1.1.1", 8080, 1)],
            rules: vec![],
        };
        assert!(validate_proxy_config(&cfg).is_err());

        cfg.default_proxy_id = Some("   ".to_string());
        assert!(validate_proxy_config(&cfg).is_err());

        cfg.enabled = false;
        assert!(validate_proxy_config(&cfg).is_ok());

        cfg.enabled = true;
        cfg.default_proxy_id = Some("p1".to_string());
        assert!(validate_proxy_config(&cfg).is_ok());
    }

    #[test]
    fn test_forwarder_security_checks_and_strict_status() {
        assert!(has_disallowed_browser_origin_headers(&[
            "Origin: http://evil.example"
        ]));
        assert!(has_disallowed_browser_origin_headers(&[
            "Sec-Fetch-Site: cross-site"
        ]));
        assert!(has_disallowed_browser_origin_headers(&[
            "Sec-Fetch-Mode: cors"
        ]));
        assert!(!has_disallowed_browser_origin_headers(&[
            "Referer: https://example.com/"
        ]));
        assert!(!has_disallowed_browser_origin_headers(&[
            "Host: example.com"
        ]));

        assert!(is_http_status_200(
            "HTTP/1.1 200 Connection Established\r\n\r\n"
        ));
        assert!(!is_http_status_200(
            "HTTP/1.1 403 Error 200 Not Allowed\r\n\r\n"
        ));
        assert!(!is_http_status_200("HTTP/1.1 2000 Weird\r\n\r\n"));

        // Verify symlink credential file is refused
        #[cfg(unix)]
        {
            let tmp_dir = std::env::temp_dir().join(format!(
                "pdm-proxy-sym-test-{}",
                crate::bridge::generate_ephemeral_token().unwrap()
            ));
            let _ = std::fs::create_dir_all(&tmp_dir);
            let real_path = tmp_dir.join("real.json");
            std::fs::write(&real_path, r#"{"p1":{"username":"a","password":"b"}}"#).unwrap();
            let link_path = tmp_dir.join("link.json");
            std::os::unix::fs::symlink(&real_path, &link_path).unwrap();
            assert!(load_credentials_file(&link_path).is_empty());
            let _ = std::fs::remove_dir_all(&tmp_dir);
        }

        // Reject bare \r/\n request smuggling and Origin header on live forwarder
        let state = ProxyRouterState::default();
        let proxy = ResolvedProxy {
            id: "sec".to_string(),
            protocol: ProxyProtocol::Http,
            host: "127.0.0.1".to_string(),
            port: 9,
            username: Some("u".to_string()),
            password: Some("p".to_string()),
            allow_local_proxy: true,
        };
        let (fwd_url, fwd_token) = state.ensure_aria2_forwarder(&proxy).expect("start");
        let fwd_token = fwd_token.expect("ephemeral token");
        let fwd_port: u16 = fwd_url.rsplit(':').next().unwrap().parse().unwrap();
        let valid_auth = base64_encode(format!("pdm:{}", fwd_token).as_bytes());
        let wrong_auth = base64_encode(b"pdm:wrong-token");

        // Missing auth -> 407
        let mut c0 = TcpStream::connect(("127.0.0.1", fwd_port)).unwrap();
        c0.write_all(b"GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n")
            .unwrap();
        let mut r0 = String::new();
        c0.read_to_string(&mut r0).unwrap();
        assert!(r0.contains("407 Proxy Authentication Required"));

        // Wrong auth -> 407
        let mut c0_bad = TcpStream::connect(("127.0.0.1", fwd_port)).unwrap();
        c0_bad
            .write_all(
                format!(
                    "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: Basic {}\r\n\r\n",
                    wrong_auth
                )
                .as_bytes(),
            )
            .unwrap();
        let mut r0_bad = String::new();
        c0_bad.read_to_string(&mut r0_bad).unwrap();
        assert!(r0_bad.contains("407 Proxy Authentication Required"));

        // Origin header -> 403
        let mut c1 = TcpStream::connect(("127.0.0.1", fwd_port)).unwrap();
        c1.write_all(
            format!(
                "GET http://example.com/ HTTP/1.1\r\nOrigin: http://evil.com\r\nProxy-Authorization: Basic {}\r\n\r\n",
                valid_auth
            )
            .as_bytes(),
        )
        .unwrap();
        let mut r1 = String::new();
        c1.read_to_string(&mut r1).unwrap();
        assert!(r1.contains("403 Forbidden"));

        // Bare \r/\n smuggling -> 400
        let mut c2 = TcpStream::connect(("127.0.0.1", fwd_port)).unwrap();
        c2.write_all(
            format!(
                "GET http://example.com/ HTTP/1.1\r\nX-Smuggle: a\nb\r\nProxy-Authorization: Basic {}\r\n\r\n",
                valid_auth
            )
            .as_bytes(),
        )
        .unwrap();
        let mut r2 = String::new();
        c2.read_to_string(&mut r2).unwrap();
        assert!(r2.contains("400 Bad Request"));

        state.shutdown_all_forwarders();
    }

    #[test]
    fn test_forwarder_constant_time_auth_and_non_public_target_rejection() {
        assert!(constant_time_eq(b"secret", b"secret"));
        assert!(!constant_time_eq(b"secret", b"secrex"));
        assert!(!constant_time_eq(b"short", b"longer"));

        let b64 = base64_encode(b"pdm:tok123");
        // RFC 9112 §5.1 header validation
        assert!(validate_header_lines(&["Host: example.com", "X-Test: 1"]));
        assert!(!validate_header_lines(&["NoColonHere"]));
        assert!(!validate_header_lines(&[": empty-name"]));
        assert!(!validate_header_lines(&[" Origin: http://evil.com"]));
        assert!(!validate_header_lines(&["Proxy-Authorization : Basic abc"]));

        // Case-insensitive Basic scheme check
        assert!(has_valid_proxy_auth(
            &[&format!("Proxy-Authorization: Basic {}", b64)],
            &b64
        ));
        assert!(has_valid_proxy_auth(
            &[&format!("proxy-authorization: bAsIc {}", b64)],
            &b64
        ));
        assert!(!has_valid_proxy_auth(&[], &b64));
        assert!(!has_valid_proxy_auth(
            &[&format!("Proxy-Authorization: Bearer {}", b64)],
            &b64
        ));
        assert!(!has_valid_proxy_auth(
            &[&format!(
                "Proxy-Authorization: Basic {}",
                base64_encode(b"pdm:bad")
            )],
            &b64
        ));
        // Duplicate Proxy-Authorization headers must be rejected
        assert!(!has_valid_proxy_auth(
            &[
                &format!("Proxy-Authorization: Basic {}", b64),
                &format!("Proxy-Authorization: Basic {}", b64),
            ],
            &b64
        ));

        // Direct test of forwarder rejecting non-public target when allow_local_proxy=false
        let proxy = ResolvedProxy {
            id: "ssrf-check".to_string(),
            protocol: ProxyProtocol::Http,
            host: "1.1.1.1".to_string(),
            port: 8080,
            username: Some("u".to_string()),
            password: Some("p".to_string()),
            allow_local_proxy: false,
        };
        let instance = spawn_forwarder(&proxy, 1).expect("spawn forwarder");
        let auth = base64_encode(format!("pdm:{}", instance.auth_token).as_bytes());

        // Malformed header name whitespace -> 400
        let mut c_bad = TcpStream::connect(("127.0.0.1", instance.port)).unwrap();
        c_bad
            .write_all(
                format!(
                    "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization : Basic {}\r\n\r\n",
                    auth
                )
                .as_bytes(),
            )
            .unwrap();
        let mut r_bad = String::new();
        c_bad.read_to_string(&mut r_bad).unwrap();
        assert!(r_bad.contains("400 Bad Request"));

        // Leading space / obs-fold Origin -> 400
        let mut c_orig = TcpStream::connect(("127.0.0.1", instance.port)).unwrap();
        c_orig
            .write_all(
                format!(
                    "GET http://example.com/ HTTP/1.1\r\n Origin: http://evil.com\r\nProxy-Authorization: Basic {}\r\n\r\n",
                    auth
                )
                .as_bytes(),
            )
            .unwrap();
        let mut r_orig = String::new();
        c_orig.read_to_string(&mut r_orig).unwrap();
        assert!(r_orig.contains("400 Bad Request"));

        // GET non-public target -> 403
        let mut client = TcpStream::connect(("127.0.0.1", instance.port)).unwrap();
        client
            .write_all(
                format!(
                    "GET http://127.0.0.1:6800/jsonrpc HTTP/1.1\r\nHost: 127.0.0.1:6800\r\nProxy-Authorization: Basic {}\r\n\r\n",
                    auth
                )
                .as_bytes(),
            )
            .unwrap();
        let mut resp = String::new();
        client.read_to_string(&mut resp).unwrap();
        assert!(resp.contains("403 Forbidden"));

        // CONNECT without auth -> 407
        let mut c_conn_noauth = TcpStream::connect(("127.0.0.1", instance.port)).unwrap();
        c_conn_noauth
            .write_all(b"CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n")
            .unwrap();
        let mut r_conn_noauth = String::new();
        c_conn_noauth.read_to_string(&mut r_conn_noauth).unwrap();
        assert!(r_conn_noauth.contains("407 Proxy Authentication Required"));

        // CONNECT to non-public IPv4 and IPv6 targets -> 403
        for target in ["127.0.0.1:6800", "[::1]:443"] {
            let mut c_conn_ssrf = TcpStream::connect(("127.0.0.1", instance.port)).unwrap();
            c_conn_ssrf
                .write_all(
                    format!(
                        "CONNECT {} HTTP/1.1\r\nHost: {}\r\nProxy-Authorization: Basic {}\r\n\r\n",
                        target, target, auth
                    )
                    .as_bytes(),
                )
                .unwrap();
            let mut r_conn_ssrf = String::new();
            c_conn_ssrf.read_to_string(&mut r_conn_ssrf).unwrap();
            assert!(
                r_conn_ssrf.contains("403 Forbidden"),
                "expected 403 for CONNECT {}, got {}",
                target,
                r_conn_ssrf
            );
        }
        drop(instance);

        // CONNECT with valid auth strips client Proxy-Authorization before forwarding upstream
        let upstream = TcpListener::bind("127.0.0.1:0").expect("bind mock upstream");
        let upstream_port = upstream.local_addr().unwrap().port();
        let captured = Arc::new(Mutex::new(String::new()));
        let captured_t = Arc::clone(&captured);
        let upstream_t = thread::spawn(move || {
            let (mut sock, _) = upstream.accept().expect("accept");
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).expect("read");
            let req = String::from_utf8_lossy(&buf[..n]);
            for line in req.lines() {
                if line
                    .to_ascii_lowercase()
                    .starts_with("proxy-authorization:")
                {
                    *captured_t.lock().unwrap() = line.to_string();
                }
            }
            let _ = sock.write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n");
        });
        let local_proxy = ResolvedProxy {
            id: "conn-strip".to_string(),
            protocol: ProxyProtocol::Http,
            host: "127.0.0.1".to_string(),
            port: upstream_port,
            username: Some("upuser".to_string()),
            password: Some("uppass".to_string()),
            allow_local_proxy: true,
        };
        let conn_inst = spawn_forwarder(&local_proxy, 1).expect("spawn");
        let c_auth = base64_encode(format!("pdm:{}", conn_inst.auth_token).as_bytes());
        let mut c_ok = TcpStream::connect(("127.0.0.1", conn_inst.port)).unwrap();
        c_ok.write_all(
            format!(
                "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: bAsIc {}\r\n\r\n",
                c_auth
            )
            .as_bytes(),
        )
        .unwrap();
        let mut r_ok = String::new();
        c_ok.read_to_string(&mut r_ok).unwrap();
        upstream_t.join().unwrap();
        let got_auth = captured.lock().unwrap().clone();
        assert_eq!(
            got_auth,
            format!(
                "Proxy-Authorization: Basic {}",
                base64_encode(b"upuser:uppass")
            )
        );
        assert!(!got_auth.contains(&c_auth));
        drop(conn_inst);
    }

    #[test]
    fn test_password_only_credential_rejected() {
        let state = ProxyRouterState::default();
        let tmp_dir = std::env::temp_dir().join(format!(
            "pdm-proxy-pwonly-{}",
            crate::bridge::generate_ephemeral_token().unwrap()
        ));
        let cfg = ProxyConfig {
            proxies: vec![sample_proxy("p1", "1.1.1.1", 8080, 1)],
            ..ProxyConfig::default()
        };
        state.init_with_config(cfg, tmp_dir.join("creds.json"));
        let err = state
            .set_credential("p1", None, "secret".to_string())
            .unwrap_err();
        assert!(err.contains("Username is required"));
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_proxy_and_rule_bounds_enforced() {
        let too_many_proxies: Vec<ProxyEntry> = (0..=MAX_PROXIES)
            .map(|i| sample_proxy(&format!("p{}", i), "1.1.1.1", 8080, i as u32))
            .collect();
        let cfg_proxies = ProxyConfig {
            proxies: too_many_proxies,
            ..ProxyConfig::default()
        };
        let err = validate_proxy_config(&cfg_proxies).unwrap_err();
        assert!(err.contains("Too many proxies"));

        let too_many_rules: Vec<ProxyRule> = (0..=MAX_RULES)
            .map(|i| ProxyRule {
                id: format!("r{}", i),
                pattern: format!("h{}.example.com", i),
                target: "direct".to_string(),
                enabled: true,
            })
            .collect();
        let cfg_rules = ProxyConfig {
            rules: too_many_rules,
            ..ProxyConfig::default()
        };
        let err = validate_proxy_config(&cfg_rules).unwrap_err();
        assert!(err.contains("Too many routing rules"));
    }

    #[test]
    fn test_oversized_credentials_file_rejected() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "pdm-proxy-oversize-{}",
            crate::bridge::generate_ephemeral_token().unwrap()
        ));
        let _ = std::fs::create_dir_all(&tmp_dir);
        let cred_path = tmp_dir.join("proxy-credentials.json");
        let pad_len = (MAX_CREDENTIALS_BYTES as usize) + 64;
        let payload = format!(
            r#"{{"p1":{{"username":"u","password":"{}"}}}}"#,
            "a".repeat(pad_len)
        );
        std::fs::write(&cred_path, payload).unwrap();
        assert!(load_credentials_file(&cred_path).is_empty());
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_unknown_proxy_credential_rejected_and_orphans_pruned() {
        let state = ProxyRouterState::default();
        let tmp_dir = std::env::temp_dir().join(format!(
            "pdm-proxy-orphan-{}",
            crate::bridge::generate_ephemeral_token().unwrap()
        ));
        let cred_path = tmp_dir.join("creds.json");
        let cfg = ProxyConfig {
            proxies: vec![
                sample_proxy("p1", "1.1.1.1", 8080, 1),
                sample_proxy("p2", "1.0.0.1", 8080, 2),
            ],
            ..ProxyConfig::default()
        };
        state.init_with_config(cfg, cred_path.clone());

        let unknown_err = state
            .set_credential("does-not-exist", Some("u".to_string()), "pw".to_string())
            .unwrap_err();
        assert!(unknown_err.contains("Unknown proxy ID"));

        state
            .set_credential("p1", Some("u1".to_string()), "pw1".to_string())
            .expect("set p1");
        state
            .set_credential("p2", Some("u2".to_string()), "pw2".to_string())
            .expect("set p2");

        // Removing p2 via set_config must prune p2's credential in memory and on disk.
        let pruned_cfg = ProxyConfig {
            proxies: vec![sample_proxy("p1", "1.1.1.1", 8080, 1)],
            ..ProxyConfig::default()
        };
        state.set_config(pruned_cfg).expect("prune config");
        let loaded = load_credentials_file(&cred_path);
        assert!(loaded.contains_key("p1"));
        assert!(!loaded.contains_key("p2"));
        assert!(!state.credentials.read().unwrap().contains_key("p2"));

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_insert_forwarder_checked_rejects_stale_revision() {
        let state = ProxyRouterState::default();
        let stale_rev = state.revision();
        let proxy = ResolvedProxy {
            id: "stale-test".to_string(),
            protocol: ProxyProtocol::Http,
            host: "127.0.0.1".to_string(),
            port: 9,
            username: Some("u".to_string()),
            password: Some("p".to_string()),
            allow_local_proxy: true,
        };
        let instance = spawn_forwarder(&proxy, stale_rev).expect("spawn");
        state.revision.fetch_add(1, Ordering::AcqRel);

        let err = state
            .insert_forwarder_checked("stale-test", instance, stale_rev)
            .unwrap_err();
        assert!(err.contains("Proxy configuration changed"));
        assert!(state.forwarders.lock().unwrap().is_empty());
    }

    #[test]
    fn test_forwarder_shutdown_exits_promptly_without_hanging() {
        let proxy = ResolvedProxy {
            id: "shutdown-test".to_string(),
            protocol: ProxyProtocol::Http,
            host: "127.0.0.1".to_string(),
            port: 9,
            username: None,
            password: None,
            allow_local_proxy: true,
        };
        let mut instance = spawn_forwarder(&proxy, 1).expect("spawn");
        let start = std::time::Instant::now();
        instance.shutdown();
        assert!(instance.handle.is_none());
        assert!(
            start.elapsed() < Duration::from_millis(500),
            "upstream forwarder shutdown took {:?}",
            start.elapsed()
        );

        let mut egress = spawn_direct_egress(1).expect("spawn direct egress");
        let start = std::time::Instant::now();
        egress.shutdown();
        assert!(egress.handle.is_none());
        assert!(
            start.elapsed() < Duration::from_millis(500),
            "direct egress forwarder shutdown took {:?}",
            start.elapsed()
        );
    }

    fn send_raw_proxy_request(port: u16, req: &str) -> String {
        let mut client = TcpStream::connect(("127.0.0.1", port)).expect("connect proxy");
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("set timeout");
        client.write_all(req.as_bytes()).expect("write req");
        let mut resp = String::new();
        client.read_to_string(&mut resp).expect("read resp");
        resp
    }

    #[test]
    fn test_direct_egress_auth_and_blocked_targets() {
        let dial_count = Arc::new(AtomicUsize::new(0));
        let dial_count_t = Arc::clone(&dial_count);
        let inst = spawn_forwarder_with_deps(
            "egress-auth",
            None,
            1,
            Arc::new(system_dns_resolver),
            Arc::new(move |addr, timeout| {
                dial_count_t.fetch_add(1, Ordering::SeqCst);
                TcpStream::connect_timeout(addr, timeout)
            }),
        )
        .expect("spawn direct egress");
        let auth = base64_encode(format!("pdm:{}", inst.auth_token).as_bytes());

        // Missing auth -> 407
        let r_missing = send_raw_proxy_request(
            inst.port,
            "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n",
        );
        assert!(r_missing.contains("407 Proxy Authentication Required"));

        // Invalid auth -> 407
        let bad = base64_encode(b"pdm:not-the-token");
        let r_bad = send_raw_proxy_request(
            inst.port,
            &format!(
                "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: Basic {}\r\n\r\n",
                bad
            ),
        );
        assert!(r_bad.contains("407 Proxy Authentication Required"));

        // Non-public and obfuscated targets must be rejected with 403 for both HTTP and CONNECT
        let blocked_targets = [
            "127.0.0.1:80",
            "localhost:80",
            "[::1]:443",
            "[::ffff:127.0.0.1]:443",
            "169.254.169.254:80",
            "2130706433:80",
            "0x7f000001:80",
            "0177.0.0.1:80",
        ];
        for target in blocked_targets {
            let r_http = send_raw_proxy_request(
                inst.port,
                &format!(
                    "GET http://{}/ HTTP/1.1\r\nHost: {}\r\nProxy-Authorization: Basic {}\r\n\r\n",
                    target, target, auth
                ),
            );
            assert!(
                r_http.contains("403 Forbidden"),
                "expected 403 for HTTP {}, got {}",
                target,
                r_http
            );

            let r_conn = send_raw_proxy_request(
                inst.port,
                &format!(
                    "CONNECT {} HTTP/1.1\r\nHost: {}\r\nProxy-Authorization: Basic {}\r\n\r\n",
                    target, target, auth
                ),
            );
            assert!(
                r_conn.contains("403 Forbidden"),
                "expected 403 for CONNECT {}, got {}",
                target,
                r_conn
            );
        }
        assert_eq!(dial_count.load(Ordering::SeqCst), 0);
        drop(inst);
    }

    #[test]
    fn test_direct_egress_single_resolution_dns_rebinding_pinned() {
        // Local mock origin server standing in for the pinned public IP.
        let origin = TcpListener::bind("127.0.0.1:0").expect("bind mock origin");
        let origin_addr = origin.local_addr().unwrap();
        let captured_req = Arc::new(Mutex::new(String::new()));
        let captured_t = Arc::clone(&captured_req);
        let origin_thread = thread::spawn(move || {
            let (mut sock, _) = origin.accept().expect("accept");
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).expect("read");
            *captured_t.lock().unwrap() = String::from_utf8_lossy(&buf[..n]).into_owned();
            let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\npinned");
        });

        let dns_calls = Arc::new(AtomicUsize::new(0));
        let dns_calls_t = Arc::clone(&dns_calls);
        let pinned_public: SocketAddr = "93.184.216.34:80".parse().unwrap();
        let dialed_addrs = Arc::new(Mutex::new(Vec::<SocketAddr>::new()));
        let dialed_addrs_t = Arc::clone(&dialed_addrs);

        let inst = spawn_forwarder_with_deps(
            "egress-rebind",
            None,
            1,
            Arc::new(move |_host, port| {
                let n = dns_calls_t.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    // First call returns public IP
                    Ok(vec![SocketAddr::new(pinned_public.ip(), port)])
                } else {
                    // Simulated DNS rebinding on any second call
                    Ok(vec![SocketAddr::from(([127, 0, 0, 1], port))])
                }
            }),
            Arc::new(move |addr, timeout| {
                dialed_addrs_t.lock().unwrap().push(*addr);
                // Connect to mock origin only when the exact pinned public IP was passed
                if *addr == pinned_public {
                    TcpStream::connect_timeout(&origin_addr, timeout)
                } else {
                    Err(io::Error::new(
                        io::ErrorKind::ConnectionRefused,
                        "unexpected unpinned addr",
                    ))
                }
            }),
        )
        .expect("spawn");

        let auth = base64_encode(format!("pdm:{}", inst.auth_token).as_bytes());
        let resp = send_raw_proxy_request(
            inst.port,
            &format!(
                "GET http://rebind.example.com/file.bin?x=1 HTTP/1.1\r\nHost: rebind.example.com\r\nProxy-Authorization: Basic {}\r\n\r\n",
                auth
            ),
        );
        origin_thread.join().expect("origin join");

        assert!(resp.contains("200 OK"));
        assert!(resp.ends_with("pinned"));
        assert_eq!(
            dns_calls.load(Ordering::SeqCst),
            1,
            "DNS must be resolved exactly once per connection (no TOCTOU re-resolution)"
        );
        assert_eq!(*dialed_addrs.lock().unwrap(), vec![pinned_public]);

        let raw_origin_req = captured_req.lock().unwrap().clone();
        assert!(
            raw_origin_req.starts_with("GET /file.bin?x=1 HTTP/1.1\r\n"),
            "expected origin-form request line, got: {}",
            raw_origin_req
        );
        assert!(
            !raw_origin_req
                .to_ascii_lowercase()
                .contains("proxy-authorization"),
            "client Proxy-Authorization must be stripped before origin receives request"
        );
        drop(inst);
    }

    #[test]
    fn test_direct_egress_mixed_a_aaaa_records_rejected() {
        let dial_count = Arc::new(AtomicUsize::new(0));
        let dial_count_t = Arc::clone(&dial_count);
        let inst = spawn_forwarder_with_deps(
            "egress-mixed",
            None,
            1,
            Arc::new(|_host, port| {
                Ok(vec![
                    SocketAddr::new("93.184.216.34".parse().unwrap(), port),
                    SocketAddr::new("127.0.0.1".parse().unwrap(), port),
                ])
            }),
            Arc::new(move |_addr, _timeout| {
                dial_count_t.fetch_add(1, Ordering::SeqCst);
                Err(io::Error::new(
                    io::ErrorKind::ConnectionRefused,
                    "must not dial",
                ))
            }),
        )
        .expect("spawn");
        let auth = base64_encode(format!("pdm:{}", inst.auth_token).as_bytes());
        let resp = send_raw_proxy_request(
            inst.port,
            &format!(
                "CONNECT dual.example.com:443 HTTP/1.1\r\nHost: dual.example.com:443\r\nProxy-Authorization: Basic {}\r\n\r\n",
                auth
            ),
        );
        assert!(resp.contains("403 Forbidden"));
        assert_eq!(dial_count.load(Ordering::SeqCst), 0);
        drop(inst);
    }

    #[test]
    fn test_upstream_chaining_blocks_non_public_target_and_strips_egress_token() {
        // 1. Non-public target rejected BEFORE dialing upstream proxy when !allow_local_proxy
        let dial_count = Arc::new(AtomicUsize::new(0));
        let dial_count_t = Arc::clone(&dial_count);
        let inst_block = spawn_forwarder_with_deps(
            "chain-block",
            Some(ForwarderUpstream {
                host: "proxy.example.com".to_string(),
                port: 8080,
                auth_header: Some(format!("Basic {}", base64_encode(b"up:pw"))),
                allow_local_proxy: false,
            }),
            1,
            Arc::new(|host, port| {
                if host == "internal.example.com" {
                    Ok(vec![SocketAddr::new("10.0.0.5".parse().unwrap(), port)])
                } else {
                    Ok(vec![SocketAddr::new("1.1.1.1".parse().unwrap(), port)])
                }
            }),
            Arc::new(move |_addr, _timeout| {
                dial_count_t.fetch_add(1, Ordering::SeqCst);
                Err(io::Error::new(
                    io::ErrorKind::ConnectionRefused,
                    "must not dial upstream",
                ))
            }),
        )
        .expect("spawn");
        let block_auth = base64_encode(format!("pdm:{}", inst_block.auth_token).as_bytes());
        let r_block = send_raw_proxy_request(
            inst_block.port,
            &format!(
                "GET http://internal.example.com/secret HTTP/1.1\r\nHost: internal.example.com\r\nProxy-Authorization: Basic {}\r\n\r\n",
                block_auth
            ),
        );
        assert!(r_block.contains("403 Forbidden"));
        assert_eq!(dial_count.load(Ordering::SeqCst), 0);
        drop(inst_block);

        // 2. Public target chains to upstream proxy with upstream auth and NO local token leak
        let upstream = TcpListener::bind("127.0.0.1:0").expect("bind upstream");
        let upstream_local = upstream.local_addr().unwrap();
        let captured = Arc::new(Mutex::new(String::new()));
        let captured_t = Arc::clone(&captured);
        let up_thread = thread::spawn(move || {
            let (mut sock, _) = upstream.accept().expect("accept");
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).expect("read");
            *captured_t.lock().unwrap() = String::from_utf8_lossy(&buf[..n]).into_owned();
            let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        });
        let fake_upstream_public: SocketAddr = "1.1.1.1:8080".parse().unwrap();
        let inst_ok = spawn_forwarder_with_deps(
            "chain-ok",
            Some(ForwarderUpstream {
                host: "proxy.example.com".to_string(),
                port: 8080,
                auth_header: Some(format!("Basic {}", base64_encode(b"upuser:uppass"))),
                allow_local_proxy: false,
            }),
            1,
            Arc::new(move |host, port| {
                if host == "proxy.example.com" {
                    Ok(vec![fake_upstream_public])
                } else {
                    Ok(vec![SocketAddr::new(
                        "93.184.216.34".parse().unwrap(),
                        port,
                    )])
                }
            }),
            Arc::new(move |addr, timeout| {
                assert_eq!(*addr, fake_upstream_public);
                TcpStream::connect_timeout(&upstream_local, timeout)
            }),
        )
        .expect("spawn");
        let local_auth = base64_encode(format!("pdm:{}", inst_ok.auth_token).as_bytes());
        let r_ok = send_raw_proxy_request(
            inst_ok.port,
            &format!(
                "GET http://public.example.com/data HTTP/1.1\r\nHost: public.example.com\r\nProxy-Authorization: Basic {}\r\n\r\n",
                local_auth
            ),
        );
        up_thread.join().expect("upstream join");
        assert!(r_ok.contains("200 OK"));
        let received = captured.lock().unwrap().clone();
        assert!(received.contains(&format!(
            "Proxy-Authorization: Basic {}",
            base64_encode(b"upuser:uppass")
        )));
        assert!(!received.contains(&local_auth));
        drop(inst_ok);
    }

    #[test]
    fn test_aria2_direct_mode_egress_proxy_wiring() {
        let state = ProxyRouterState::default();
        let (url1, tok1) = state
            .ensure_aria2_egress_proxy(None)
            .expect("start direct egress");
        let (url2, tok2) = state
            .ensure_aria2_egress_proxy(None)
            .expect("reuse direct egress");
        assert!(url1.starts_with("http://127.0.0.1:"));
        assert_eq!(url1, url2);
        assert_eq!(tok1, tok2);
        assert!(!tok1.is_empty());

        // set_config must shut down upstream forwarders only, keeping direct_egress alive
        state
            .set_config(ProxyConfig {
                enabled: true,
                allow_local_proxy: false,
                default_mode: ProxyDefaultMode::Direct,
                default_proxy_id: None,
                proxies: vec![sample_proxy("p1", "1.1.1.1", 8080, 1)],
                rules: vec![],
            })
            .expect("update config");
        let (url3, tok3) = state
            .ensure_aria2_egress_proxy(None)
            .expect("direct egress still alive");
        assert_eq!(url1, url3);
        assert_eq!(tok1, tok3);

        state.shutdown_all_forwarders();
        assert!(state.direct_egress.lock().unwrap().is_none());
    }

    #[test]
    fn test_relay_bidirectional_silent_client_completes_past_handshake_timeout() {
        let origin_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin_addr = origin_listener.local_addr().unwrap();
        let relay_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let relay_addr = relay_listener.local_addr().unwrap();

        let origin_thread = thread::spawn(move || {
            let (mut sock, _) = origin_listener.accept().unwrap();
            thread::sleep(Duration::from_millis(200));
            let _ = sock.write_all(b"delayed-download-payload");
        });

        let relay_thread = thread::spawn(move || {
            let (client_side, _) = relay_listener.accept().unwrap();
            let origin_side = TcpStream::connect(origin_addr).unwrap();
            // Simulate short handshake timeout set prior to entering relay_bidirectional
            client_side
                .set_read_timeout(Some(Duration::from_millis(50)))
                .unwrap();
            origin_side
                .set_read_timeout(Some(Duration::from_millis(50)))
                .unwrap();
            relay_bidirectional(client_side, origin_side, "test-relay-timeout");
        });

        let mut client = TcpStream::connect(relay_addr).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut received = String::new();
        client.read_to_string(&mut received).unwrap();
        assert_eq!(received, "delayed-download-payload");
        origin_thread.join().unwrap();
        relay_thread.join().unwrap();
    }

    #[test]
    fn test_http_canonicalization_and_pipelining_smuggling_rejected() {
        assert!(parse_strict_request_line("GET http://example.com/ HTTP/1.1").is_some());
        assert!(parse_strict_request_line("GET  http://example.com/ HTTP/1.1").is_none());
        assert!(parse_strict_request_line("GET\thttp://example.com/ HTTP/1.1").is_none());
        assert!(parse_strict_request_line("GET http://example.com/ HTTP/1.2").is_none());

        assert_eq!(
            parse_strict_connect_target("example.com:443"),
            Some(("example.com".to_string(), 443))
        );
        assert_eq!(
            parse_strict_connect_target("[::1]:443"),
            Some(("[::1]".to_string(), 443))
        );
        assert!(parse_strict_connect_target("example.com:443/path").is_none());
        assert!(parse_strict_connect_target("example.com:443?x=1").is_none());
        assert!(parse_strict_connect_target("example.com:443#frag").is_none());
        assert!(parse_strict_connect_target("user@example.com:443").is_none());
        assert!(parse_strict_connect_target("example.com").is_none());

        // Host canonicalization + Keep-Alive + Connection hop-by-hop stripping
        let parsed = reqwest::Url::parse("http://canon.example.com:8080/a?b=1").unwrap();
        let built = build_direct_origin_request(
            "GET",
            &parsed,
            "HTTP/1.1",
            &[
                "Host: evil.example",
                "Host: duplicate.example",
                "Keep-Alive: timeout=5",
                "Connection: X-Hop-Secret, keep-alive",
                "X-Hop-Secret: leak",
                "Accept: */*",
            ],
            128,
        );
        assert!(built.contains("Host: canon.example.com:8080\r\n"));
        assert!(!built.contains("evil.example"));
        assert!(!built.contains("duplicate.example"));
        assert!(!built.contains("Keep-Alive"));
        assert!(!built.contains("X-Hop-Secret"));
        assert!(built.contains("Accept: */*\r\n"));

        // Live direct egress checks: GET https://, bad CONNECT target, pipelined 2nd request
        let dial_count = Arc::new(AtomicUsize::new(0));
        let dial_count_t = Arc::clone(&dial_count);
        let inst = spawn_forwarder_with_deps(
            "canon-check",
            None,
            1,
            Arc::new(|_host, port| {
                Ok(vec![SocketAddr::new(
                    "93.184.216.34".parse().unwrap(),
                    port,
                )])
            }),
            Arc::new(move |_addr, _timeout| {
                dial_count_t.fetch_add(1, Ordering::SeqCst);
                Err(io::Error::new(
                    io::ErrorKind::ConnectionRefused,
                    "must not dial",
                ))
            }),
        )
        .expect("spawn");
        let auth = base64_encode(format!("pdm:{}", inst.auth_token).as_bytes());

        // GET https:// rejected in direct mode -> 403
        let r_https = send_raw_proxy_request(
            inst.port,
            &format!(
                "GET https://example.com/ HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: Basic {}\r\n\r\n",
                auth
            ),
        );
        assert!(r_https.contains("403 Forbidden"));

        // CONNECT with path/userinfo rejected -> 403
        let r_bad_conn = send_raw_proxy_request(
            inst.port,
            &format!(
                "CONNECT example.com:443/path HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: Basic {}\r\n\r\n",
                auth
            ),
        );
        assert!(r_bad_conn.contains("403 Forbidden"));

        // Pipelined 2nd request on GET without body headers -> 400
        let r_pipe = send_raw_proxy_request(
            inst.port,
            &format!(
                "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: Basic {}\r\n\r\nGET http://127.0.0.1/ HTTP/1.1\r\n\r\n",
                auth
            ),
        );
        assert!(r_pipe.contains("400 Bad Request"));

        // Conflicting Content-Length -> 400
        let r_cl = send_raw_proxy_request(
            inst.port,
            &format!(
                "POST http://example.com/ HTTP/1.1\r\nHost: example.com\r\nContent-Length: 5\r\nContent-Length: 10\r\nProxy-Authorization: Basic {}\r\n\r\nhello",
                auth
            ),
        );
        assert!(r_cl.contains("400 Bad Request"));

        assert_eq!(dial_count.load(Ordering::SeqCst), 0);
        drop(inst);
    }
}
