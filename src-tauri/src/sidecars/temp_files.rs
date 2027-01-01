use std::fs;
use std::path::{Path, PathBuf};

use tauri::Manager;
use tauri_plugin_http::reqwest;

pub(super) const MAX_COOKIE_HEADER_BYTES: usize = 32 * 1024;

const SUBDOMAIN_COOKIE_ALLOWLIST: &[&str] = &[
    "x.com",
    "twitter.com",
    "facebook.com",
    "instagram.com",
    "youtube.com",
    "reddit.com",
    "tiktok.com",
    "vimeo.com",
    "twitch.tv",
    "dailymotion.com",
];

#[derive(serde::Serialize)]
/// Ephemeral `0600` yt-dlp config file carrying `--proxy <url>` so credentials
/// never appear in `/proc/<pid>/cmdline`. Removed automatically on `Drop`.
pub(super) struct TempProxyConfigFile(PathBuf);

impl TempProxyConfigFile {
    pub(super) fn create_for_proxy(
        app: Option<&tauri::AppHandle>,
        proxy: &crate::proxy::ResolvedProxy,
    ) -> Result<Self, String> {
        let base = app
            .and_then(|a| a.path().app_local_data_dir().ok())
            .ok_or_else(|| {
                "Failed to resolve application local data directory for ephemeral proxy config"
                    .to_string()
            })?;
        Self::create_for_proxy_in_base_dir(&base, proxy)
    }

    pub(super) fn create_for_proxy_in_base_dir(
        base: &Path,
        proxy: &crate::proxy::ResolvedProxy,
    ) -> Result<Self, String> {
        let token = crate::bridge::generate_ephemeral_token()?;
        let file_name = format!("pdm-ytdlp-proxy-{}.conf", token);
        let dir = base.join("proxy-tmp");
        fs::create_dir_all(&dir)
            .map_err(|_| "Failed to create ephemeral proxy config directory".to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|_| {
                "Failed to secure ephemeral proxy config directory permissions".to_string()
            })?;
        }
        let contents = format!("--proxy {}\n", proxy.url_with_credentials());
        Self::create_at(dir.join(&file_name), contents.as_bytes())
    }

    fn create_at(path: PathBuf, contents: &[u8]) -> Result<Self, String> {
        use std::io::Write;
        let mut open_opts = fs::OpenOptions::new();
        open_opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open_opts.mode(0o600);
        }
        let mut file = open_opts
            .open(&path)
            .map_err(|_| "Failed to create ephemeral proxy config file".to_string())?;
        let guard = Self(path);
        if file
            .write_all(contents)
            .and_then(|()| file.sync_all())
            .is_err()
        {
            return Err("Failed to write ephemeral proxy config file".to_string());
        }
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if fs::set_permissions(&guard.0, fs::Permissions::from_mode(0o600)).is_err() {
                return Err("Failed to secure ephemeral proxy config file permissions".to_string());
            }
        }
        Ok(guard)
    }

    pub(super) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempProxyConfigFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub(super) struct TempCookieFile(PathBuf);

impl TempCookieFile {
    // Ephemeral cookie jars are created with O_CREAT | O_EXCL (0600) and removed on Drop.
    // Callers with an AppHandle prefer a 0700 subdirectory under app_local_data_dir()
    // (falling back to temp_dir()); a startup sweep can prune orphaned `pdm-ytdlp-cookies-*.txt`
    // files if the process is killed with SIGKILL mid-extraction.
    pub(super) fn create(contents: &[u8]) -> Result<Self, String> {
        let token = crate::bridge::generate_ephemeral_token()?;
        let path = std::env::temp_dir().join(format!("pdm-ytdlp-cookies-{}.txt", token));
        Self::create_at(path, contents)
    }

    pub(super) fn create_for_app(app: &tauri::AppHandle, contents: &[u8]) -> Result<Self, String> {
        let token = crate::bridge::generate_ephemeral_token()?;
        let file_name = format!("pdm-ytdlp-cookies-{}.txt", token);
        if let Ok(base) = app.path().app_local_data_dir() {
            let cookie_dir = base.join("cookies");
            if fs::create_dir_all(&cookie_dir).is_ok() {
                let is_real_dir = fs::symlink_metadata(&cookie_dir)
                    .is_ok_and(|m| !m.file_type().is_symlink() && m.is_dir());
                if is_real_dir {
                    #[cfg(unix)]
                    let perms_ok = {
                        use std::os::unix::fs::PermissionsExt;
                        fs::set_permissions(&cookie_dir, fs::Permissions::from_mode(0o700)).is_ok()
                    };
                    #[cfg(not(unix))]
                    let perms_ok = true;
                    if perms_ok {
                        return Self::create_at(cookie_dir.join(&file_name), contents);
                    }
                }
            }
        }
        Self::create(contents)
    }

    fn create_at(path: PathBuf, contents: &[u8]) -> Result<Self, String> {
        use std::io::Write;
        let mut open_opts = fs::OpenOptions::new();
        open_opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open_opts.mode(0o600);
        }
        let mut file = open_opts
            .open(&path)
            .map_err(|_| "Failed to create ephemeral cookie file".to_string())?;
        let guard = Self(path);
        if file
            .write_all(contents)
            .and_then(|()| file.sync_all())
            .is_err()
        {
            return Err("Failed to write ephemeral cookie file".to_string());
        }
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if fs::set_permissions(&guard.0, fs::Permissions::from_mode(0o600)).is_err() {
                return Err("Failed to secure ephemeral cookie file permissions".to_string());
            }
        }
        Ok(guard)
    }

    pub(super) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempCookieFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub(crate) fn prune_orphaned_cookie_files_in_dir(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let is_cookie_file = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with("pdm-ytdlp-cookies-") && name.ends_with(".txt"));
        if !is_cookie_file {
            continue;
        }
        if fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_file()) {
            let _ = fs::remove_file(&path);
        }
    }
}

pub(crate) fn prune_orphaned_cookie_files(app: &tauri::AppHandle) {
    if let Ok(base) = app.path().app_local_data_dir() {
        prune_orphaned_cookie_files_in_dir(&base.join("cookies"));
    }
}

pub(crate) fn prune_orphaned_proxy_config_files_in_dir(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let is_proxy_file = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with("pdm-ytdlp-proxy-") && name.ends_with(".conf"));
        if !is_proxy_file {
            continue;
        }
        if fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_file()) {
            let _ = fs::remove_file(&path);
        }
    }
}

pub(crate) fn prune_orphaned_proxy_config_files(app: &tauri::AppHandle) {
    if let Ok(base) = app.path().app_local_data_dir() {
        prune_orphaned_proxy_config_files_in_dir(&base.join("proxy-tmp"));
    }
}

pub(super) fn normalize_cookie_host(raw_host: &str) -> Result<String, String> {
    let cleaned = raw_host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if cleaned.is_empty()
        || cleaned == "localhost"
        || cleaned.ends_with(".localhost")
        || cleaned.ends_with(".local")
    {
        return Err("Cookies are not allowed for this host".to_string());
    }
    if cleaned.parse::<std::net::IpAddr>().is_ok() {
        return Ok(cleaned);
    }
    if !cleaned
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.'))
    {
        return Err("Invalid cookie target host".to_string());
    }
    let labels: Vec<&str> = cleaned.split('.').collect();
    if labels.len() < 2 || labels.iter().any(|l| l.is_empty()) {
        return Err("Cookie target host must be a valid domain".to_string());
    }
    Ok(cleaned)
}

/// Returns `(domain, include_subdomains)`.
/// Defaults to host-only `(cleaned, false)` for IP literals and all unlisted domains
/// to prevent cross-tenant cookie widening (e.g. `.github.io`, `.com.bd`, `.amazonaws.com`).
pub(crate) fn cookie_domain_for_host(raw_host: &str) -> Result<(String, bool), String> {
    let cleaned = normalize_cookie_host(raw_host)?;
    if cleaned.parse::<std::net::IpAddr>().is_ok() {
        return Ok((cleaned, false));
    }
    for &base in SUBDOMAIN_COOKIE_ALLOWLIST {
        if cleaned == base || cleaned.ends_with(&format!(".{}", base)) {
            return Ok((format!(".{}", base), true));
        }
    }
    Ok((cleaned, false))
}

pub(super) fn is_valid_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.bytes().all(|b| {
            b > 0x20
                && b < 0x7f
                && !matches!(
                    b,
                    b';' | b'='
                        | b'('
                        | b')'
                        | b'<'
                        | b'>'
                        | b'@'
                        | b','
                        | b':'
                        | b'\\'
                        | b'"'
                        | b'/'
                        | b'['
                        | b']'
                        | b'?'
                        | b'{'
                        | b'}'
                )
        })
}

pub(crate) fn format_netscape_cookies(
    raw_cookie_header: &str,
    target_url: &reqwest::Url,
) -> Result<Option<String>, String> {
    if raw_cookie_header.len() > MAX_COOKIE_HEADER_BYTES {
        return Err(format!(
            "Cookie header exceeds maximum allowed size ({} bytes)",
            MAX_COOKIE_HEADER_BYTES
        ));
    }
    if raw_cookie_header.trim().is_empty() {
        return Ok(None);
    }
    let host = target_url
        .host_str()
        .ok_or_else(|| "Target URL missing host for cookies".to_string())?;
    let exact_host = normalize_cookie_host(host)?;
    let (scoped_domain, scoped_subdomains) = cookie_domain_for_host(&exact_host)?;
    let is_secure = if target_url.scheme() == "https" {
        "TRUE"
    } else {
        "FALSE"
    };

    let mut out = String::from("# Netscape HTTP Cookie File\n");
    let mut wrote_any = false;
    for segment in raw_cookie_header.split(';') {
        if segment.contains(['\r', '\n', '\t', '\0']) {
            continue;
        }
        let trimmed = segment.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((raw_name, raw_value)) = trimmed.split_once('=') else {
            continue;
        };
        let name = raw_name.trim();
        let value = raw_value.trim();
        if !is_valid_cookie_name(name) || value.chars().any(|c| c.is_control()) {
            continue;
        }
        let (cookie_domain, include_subdomains) = if name.starts_with("__Host-") {
            (exact_host.as_str(), "FALSE")
        } else if scoped_subdomains {
            (scoped_domain.as_str(), "TRUE")
        } else {
            (scoped_domain.as_str(), "FALSE")
        };
        out.push_str(&format!(
            "{}\t{}\t/\t{}\t0\t{}\t{}\n",
            cookie_domain, include_subdomains, is_secure, name, value
        ));
        wrote_any = true;
    }

    if !wrote_any {
        Ok(None)
    } else {
        Ok(Some(out))
    }
}

