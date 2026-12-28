use serde_json::Value;
use std::fs;
use std::sync::Arc;
use std::thread;
use tauri::{Emitter, Manager};
use tauri_plugin_store::StoreExt;
use tiny_http::{Header, Response, Server};

use crate::desktop::activate_app_window;
use crate::net_security::{is_allowed_loopback_host, is_allowed_sec_fetch_site};

const MAX_EXTENSION_HTTP_WORKERS: usize = 8;
const MAX_CORS_REQUEST_HEADERS_BYTES: usize = 256;
const BRIDGE_PORT_RANGE: [u16; 2] = [6801, 6810];
const MAX_BRIDGE_PAYLOAD_BYTES: usize = 1024 * 1024;
const MAX_BRIDGE_REQUESTS_PER_SEC: usize = 20;
const MAX_ALLOWED_EXTENSION_IDS: usize = 64;
const MAX_BATCH_DOWNLOAD_URLS: usize = 100;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct BridgeConfigFile {
    token: String,
    #[serde(default)]
    allowed_extension_ids: Vec<String>,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeConfigResponse {
    pub token: String,
    pub allowed_extension_ids: Vec<String>,
    pub port_range: [u16; 2],
}

struct BridgeRateLimiter {
    timestamps: std::collections::VecDeque<std::time::Instant>,
    max_per_sec: usize,
}

impl BridgeRateLimiter {
    fn new(max_per_sec: usize) -> Self {
        Self {
            timestamps: std::collections::VecDeque::new(),
            max_per_sec,
        }
    }

    fn allow(&mut self, now: std::time::Instant) -> bool {
        let window = std::time::Duration::from_secs(1);
        while let Some(&front) = self.timestamps.front() {
            if now.saturating_duration_since(front) >= window {
                self.timestamps.pop_front();
            } else {
                break;
            }
        }
        if self.timestamps.len() >= self.max_per_sec {
            return false;
        }
        self.timestamps.push_back(now);
        true
    }
}

pub(crate) struct BridgeConfigState {
    config_path: std::path::PathBuf,
    inner: std::sync::Mutex<BridgeConfigFile>,
    port_range: [u16; 2],
    rate_limiter: std::sync::Mutex<BridgeRateLimiter>,
}

impl BridgeConfigState {
    fn snapshot(&self) -> Result<BridgeConfigFile, String> {
        self.inner
            .lock()
            .map(|g| g.clone())
            .map_err(|_| "Bridge config lock poisoned".to_string())
    }

    fn check_rate_limit(&self) -> bool {
        self.rate_limiter
            .lock()
            .map(|mut rl| rl.allow(std::time::Instant::now()))
            .unwrap_or(false)
    }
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

pub(crate) fn generate_hex_token<const N: usize>(label: &str) -> Result<String, String> {
    let mut bytes = [0u8; N];
    getrandom::getrandom(&mut bytes).map_err(|e| {
        format!(
            "Failed to generate cryptographically secure {}: {}",
            label, e
        )
    })?;
    Ok(bytes.iter().map(|b| format!("{:02x}", b)).collect())
}

fn generate_bridge_token() -> Result<String, String> {
    generate_hex_token::<32>("bridge token")
}

pub(crate) fn generate_ephemeral_token() -> Result<String, String> {
    generate_hex_token::<16>("token")
}

fn is_valid_bridge_token(token: &str) -> bool {
    token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn write_secure_file_0600(
    path: &std::path::Path,
    contents: &[u8],
) -> Result<(), String> {
    use std::io::Write;
    let parent = path
        .parent()
        .ok_or_else(|| "Target config file has no parent directory".to_string())?;
    fs::create_dir_all(parent).map_err(|e| {
        format!(
            "Failed to create config directory '{}': {}",
            parent.display(),
            e
        )
    })?;

    let nonce = generate_ephemeral_token()?;
    let tmp_name = format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("pdm-secret"),
        nonce
    );
    let tmp_path = parent.join(tmp_name);

    let mut open_opts = fs::OpenOptions::new();
    open_opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.mode(0o600);
    }

    let mut file = open_opts.open(&tmp_path).map_err(|e| {
        format!(
            "Failed to create secure temp file '{}': {}",
            tmp_path.display(),
            e
        )
    })?;
    if let Err(err) = file.write_all(contents).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to write secure file '{}': {}",
            path.display(),
            err
        ));
    }
    drop(file);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600)) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "Failed to set 0600 permissions on '{}': {}",
                tmp_path.display(),
                err
            ));
        }
    }

    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to finalize secure file '{}': {}",
            path.display(),
            err
        ));
    }

    Ok(())
}

pub(crate) fn ensure_file_mode_0600(path: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(path, fs::Permissions::from_mode(0o600)) {
            log::warn!(
                "Failed to enforce 0600 permissions on '{}': {}",
                path.display(),
                err
            );
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}

fn validate_extension_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("Invalid extension ID '{}'", raw));
    }
    let lower = trimmed.to_ascii_lowercase();
    let is_chrome = lower.len() == 32 && lower.bytes().all(|b| matches!(b, b'a'..=b'p'));
    let is_uuid = is_valid_uuid_hex_hyphen(&lower);
    if is_chrome || is_uuid {
        Ok(lower)
    } else {
        Err(format!(
            "Invalid extension ID '{}': expected Chrome 32-char [a-p] ID or UUID",
            trimmed
        ))
    }
}

fn validate_extension_ids(ids: Vec<String>) -> Result<Vec<String>, String> {
    if ids.len() > MAX_ALLOWED_EXTENSION_IDS {
        return Err(format!(
            "Too many extension IDs: maximum is {}",
            MAX_ALLOWED_EXTENSION_IDS
        ));
    }
    let mut normalized = Vec::with_capacity(ids.len());
    for raw in ids {
        if raw.trim().is_empty() {
            continue;
        }
        let id = validate_extension_id(&raw)?;
        if !normalized.contains(&id) {
            normalized.push(id);
        }
    }
    Ok(normalized)
}

pub(crate) fn resolve_rust_config_dir(
    app: &tauri::AppHandle,
) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_config_dir()
        .or_else(|_| app.path().app_local_data_dir())
        .map_err(|e| format!("Failed to resolve app config directory: {}", e))
}

pub(crate) fn load_or_init_bridge_config(
    config_path: std::path::PathBuf,
    legacy_allowed_ids: Vec<String>,
) -> Result<Arc<BridgeConfigState>, String> {
    let mut needs_write = false;
    let cfg = if config_path.exists() {
        ensure_file_mode_0600(&config_path);
        match fs::read_to_string(&config_path)
            .ok()
            .and_then(|s| serde_json::from_str::<BridgeConfigFile>(&s).ok())
        {
            Some(mut parsed) => {
                if !is_valid_bridge_token(&parsed.token) {
                    parsed.token = generate_bridge_token()?;
                    needs_write = true;
                }
                let valid_ids: Vec<String> = parsed
                    .allowed_extension_ids
                    .into_iter()
                    .filter_map(|id| validate_extension_id(&id).ok())
                    .collect();
                parsed.allowed_extension_ids = valid_ids;
                parsed
            }
            None => {
                needs_write = true;
                BridgeConfigFile {
                    token: generate_bridge_token()?,
                    allowed_extension_ids: legacy_allowed_ids
                        .into_iter()
                        .filter_map(|id| validate_extension_id(&id).ok())
                        .collect(),
                }
            }
        }
    } else {
        needs_write = true;
        BridgeConfigFile {
            token: generate_bridge_token()?,
            allowed_extension_ids: legacy_allowed_ids
                .into_iter()
                .filter_map(|id| validate_extension_id(&id).ok())
                .collect(),
        }
    };

    if needs_write {
        let serialized = serde_json::to_vec_pretty(&cfg)
            .map_err(|e| format!("Failed to serialize bridge config: {}", e))?;
        write_secure_file_0600(&config_path, &serialized)?;
    }

    Ok(Arc::new(BridgeConfigState {
        config_path,
        inner: std::sync::Mutex::new(cfg),
        port_range: BRIDGE_PORT_RANGE,
        rate_limiter: std::sync::Mutex::new(BridgeRateLimiter::new(MAX_BRIDGE_REQUESTS_PER_SEC)),
    }))
}

#[tauri::command]
pub fn get_bridge_config(
    state: tauri::State<Arc<BridgeConfigState>>,
) -> Result<BridgeConfigResponse, String> {
    let cfg = state.snapshot()?;
    Ok(BridgeConfigResponse {
        token: cfg.token,
        allowed_extension_ids: cfg.allowed_extension_ids,
        port_range: state.port_range,
    })
}

#[tauri::command]
pub fn regenerate_bridge_token(
    state: tauri::State<Arc<BridgeConfigState>>,
) -> Result<String, String> {
    let new_token = generate_bridge_token()?;
    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "Bridge config lock poisoned".to_string())?;
    let mut updated = guard.clone();
    updated.token = new_token.clone();
    let serialized = serde_json::to_vec_pretty(&updated)
        .map_err(|e| format!("Failed to serialize bridge config: {}", e))?;
    write_secure_file_0600(&state.config_path, &serialized)?;
    *guard = updated;
    Ok(new_token)
}

#[tauri::command]
pub fn set_allowed_extension_ids(
    state: tauri::State<Arc<BridgeConfigState>>,
    ids: Vec<String>,
) -> Result<Vec<String>, String> {
    let validated = validate_extension_ids(ids)?;
    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "Bridge config lock poisoned".to_string())?;
    let mut updated = guard.clone();
    updated.allowed_extension_ids = validated.clone();
    let serialized = serde_json::to_vec_pretty(&updated)
        .map_err(|e| format!("Failed to serialize bridge config: {}", e))?;
    write_secure_file_0600(&state.config_path, &serialized)?;
    *guard = updated;
    Ok(validated)
}

fn bind_extension_http_server(start: u16, end: u16, reserved_aria2_port: u16) -> Option<Server> {
    if start > end {
        return None;
    }
    for port in start..=end {
        if reserved_aria2_port > 0 && port == reserved_aria2_port {
            continue;
        }
        if let Ok(s) = Server::http(format!("127.0.0.1:{}", port)) {
            return Some(s);
        }
    }
    None
}

fn is_valid_uuid_hex_hyphen(s: &str) -> bool {
    if s.len() != 36 {
        return false;
    }
    s.bytes().enumerate().all(|(idx, b)| {
        if matches!(idx, 8 | 13 | 18 | 23) {
            b == b'-'
        } else {
            b.is_ascii_hexdigit()
        }
    })
}

fn is_allowed_extension_origin(origin: &str, allowed_ids: Option<&[String]>) -> bool {
    if origin.is_empty() || origin.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }

    let ext_id = if let Some(id) = origin.strip_prefix("chrome-extension://") {
        if id.len() == 32 && id.bytes().all(|b| matches!(b, b'a'..=b'p')) {
            id
        } else {
            return false;
        }
    } else if let Some(uuid) = origin
        .strip_prefix("moz-extension://")
        .or_else(|| origin.strip_prefix("safari-web-extension://"))
    {
        if is_valid_uuid_hex_hyphen(uuid) {
            uuid
        } else {
            return false;
        }
    } else {
        return false;
    };

    if let Some(ids) = allowed_ids {
        let non_empty: Vec<&str> = ids
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect();
        if !non_empty.is_empty() {
            return non_empty.iter().any(|id| id.eq_ignore_ascii_case(ext_id));
        }
    }

    true
}

fn sanitize_cors_request_headers(raw: Option<&str>) -> String {
    let Some(input) = raw else {
        return "Content-Type".to_string();
    };
    let mut allowed = Vec::new();
    let mut total_bytes = 0usize;
    for part in input.split(',') {
        let token = part.trim();
        if token.is_empty()
            || token.bytes().any(|b| b < 0x20 || b == 0x7f)
            || !token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            continue;
        }
        if allowed
            .iter()
            .any(|existing: &String| existing.eq_ignore_ascii_case(token))
        {
            continue;
        }
        let added_len = token.len() + if allowed.is_empty() { 0 } else { 2 };
        if total_bytes + added_len > MAX_CORS_REQUEST_HEADERS_BYTES {
            break;
        }
        total_bytes += added_len;
        allowed.push(token.to_string());
    }
    if allowed.is_empty() {
        "Content-Type".to_string()
    } else {
        allowed.join(", ")
    }
}

fn respond_extension_text(
    request: tiny_http::Request,
    status: u16,
    body: &str,
    cors_origin: Option<&str>,
) {
    let mut resp = Response::from_string(body).with_status_code(tiny_http::StatusCode(status));
    if let Ok(h) = Header::from_bytes(&b"X-Content-Type-Options"[..], &b"nosniff"[..]) {
        resp.add_header(h);
    }
    if let Some(o) = cors_origin {
        if let Ok(h) = Header::from_bytes(&b"Access-Control-Allow-Origin"[..], o.as_bytes()) {
            resp.add_header(h);
        }
    }
    let _ = request.respond(resp);
}

fn respond_extension_json(
    request: tiny_http::Request,
    status: u16,
    body: &str,
    cors_origin: Option<&str>,
) {
    let mut resp = Response::from_string(body).with_status_code(tiny_http::StatusCode(status));
    if let Ok(h) = Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]) {
        resp.add_header(h);
    }
    if let Ok(h) = Header::from_bytes(&b"X-Content-Type-Options"[..], &b"nosniff"[..]) {
        resp.add_header(h);
    }
    if let Some(o) = cors_origin {
        if let Ok(h) = Header::from_bytes(&b"Access-Control-Allow-Origin"[..], o.as_bytes()) {
            resp.add_header(h);
        }
    }
    let _ = request.respond(resp);
}

fn validate_http_url(raw: &str, field_name: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err(format!("Invalid '{}' field", field_name));
    }
    let parsed = tauri_plugin_http::reqwest::Url::parse(trimmed)
        .map_err(|e| format!("Invalid '{}': {}", field_name, e))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("'{}' must use http or https scheme", field_name));
    }
    Ok(trimmed.to_string())
}

fn validate_optional_metadata_fields(obj: &serde_json::Map<String, Value>) -> Result<(), String> {
    for field in ["filename", "referrer", "cookies", "userAgent"] {
        if let Some(val) = obj.get(field) {
            if val.is_null() {
                continue;
            }
            let Some(s) = val.as_str() else {
                return Err(format!("Optional field '{}' must be a string", field));
            };
            if s.chars().any(|c| c.is_control()) {
                return Err(format!(
                    "Optional field '{}' must not contain control characters",
                    field
                ));
            }
        }
    }
    if let Some(val) = obj.get("pageUrl") {
        if !val.is_null() {
            let Some(s) = val.as_str() else {
                return Err("Optional field 'pageUrl' must be a string".to_string());
            };
            if !s.trim().is_empty() {
                validate_http_url(s, "pageUrl")?;
            }
        }
    }
    Ok(())
}

pub(crate) fn validate_download_payload_value(value: &Value) -> Result<Value, String> {
    let Some(obj) = value.as_object() else {
        return Err("Payload must be a JSON object".to_string());
    };
    let Some(raw_url) = obj.get("url").and_then(|v| v.as_str()) else {
        return Err("Missing required string field 'url'".to_string());
    };
    validate_http_url(raw_url, "url")?;
    validate_optional_metadata_fields(obj)?;
    Ok(value.clone())
}

#[cfg(test)]
fn validate_bridge_download_payload(content: &str) -> Result<Value, String> {
    let json: Value =
        serde_json::from_str(content).map_err(|e| format!("Invalid JSON payload: {}", e))?;
    validate_download_payload_value(&json)
}

pub(crate) fn validate_batch_download_payload(value: &Value) -> Result<Value, String> {
    let Some(obj) = value.as_object() else {
        return Err("Payload must be a JSON object".to_string());
    };
    validate_optional_metadata_fields(obj)?;
    let Some(urls) = obj.get("urls").and_then(Value::as_array) else {
        return Err("Missing required array field 'urls'".to_string());
    };
    if urls.is_empty() || urls.len() > MAX_BATCH_DOWNLOAD_URLS {
        return Err(format!(
            "Batch 'urls' array must contain between 1 and {} items",
            MAX_BATCH_DOWNLOAD_URLS
        ));
    }
    for (idx, item) in urls.iter().enumerate() {
        if let Some(raw_url) = item.as_str() {
            validate_http_url(raw_url, &format!("urls[{}]", idx))?;
        } else if let Some(item_obj) = item.as_object() {
            let Some(raw_url) = item_obj.get("url").and_then(Value::as_str) else {
                return Err(format!("Missing required string field 'urls[{}].url'", idx));
            };
            validate_http_url(raw_url, &format!("urls[{}].url", idx))?;
            validate_optional_metadata_fields(item_obj)?;
        } else {
            return Err(format!(
                "Batch entry 'urls[{}]' must be a string or object",
                idx
            ));
        }
    }
    Ok(value.clone())
}

pub(crate) fn validate_grab_media_payload(value: &Value) -> Result<Value, String> {
    let Some(obj) = value.as_object() else {
        return Err("Payload must be a JSON object".to_string());
    };
    validate_optional_metadata_fields(obj)?;

    let mut has_valid_url = false;
    if let Some(val) = obj.get("url") {
        if !val.is_null() {
            let Some(s) = val.as_str() else {
                return Err("Field 'url' must be a string".to_string());
            };
            if !s.trim().is_empty() {
                validate_http_url(s, "url")?;
                has_valid_url = true;
            }
        }
    }
    if let Some(val) = obj.get("pageUrl") {
        if !val.is_null() {
            let Some(s) = val.as_str() else {
                return Err("Field 'pageUrl' must be a string".to_string());
            };
            if !s.trim().is_empty() {
                validate_http_url(s, "pageUrl")?;
                has_valid_url = true;
            }
        }
    }

    if !has_valid_url {
        return Err(
            "Grab media payload requires a valid http/https 'url' or 'pageUrl'".to_string(),
        );
    }
    Ok(value.clone())
}

#[derive(Debug, PartialEq, Eq)]
enum BridgeRequestAction {
    Health {
        paired: bool,
        cors_origin: Option<String>,
    },
    Show {
        cors_origin: String,
    },
    Download {
        payload: Value,
        cors_origin: String,
    },
    DownloadBatch {
        payload: Value,
        cors_origin: String,
    },
    GrabMedia {
        payload: Value,
        cors_origin: String,
    },
    Preflight {
        cors_origin: String,
        allow_headers: String,
    },
    Reject {
        status: u16,
        body: &'static str,
    },
}

struct BridgeRequestMeta<'a> {
    method: &'a str,
    path: &'a str,
    host_valid: bool,
    sec_fetch_site_valid: bool,
    origin: Option<&'a str>,
    token_header: Option<&'a str>,
    req_headers_header: Option<&'a str>,
    rate_allowed: bool,
}

fn evaluate_bridge_request(
    meta: &BridgeRequestMeta<'_>,
    cfg: &BridgeConfigFile,
) -> BridgeRequestAction {
    if !meta.host_valid || !meta.sec_fetch_site_valid {
        return BridgeRequestAction::Reject {
            status: 403,
            body: "Forbidden",
        };
    }

    let allowed_ids_slice = if cfg.allowed_extension_ids.is_empty() {
        None
    } else {
        Some(cfg.allowed_extension_ids.as_slice())
    };
    let valid_origin = meta
        .origin
        .filter(|o| is_allowed_extension_origin(o, allowed_ids_slice))
        .map(str::to_string);
    let token_ok = meta
        .token_header
        .map(str::trim)
        .is_some_and(|provided| constant_time_eq(provided.as_bytes(), cfg.token.as_bytes()));

    if meta.method == "GET" && meta.path == "/health" {
        return BridgeRequestAction::Health {
            paired: token_ok,
            cors_origin: valid_origin,
        };
    }

    let Some(orig_str) = valid_origin else {
        return BridgeRequestAction::Reject {
            status: 403,
            body: "Forbidden",
        };
    };

    if meta.method == "OPTIONS" {
        let mut allow_headers = sanitize_cors_request_headers(meta.req_headers_header);
        if !allow_headers
            .split(',')
            .any(|h| h.trim().eq_ignore_ascii_case("X-PDM-Token"))
        {
            allow_headers = format!("{}, X-PDM-Token", allow_headers);
        }
        return BridgeRequestAction::Preflight {
            cors_origin: orig_str,
            allow_headers,
        };
    }

    if !meta.rate_allowed {
        return BridgeRequestAction::Reject {
            status: 429,
            body: "Too Many Requests",
        };
    }

    if !token_ok {
        return BridgeRequestAction::Reject {
            status: 401,
            body: "Unauthorized",
        };
    }

    if meta.method == "GET" && meta.path == "/show" {
        BridgeRequestAction::Show {
            cors_origin: orig_str,
        }
    } else if meta.method == "POST" && meta.path == "/download" {
        // Placeholder: caller validates body before returning Download
        BridgeRequestAction::Download {
            payload: Value::Null,
            cors_origin: orig_str,
        }
    } else if meta.method == "POST" && meta.path == "/downloads/batch" {
        // Placeholder: caller validates body before returning DownloadBatch
        BridgeRequestAction::DownloadBatch {
            payload: Value::Null,
            cors_origin: orig_str,
        }
    } else if meta.method == "POST" && meta.path == "/grab-media" {
        // Placeholder: caller validates body before returning GrabMedia
        BridgeRequestAction::GrabMedia {
            payload: Value::Null,
            cors_origin: orig_str,
        }
    } else {
        BridgeRequestAction::Reject {
            status: 404,
            body: "Not Found",
        }
    }
}

pub(crate) fn read_legacy_allowed_extension_ids(app_handle: &tauri::AppHandle) -> Vec<String> {
    app_handle
        .store("settings.json")
        .ok()
        .and_then(|store| store.get("allowedExtensionIds"))
        .and_then(|val| val.as_array().cloned())
        .map(|arr| {
            arr.into_iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn read_bounded_json_body(
    request: &mut tiny_http::Request,
    content_length: Option<usize>,
) -> Result<Value, (u16, &'static str)> {
    use std::io::Read;
    if content_length.is_some_and(|len| len > MAX_BRIDGE_PAYLOAD_BYTES) {
        return Err((413, "Payload Too Large"));
    }
    let mut buf = Vec::new();
    if request
        .as_reader()
        .take((MAX_BRIDGE_PAYLOAD_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .is_err()
    {
        return Err((400, "Bad Request"));
    }
    if buf.len() > MAX_BRIDGE_PAYLOAD_BYTES {
        return Err((413, "Payload Too Large"));
    }
    serde_json::from_slice(&buf).map_err(|_| (400, "Bad Request"))
}

fn handle_extension_http_request(
    mut request: tiny_http::Request,
    bound_port: u16,
    app_handle: &tauri::AppHandle,
    bridge_state: &BridgeConfigState,
) {
    let find_header = |name: &str| -> Option<String> {
        request
            .headers()
            .iter()
            .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
            .map(|h| h.value.as_str().to_string())
    };

    let Ok(cfg) = bridge_state.snapshot() else {
        respond_extension_text(request, 500, "Internal Server Error", None);
        return;
    };

    let method = request.method().as_str().to_string();
    let url_path = request.url().split('?').next().unwrap_or("").to_string();
    let host_valid = is_allowed_loopback_host(&request, bound_port);
    let sec_fetch_site_valid = is_allowed_sec_fetch_site(&request);
    let origin = find_header("Origin");
    let token_header = find_header("X-PDM-Token");
    let req_headers_header = find_header("Access-Control-Request-Headers");
    let content_length = find_header("Content-Length").and_then(|v| v.trim().parse::<usize>().ok());

    let needs_rate_check = method != "OPTIONS" && !(method == "GET" && url_path == "/health");
    let rate_allowed = !needs_rate_check || bridge_state.check_rate_limit();

    let req_meta = BridgeRequestMeta {
        method: &method,
        path: &url_path,
        host_valid,
        sec_fetch_site_valid,
        origin: origin.as_deref(),
        token_header: token_header.as_deref(),
        req_headers_header: req_headers_header.as_deref(),
        rate_allowed,
    };

    match evaluate_bridge_request(&req_meta, &cfg) {
        BridgeRequestAction::Health {
            paired,
            cors_origin,
        } => {
            let body = serde_json::json!({
                "app": "purrfect-download-manager",
                "protocol": 1,
                "paired": paired,
            })
            .to_string();
            respond_extension_json(request, 200, &body, cors_origin.as_deref());
        }
        BridgeRequestAction::Show { cors_origin } => {
            activate_app_window(app_handle);
            respond_extension_json(request, 200, r#"{"ok":true}"#, Some(&cors_origin));
        }
        BridgeRequestAction::Preflight {
            cors_origin,
            allow_headers,
        } => {
            let mut response = Response::empty(204);
            if let Ok(h) = Header::from_bytes(&b"X-Content-Type-Options"[..], &b"nosniff"[..]) {
                response.add_header(h);
            }
            if let Ok(h) =
                Header::from_bytes(&b"Access-Control-Allow-Origin"[..], cors_origin.as_bytes())
            {
                response.add_header(h);
            }
            if let Ok(h) = Header::from_bytes(
                &b"Access-Control-Allow-Methods"[..],
                &b"POST, GET, OPTIONS"[..],
            ) {
                response.add_header(h);
            }
            if let Ok(h) = Header::from_bytes(
                &b"Access-Control-Allow-Headers"[..],
                allow_headers.as_bytes(),
            ) {
                response.add_header(h);
            }
            if let Ok(h) = Header::from_bytes(&b"Access-Control-Max-Age"[..], &b"86400"[..]) {
                response.add_header(h);
            }
            let _ = request.respond(response);
        }
        BridgeRequestAction::Download { cors_origin, .. } => {
            let value = match read_bounded_json_body(&mut request, content_length) {
                Ok(v) => v,
                Err((status, body)) => {
                    respond_extension_text(request, status, body, Some(&cors_origin));
                    return;
                }
            };
            match validate_download_payload_value(&value) {
                Ok(json) => {
                    let _ = app_handle.emit("browser-download", json);
                    respond_extension_json(request, 200, r#"{"ok":true}"#, Some(&cors_origin));
                }
                Err(_) => {
                    respond_extension_text(request, 400, "Bad Request", Some(&cors_origin));
                }
            }
        }
        BridgeRequestAction::DownloadBatch { cors_origin, .. } => {
            let value = match read_bounded_json_body(&mut request, content_length) {
                Ok(v) => v,
                Err((status, body)) => {
                    respond_extension_text(request, status, body, Some(&cors_origin));
                    return;
                }
            };
            match validate_batch_download_payload(&value) {
                Ok(json) => {
                    let count = json
                        .get("urls")
                        .and_then(Value::as_array)
                        .map(|a| a.len())
                        .unwrap_or(0);
                    let _ = app_handle.emit("browser-download-batch", json);
                    let body = serde_json::json!({ "ok": true, "count": count }).to_string();
                    respond_extension_json(request, 200, &body, Some(&cors_origin));
                }
                Err(_) => {
                    respond_extension_text(request, 400, "Bad Request", Some(&cors_origin));
                }
            }
        }
        BridgeRequestAction::GrabMedia { cors_origin, .. } => {
            let value = match read_bounded_json_body(&mut request, content_length) {
                Ok(v) => v,
                Err((status, body)) => {
                    respond_extension_text(request, status, body, Some(&cors_origin));
                    return;
                }
            };
            match validate_grab_media_payload(&value) {
                Ok(json) => {
                    let _ = app_handle.emit("browser-grab-media", json);
                    respond_extension_json(request, 200, r#"{"ok":true}"#, Some(&cors_origin));
                }
                Err(_) => {
                    respond_extension_text(request, 400, "Bad Request", Some(&cors_origin));
                }
            }
        }
        BridgeRequestAction::Reject { status, body } => {
            respond_extension_text(request, status, body, None);
        }
    }
}

fn try_acquire_extension_slot(active: &std::sync::atomic::AtomicUsize) -> bool {
    use std::sync::atomic::Ordering;
    let mut current = active.load(Ordering::Acquire);
    loop {
        if current >= MAX_EXTENSION_HTTP_WORKERS {
            return false;
        }
        match active.compare_exchange_weak(
            current,
            current + 1,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => return true,
            Err(observed) => current = observed,
        }
    }
}

struct ExtensionSlotGuard(Arc<std::sync::atomic::AtomicUsize>);

impl Drop for ExtensionSlotGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
    }
}

// Note: tiny_http 0.12 does not expose per-socket read timeouts on Server::incoming_requests().
// Worker starvation is mitigated via the bounded 8-worker pool (immediate 503 when saturated),
// bounded 1 MiB payload reads, Content-Length rejection, and per-second rate limiting.
fn run_extension_http_server(
    server: Server,
    bound_port: u16,
    app_handle: tauri::AppHandle,
    bridge_state: Arc<BridgeConfigState>,
) {
    use std::collections::VecDeque;
    use std::sync::{atomic::AtomicUsize, Condvar, Mutex};

    struct QueueState {
        queue: VecDeque<tiny_http::Request>,
        active_workers: usize,
        idle_workers: usize,
        shutdown: bool,
    }

    let pool = Arc::new((
        Mutex::new(QueueState {
            queue: VecDeque::new(),
            active_workers: 0,
            idle_workers: 0,
            shutdown: false,
        }),
        Condvar::new(),
    ));
    let active_requests = Arc::new(AtomicUsize::new(0));

    for request in server.incoming_requests() {
        if !try_acquire_extension_slot(&active_requests) {
            respond_extension_text(request, 503, "Service Unavailable", None);
            continue;
        }

        let (lock, cvar) = &*pool;
        let need_spawn = {
            let Ok(mut guard) = lock.lock() else {
                active_requests.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
                respond_extension_text(request, 503, "Service Unavailable", None);
                continue;
            };
            guard.queue.push_back(request);
            if guard.idle_workers == 0 && guard.active_workers < MAX_EXTENSION_HTTP_WORKERS {
                guard.active_workers += 1;
                true
            } else {
                cvar.notify_one();
                false
            }
        };

        if need_spawn {
            let worker_pool = Arc::clone(&pool);
            let worker_active = Arc::clone(&active_requests);
            let worker_app = app_handle.clone();
            let worker_bridge = Arc::clone(&bridge_state);
            if let Err(err) = thread::Builder::new()
                .name("pdm-ext-http-worker".to_string())
                .spawn(move || {
                    let (wlock, wcvar) = &*worker_pool;
                    loop {
                        let maybe_req = {
                            let Ok(mut guard) = wlock.lock() else {
                                return;
                            };
                            loop {
                                if let Some(req) = guard.queue.pop_front() {
                                    break Some(req);
                                }
                                if guard.shutdown {
                                    guard.active_workers = guard.active_workers.saturating_sub(1);
                                    break None;
                                }
                                guard.idle_workers += 1;
                                let (next_guard, wait_res) = match wcvar
                                    .wait_timeout(guard, std::time::Duration::from_secs(5))
                                {
                                    Ok(res) => res,
                                    Err(poisoned) => poisoned.into_inner(),
                                };
                                guard = next_guard;
                                guard.idle_workers = guard.idle_workers.saturating_sub(1);
                                if let Some(req) = guard.queue.pop_front() {
                                    break Some(req);
                                }
                                if guard.shutdown || wait_res.timed_out() {
                                    guard.active_workers = guard.active_workers.saturating_sub(1);
                                    break None;
                                }
                            }
                        };
                        let Some(req) = maybe_req else {
                            break;
                        };
                        let _slot_guard = ExtensionSlotGuard(Arc::clone(&worker_active));
                        handle_extension_http_request(req, bound_port, &worker_app, &worker_bridge);
                    }
                })
            {
                log::warn!("Failed to spawn extension HTTP worker: {}", err);
                let mut popped = None;
                if let Ok(mut guard) = lock.lock() {
                    guard.active_workers = guard.active_workers.saturating_sub(1);
                    if guard.active_workers == 0 {
                        popped = guard.queue.pop_back();
                    } else {
                        cvar.notify_one();
                    }
                }
                if let Some(req) = popped {
                    active_requests.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
                    respond_extension_text(req, 503, "Service Unavailable", None);
                }
            }
        }
    }

    if let Ok(mut guard) = pool.0.lock() {
        guard.shutdown = true;
        pool.1.notify_all();
    };
}

pub(crate) fn spawn_extension_http_server(
    app_handle: tauri::AppHandle,
    bridge_state: Arc<BridgeConfigState>,
    aria2_port: u16,
) {
    thread::spawn(move || {
        let server = match bind_extension_http_server(
            BRIDGE_PORT_RANGE[0],
            BRIDGE_PORT_RANGE[1],
            aria2_port,
        ) {
            Some(s) => s,
            None => {
                eprintln!("Failed to bind to any port in range 6801-6810");
                return;
            }
        };
        let bound_port = server
            .server_addr()
            .to_ip()
            .map(|addr| addr.port())
            .unwrap_or(0);
        run_extension_http_server(server, bound_port, app_handle, bridge_state);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::net_security::{is_allowed_loopback_host_value, is_allowed_sec_fetch_site_value};

    #[test]
    fn test_generate_ephemeral_token() {
        let token1 = generate_ephemeral_token().expect("CSPRNG token1");
        let token2 = generate_ephemeral_token().expect("CSPRNG token2");
        assert_eq!(token1.len(), 32);
        assert_eq!(token2.len(), 32);
        assert!(token1
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        assert!(token2
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        assert_ne!(token1, token2);
    }

    #[test]
    fn test_cors_preflight_headers_creation() {
        let origin = "chrome-extension://abcdefghijklmnopqrstuvwxyz123456";
        let allow_origin_h =
            Header::from_bytes(&b"Access-Control-Allow-Origin"[..], origin.as_bytes()).unwrap();
        assert_eq!(allow_origin_h.field.as_str(), "Access-Control-Allow-Origin");
        assert_eq!(allow_origin_h.value.as_str(), origin);

        let allow_methods_h = Header::from_bytes(
            &b"Access-Control-Allow-Methods"[..],
            &b"POST, GET, OPTIONS"[..],
        )
        .unwrap();
        assert_eq!(allow_methods_h.value.as_str(), "POST, GET, OPTIONS");

        let allow_headers_h = Header::from_bytes(
            &b"Access-Control-Allow-Headers"[..],
            &b"Content-Type, X-Custom-Header, *"[..],
        )
        .unwrap();
        assert_eq!(
            allow_headers_h.value.as_str(),
            "Content-Type, X-Custom-Header, *"
        );
    }

    #[test]
    fn test_bind_extension_http_server_skips_reserved_aria2_port() {
        let probe = std::net::TcpListener::bind(("127.0.0.1", 0))
            .expect("Failed to probe free ephemeral port");
        let free_port = probe.local_addr().unwrap().port();
        drop(probe);

        // Even though free_port is free, reserving it for aria2 must prevent binding it
        assert!(bind_extension_http_server(free_port, free_port, free_port).is_none());

        // When reserved_aria2_port is 0 or a different port, binding the free port succeeds
        let server = bind_extension_http_server(free_port, free_port, 0);
        assert!(server.is_some());
        drop(server);

        // Find a consecutive free pair (p, p+1) and verify reserving p causes binding p+1
        let mut pair = None;
        for _ in 0..20 {
            if let Ok(l1) = std::net::TcpListener::bind(("127.0.0.1", 0)) {
                let p = l1.local_addr().unwrap().port();
                if let Some(p_next) = p.checked_add(1) {
                    if let Ok(l2) = std::net::TcpListener::bind(("127.0.0.1", p_next)) {
                        drop(l2);
                        drop(l1);
                        pair = Some((p, p_next));
                        break;
                    }
                }
            }
        }

        if let Some((reserved, expected_next)) = pair {
            let server = bind_extension_http_server(reserved, expected_next, reserved)
                .expect("Should bind expected_next when reserved port is skipped");
            let bound_port = server
                .server_addr()
                .to_ip()
                .expect("HTTP server should have IP socket address")
                .port();
            assert_eq!(bound_port, expected_next);
        }
    }

    #[test]
    fn test_extension_http_origin_host_sec_fetch_and_cors_hardening() {
        // Strictly formatted extension origins
        let chrome_ok = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
        let moz_ok = "moz-extension://12345678-1234-5678-9abc-def012345678";
        let safari_ok = "safari-web-extension://ABCDEF12-3456-7890-ABCD-EF1234567890";

        assert!(is_allowed_extension_origin(chrome_ok, None));
        assert!(is_allowed_extension_origin(moz_ok, None));
        assert!(is_allowed_extension_origin(safari_ok, None));

        // Malformed / web origins rejected
        assert!(!is_allowed_extension_origin("https://evil.example", None));
        assert!(!is_allowed_extension_origin("http://127.0.0.1:6801", None));
        assert!(!is_allowed_extension_origin(
            "chrome-extension://short",
            None
        ));
        assert!(!is_allowed_extension_origin(
            "chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
            None
        ));
        assert!(!is_allowed_extension_origin(
            "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html",
            None
        ));
        assert!(!is_allowed_extension_origin(
            "moz-extension://not-a-uuid",
            None
        ));

        // Optional allowedExtensionIds filtering
        let allowlist = vec!["abcdefghijklmnopabcdefghijklmnop".to_string()];
        assert!(is_allowed_extension_origin(chrome_ok, Some(&allowlist)));
        assert!(!is_allowed_extension_origin(moz_ok, Some(&allowlist)));
        assert!(is_allowed_extension_origin(moz_ok, Some(&[])));

        // Host header validation
        assert!(is_allowed_loopback_host_value(Some("127.0.0.1:6801"), 6801));
        assert!(is_allowed_loopback_host_value(Some("localhost:6801"), 6801));
        assert!(!is_allowed_loopback_host_value(
            Some("evil.example:6801"),
            6801
        ));
        assert!(!is_allowed_loopback_host_value(
            Some("127.0.0.1:6802"),
            6801
        ));
        assert!(!is_allowed_loopback_host_value(None, 6801));

        // Sec-Fetch-Site validation
        assert!(is_allowed_sec_fetch_site_value("none"));
        assert!(is_allowed_sec_fetch_site_value("same-origin"));
        assert!(!is_allowed_sec_fetch_site_value("cross-site"));
        assert!(!is_allowed_sec_fetch_site_value("same-site"));

        // CORS Access-Control-Request-Headers sanitization
        assert_eq!(sanitize_cors_request_headers(None), "Content-Type");
        assert_eq!(
            sanitize_cors_request_headers(Some("Content-Type, X-Custom_1, bad\r\nheader, *")),
            "Content-Type, X-Custom_1"
        );
        assert_eq!(
            sanitize_cors_request_headers(Some("evil\r\nInjected: 1")),
            "Content-Type"
        );
        let long_headers = (0..40)
            .map(|i| format!("X-Header-{}", i))
            .collect::<Vec<_>>()
            .join(", ");
        assert!(
            sanitize_cors_request_headers(Some(&long_headers)).len()
                <= MAX_CORS_REQUEST_HEADERS_BYTES
        );
    }

    #[test]
    fn test_bridge_token_constant_time_auth_and_payload_validation() {
        let valid_token = generate_bridge_token().expect("generate bridge token");
        assert_eq!(valid_token.len(), 64);
        assert!(is_valid_bridge_token(&valid_token));
        assert!(!is_valid_bridge_token("short"));
        assert!(constant_time_eq(
            valid_token.as_bytes(),
            valid_token.as_bytes()
        ));
        let wrong_token = "0".repeat(64);
        assert!(!constant_time_eq(
            valid_token.as_bytes(),
            wrong_token.as_bytes()
        ));
        assert!(!constant_time_eq(b"abc", b"abcd"));

        let chrome_ok = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
        let chrome_other = "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba";
        let cfg = BridgeConfigFile {
            token: valid_token.clone(),
            allowed_extension_ids: vec!["abcdefghijklmnopabcdefghijklmnop".to_string()],
        };

        fn mk<'a>(
            method: &'a str,
            path: &'a str,
            origin: Option<&'a str>,
            token_header: Option<&'a str>,
            rate_allowed: bool,
        ) -> BridgeRequestMeta<'a> {
            BridgeRequestMeta {
                method,
                path,
                host_valid: true,
                sec_fetch_site_valid: true,
                origin,
                token_header,
                req_headers_header: None,
                rate_allowed,
            }
        }

        // GET /health: no wildcard CORS, paired reflects token validity
        assert_eq!(
            evaluate_bridge_request(&mk("GET", "/health", None, None, true), &cfg),
            BridgeRequestAction::Health {
                paired: false,
                cors_origin: None,
            }
        );
        assert_eq!(
            evaluate_bridge_request(
                &mk("GET", "/health", Some("https://evil.example"), None, true),
                &cfg
            ),
            BridgeRequestAction::Health {
                paired: false,
                cors_origin: None,
            }
        );
        assert_eq!(
            evaluate_bridge_request(
                &mk("GET", "/health", Some(chrome_ok), Some(&valid_token), true),
                &cfg
            ),
            BridgeRequestAction::Health {
                paired: true,
                cors_origin: Some(chrome_ok.to_string()),
            }
        );

        // POST /download & GET /show: require allowed extension origin + valid token + rate limit
        assert_eq!(
            evaluate_bridge_request(
                &mk("POST", "/download", None, Some(&valid_token), true),
                &cfg
            ),
            BridgeRequestAction::Reject {
                status: 403,
                body: "Forbidden"
            }
        );
        assert_eq!(
            evaluate_bridge_request(
                &mk(
                    "POST",
                    "/download",
                    Some(chrome_other),
                    Some(&valid_token),
                    true
                ),
                &cfg
            ),
            BridgeRequestAction::Reject {
                status: 403,
                body: "Forbidden"
            }
        );
        assert_eq!(
            evaluate_bridge_request(&mk("POST", "/download", Some(chrome_ok), None, true), &cfg),
            BridgeRequestAction::Reject {
                status: 401,
                body: "Unauthorized"
            }
        );
        assert_eq!(
            evaluate_bridge_request(
                &mk("GET", "/show", Some(chrome_ok), Some(&wrong_token), true),
                &cfg
            ),
            BridgeRequestAction::Reject {
                status: 401,
                body: "Unauthorized"
            }
        );
        assert_eq!(
            evaluate_bridge_request(
                &mk(
                    "POST",
                    "/download",
                    Some(chrome_ok),
                    Some(&valid_token),
                    false
                ),
                &cfg
            ),
            BridgeRequestAction::Reject {
                status: 429,
                body: "Too Many Requests"
            }
        );
        assert_eq!(
            evaluate_bridge_request(
                &mk("GET", "/show", Some(chrome_ok), Some(&valid_token), true),
                &cfg
            ),
            BridgeRequestAction::Show {
                cors_origin: chrome_ok.to_string()
            }
        );
        assert_eq!(
            evaluate_bridge_request(
                &mk(
                    "POST",
                    "/download",
                    Some(chrome_ok),
                    Some(&valid_token),
                    true
                ),
                &cfg
            ),
            BridgeRequestAction::Download {
                payload: Value::Null,
                cors_origin: chrome_ok.to_string()
            }
        );

        // Extension ID validation
        assert!(validate_extension_ids(vec![
            "abcdefghijklmnopabcdefghijklmnop".to_string(),
            "12345678-1234-5678-9abc-def012345678".to_string(),
        ])
        .is_ok());
        assert!(validate_extension_ids(vec!["not-valid!".to_string()]).is_err());

        // Download payload validation
        assert!(validate_bridge_download_payload(r#"{"url":"https://example.com/a.zip"}"#).is_ok());
        assert!(validate_bridge_download_payload(r#"{"url":"file:///etc/passwd"}"#).is_err());
        assert!(validate_bridge_download_payload(r#"{"filename":"no-url.zip"}"#).is_err());
        assert!(validate_bridge_download_payload(r#"["not","an","object"]"#).is_err());
        assert!(validate_bridge_download_payload("not json").is_err());

        // Batch & grab-media route matching
        assert_eq!(
            evaluate_bridge_request(
                &mk(
                    "POST",
                    "/downloads/batch",
                    Some(chrome_ok),
                    Some(&valid_token),
                    true
                ),
                &cfg
            ),
            BridgeRequestAction::DownloadBatch {
                payload: Value::Null,
                cors_origin: chrome_ok.to_string()
            }
        );
        assert_eq!(
            evaluate_bridge_request(
                &mk(
                    "POST",
                    "/grab-media",
                    Some(chrome_ok),
                    Some(&valid_token),
                    true
                ),
                &cfg
            ),
            BridgeRequestAction::GrabMedia {
                payload: Value::Null,
                cors_origin: chrome_ok.to_string()
            }
        );

        // Batch payload validation
        assert!(validate_batch_download_payload(&serde_json::json!({
            "urls": ["https://example.com/1.zip"],
            "referrer": "https://example.com/"
        }))
        .is_ok());
        assert!(validate_batch_download_payload(&serde_json::json!({
            "urls": [{ "url": "http://example.com/2.zip", "filename": "two.zip" }]
        }))
        .is_ok());
        assert!(validate_batch_download_payload(&serde_json::json!({ "urls": [] })).is_err());
        let too_many: Vec<String> = (0..101)
            .map(|i| format!("https://example.com/{}.zip", i))
            .collect();
        assert!(validate_batch_download_payload(&serde_json::json!({ "urls": too_many })).is_err());
        assert!(validate_batch_download_payload(&serde_json::json!({
            "urls": ["javascript:alert(1)"]
        }))
        .is_err());

        // Grab media payload validation
        assert!(validate_grab_media_payload(&serde_json::json!({
            "url": "https://example.com/video.mp4"
        }))
        .is_ok());
        assert!(validate_grab_media_payload(&serde_json::json!({
            "pageUrl": "https://example.com/watch?v=1"
        }))
        .is_ok());
        assert!(validate_grab_media_payload(&serde_json::json!({
            "referrer": "https://example.com/"
        }))
        .is_err());
        assert!(validate_grab_media_payload(&serde_json::json!({
            "url": "file:///etc/passwd"
        }))
        .is_err());
    }
}
