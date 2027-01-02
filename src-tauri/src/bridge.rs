use serde_json::Value;
use std::fs;
use tauri::Manager;

const MAX_BATCH_DOWNLOAD_URLS: usize = 100;
const MAX_URL_BYTES: usize = 8 * 1024;
const MAX_REFERRER_BYTES: usize = 8 * 1024;
const MAX_FILENAME_BYTES: usize = 255;
const MAX_CANONICAL_FILENAME_CHARS: usize = 200;
const MAX_COOKIES_BYTES: usize = 32 * 1024;
const MAX_USER_AGENT_BYTES: usize = 1024;
const MAX_CHECKSUM_SOURCE_BYTES: usize = 64;
const MAX_RISK_REASONS: usize = 10;
const ALLOWED_RISK_REASONS: &[&str] = &[
    "executable",
    "script",
    "shortcut",
    "disk-image",
    "macro-document",
    "double-extension",
    "punycode-domain",
    "archive",
    "installer",
    "desktop-entry",
];

/// Returns true for Unicode Cc (C0/C1 control) and Cf (format/BiDi/zero-width/BOM) characters.
pub(crate) fn is_unicode_format_or_control(ch: char) -> bool {
    if ch.is_control() {
        return true;
    }
    let cp = ch as u32;
    matches!(
        cp,
        0x00AD
            | 0x0600..=0x0605
            | 0x061C
            | 0x06DD
            | 0x070F
            | 0x0890..=0x0891
            | 0x08E2
            | 0x180E
            | 0x200B..=0x200F
            | 0x202A..=0x202E
            | 0x2060..=0x2064
            | 0x2066..=0x206F
            | 0xFEFF
            | 0xFFF9..=0xFFFB
            | 0x110BD
            | 0x110CD
            | 0x13430..=0x1343F
            | 0x1BCA0..=0x1BCA3
            | 0x1D173..=0x1D17A
            | 0xE0001
            | 0xE0020..=0xE007F
    )
}

fn is_windows_reserved_stem(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches([' ', '.'])
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

const MAX_CANONICAL_FILENAME_BYTES: usize = 255;

fn truncate_to_char_and_byte_budget(s: &str, max_chars: usize, max_bytes: usize) -> String {
    let mut out = String::new();
    let mut byte_count = 0usize;
    for (char_count, ch) in s.chars().enumerate() {
        let next_bytes = ch.len_utf8();
        if char_count + 1 > max_chars || byte_count + next_bytes > max_bytes {
            break;
        }
        out.push(ch);
        byte_count += next_bytes;
    }
    out
}

fn cap_filename_chars(name: &str, max_chars: usize) -> String {
    let max_bytes = MAX_CANONICAL_FILENAME_BYTES;
    if name.chars().count() <= max_chars && name.len() <= max_bytes {
        return name.to_string();
    }
    if let Some(dot_idx) = name.rfind('.') {
        if dot_idx > 0 {
            let ext = &name[dot_idx..];
            let ext_chars = ext.chars().count();
            let ext_bytes = ext.len();
            if ext_chars > 1 && ext_chars <= 20 && ext_chars < max_chars && ext_bytes < max_bytes {
                let allowed_stem_chars = max_chars - ext_chars;
                let allowed_stem_bytes = max_bytes - ext_bytes;
                let stem = truncate_to_char_and_byte_budget(
                    &name[..dot_idx],
                    allowed_stem_chars,
                    allowed_stem_bytes,
                );
                let trimmed_stem = stem.trim_end_matches(['.', ' ']);
                if !trimmed_stem.is_empty() {
                    return format!("{}{}", trimmed_stem, ext);
                }
            }
        }
    }
    truncate_to_char_and_byte_budget(name, max_chars, max_bytes)
        .trim_end_matches(['.', ' '])
        .to_string()
}

/// Canonical filename sanitizer shared across Rust backend and mirrored in TypeScript (`src/lib/utils.ts`).
pub(crate) fn sanitize_canonical_filename(raw: &str) -> Result<String, String> {
    let mut cleaned = String::with_capacity(raw.len());
    for ch in raw.chars() {
        let is_disallowed_sep = matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|');
        if is_unicode_format_or_control(ch) || is_disallowed_sep {
            continue;
        }
        cleaned.push(ch);
    }
    let mut trimmed = cleaned.as_str();
    loop {
        let next = trimmed
            .trim()
            .trim_start_matches(['-', '.'])
            .trim_end_matches(['.', ' ']);
        if next == trimmed {
            break;
        }
        trimmed = next;
    }
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err("Invalid output filename".to_string());
    }
    let mut safe = if is_windows_reserved_stem(trimmed) {
        format!("_{}", trimmed)
    } else {
        trimmed.to_string()
    };
    safe = cap_filename_chars(&safe, MAX_CANONICAL_FILENAME_CHARS);
    safe = safe.trim_end_matches(['.', ' ']).to_string();
    if safe.is_empty() || safe == "." || safe == ".." {
        return Err("Invalid output filename".to_string());
    }
    Ok(safe)
}

fn expected_checksum_hex_len(algo: &str) -> Option<usize> {
    match algo {
        "md5" => Some(32),
        "sha1" => Some(40),
        "sha224" => Some(56),
        "sha256" => Some(64),
        "sha384" => Some(96),
        "sha512" => Some(128),
        _ => None,
    }
}

fn validate_optional_checksum(val: &Value) -> Option<Value> {
    let obj = val.as_object()?;
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "algorithm" | "digest" | "source" | "timestamp"
        ) {
            return None;
        }
    }
    let raw_algo = obj.get("algorithm")?.as_str()?.trim();
    if raw_algo.len() > 16 {
        return None;
    }
    let algo = match raw_algo.to_ascii_lowercase().as_str() {
        "md5" => "md5",
        "sha1" | "sha-1" => "sha1",
        "sha224" | "sha-224" => "sha224",
        "sha256" | "sha-256" => "sha256",
        "sha384" | "sha-384" => "sha384",
        "sha512" | "sha-512" => "sha512",
        _ => return None,
    };
    let expected_len = expected_checksum_hex_len(algo)?;

    let raw_digest = obj.get("digest")?.as_str()?.trim();
    if raw_digest.len() != expected_len || !raw_digest.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }

    let mut clean = serde_json::Map::new();
    clean.insert("algorithm".to_string(), Value::String(algo.to_string()));
    clean.insert(
        "digest".to_string(),
        Value::String(raw_digest.to_ascii_lowercase()),
    );

    if let Some(src_val) = obj.get("source") {
        if !src_val.is_null() {
            let raw_src = src_val.as_str()?;
            if raw_src.chars().any(|c| c.is_control()) {
                return None;
            }
            let src = raw_src.trim();
            if src.len() > MAX_CHECKSUM_SOURCE_BYTES {
                return None;
            }
            if !src.is_empty() {
                clean.insert("source".to_string(), Value::String(src.to_string()));
            }
        }
    }

    if let Some(ts_val) = obj.get("timestamp") {
        if !ts_val.is_null() {
            let n = ts_val.as_u64()?;
            clean.insert("timestamp".to_string(), Value::Number(n.into()));
        }
    }

    Some(Value::Object(clean))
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

pub(crate) fn generate_ephemeral_token() -> Result<String, String> {
    generate_hex_token::<16>("token")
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
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut open_opts = fs::OpenOptions::new();
        open_opts
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        let file = match open_opts.open(path) {
            Ok(f) => f,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return,
            Err(err) if err.raw_os_error() == Some(libc::ELOOP) => {
                log::warn!(
                    "Refusing to enforce 0600 permissions on symlink '{}'",
                    path.display()
                );
                return;
            }
            Err(err) => {
                log::warn!(
                    "Failed to open '{}' to enforce 0600 permissions: {}",
                    path.display(),
                    err
                );
                return;
            }
        };
        let Ok(fd_meta) = file.metadata() else {
            return;
        };
        if !fd_meta.is_file() {
            log::warn!(
                "Refusing to enforce 0600 permissions on non-regular file '{}'",
                path.display()
            );
            return;
        }
        if let Err(err) = file.set_permissions(fs::Permissions::from_mode(0o600)) {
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

pub(crate) const LEGACY_BRIDGE_CONFIG_FILE: &str = "bridge-config.json";

/// Removes the deprecated plaintext `bridge-config.json` file if it exists as a regular file.
/// Symlinks, directories, and missing files are left untouched so the config directory stays intact.
pub(crate) fn remove_legacy_bridge_config_in_dir(config_dir: &std::path::Path) -> bool {
    let legacy_path = config_dir.join(LEGACY_BRIDGE_CONFIG_FILE);
    match fs::symlink_metadata(&legacy_path) {
        Ok(meta) if meta.file_type().is_file() => match fs::remove_file(&legacy_path) {
            Ok(()) => {
                log::info!(
                    "Removed stale legacy bridge config at {}",
                    legacy_path.display()
                );
                true
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
            Err(err) => {
                log::warn!(
                    "Failed to remove stale legacy bridge config at {}: {}",
                    legacy_path.display(),
                    err
                );
                false
            }
        },
        Ok(_) | Err(_) => false,
    }
}

pub(crate) fn remove_legacy_bridge_config(app: &tauri::AppHandle) {
    if let Ok(config_dir) = resolve_rust_config_dir(app) {
        let _ = remove_legacy_bridge_config_in_dir(&config_dir);
    }
}

pub(crate) fn resolve_rust_config_dir(
    app: &tauri::AppHandle,
) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_config_dir()
        .or_else(|_| app.path().app_local_data_dir())
        .map_err(|e| format!("Failed to resolve app config directory: {}", e))
}

fn validate_http_url(raw: &str, field_name: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err(format!("Invalid '{}' field", field_name));
    }
    if trimmed.len() > MAX_URL_BYTES {
        return Err(format!(
            "Field '{}' exceeds maximum allowed size of {} bytes",
            field_name, MAX_URL_BYTES
        ));
    }
    let parsed = tauri_plugin_http::reqwest::Url::parse(trimmed)
        .map_err(|e| format!("Invalid '{}': {}", field_name, e))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("'{}' must use http or https scheme", field_name));
    }
    Ok(trimmed.to_string())
}

fn project_optional_metadata_fields(
    obj: &serde_json::Map<String, Value>,
    out: &mut serde_json::Map<String, Value>,
) -> Result<(), String> {
    for (field, max_bytes) in [
        ("filename", MAX_FILENAME_BYTES),
        ("referrer", MAX_REFERRER_BYTES),
        ("cookies", MAX_COOKIES_BYTES),
        ("userAgent", MAX_USER_AGENT_BYTES),
    ] {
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
            if s.len() > max_bytes {
                return Err(format!(
                    "Optional field '{}' exceeds maximum allowed size of {} bytes",
                    field, max_bytes
                ));
            }
            out.insert(field.to_string(), Value::String(s.to_string()));
        }
    }
    if let Some(val) = obj.get("pageUrl") {
        if !val.is_null() {
            let Some(s) = val.as_str() else {
                return Err("Optional field 'pageUrl' must be a string".to_string());
            };
            if !s.trim().is_empty() {
                let valid = validate_http_url(s, "pageUrl")?;
                out.insert("pageUrl".to_string(), Value::String(valid));
            }
        }
    }
    if let Some(val) = obj.get("checksum") {
        if !val.is_null() {
            if let Some(clean_checksum) = validate_optional_checksum(val) {
                out.insert("checksum".to_string(), clean_checksum);
            }
        }
    }
    if let Some(val) = obj.get("risky") {
        if let Some(flag) = val.as_bool() {
            out.insert("risky".to_string(), Value::Bool(flag));
        }
    }
    if let Some(val) = obj.get("riskReasons") {
        if let Some(arr) = val.as_array() {
            let mut clean_reasons: Vec<Value> = Vec::new();
            for entry in arr.iter().take(MAX_RISK_REASONS) {
                let Some(raw_reason) = entry.as_str() else {
                    continue;
                };
                let normalized = raw_reason.trim().to_ascii_lowercase();
                if ALLOWED_RISK_REASONS.contains(&normalized.as_str()) {
                    let v = Value::String(normalized);
                    if !clean_reasons.contains(&v) {
                        clean_reasons.push(v);
                    }
                }
            }
            if !clean_reasons.is_empty() {
                out.insert("riskReasons".to_string(), Value::Array(clean_reasons));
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
    let mut out = serde_json::Map::new();
    out.insert(
        "url".to_string(),
        Value::String(validate_http_url(raw_url, "url")?),
    );
    project_optional_metadata_fields(obj, &mut out)?;
    Ok(Value::Object(out))
}

pub(crate) fn validate_batch_download_payload(value: &Value) -> Result<Value, String> {
    let Some(obj) = value.as_object() else {
        return Err("Payload must be a JSON object".to_string());
    };
    let mut out = serde_json::Map::new();
    project_optional_metadata_fields(obj, &mut out)?;
    let Some(urls) = obj.get("urls").and_then(Value::as_array) else {
        return Err("Missing required array field 'urls'".to_string());
    };
    if urls.is_empty() || urls.len() > MAX_BATCH_DOWNLOAD_URLS {
        return Err(format!(
            "Batch 'urls' array must contain between 1 and {} items",
            MAX_BATCH_DOWNLOAD_URLS
        ));
    }
    let mut out_urls = Vec::with_capacity(urls.len());
    for (idx, item) in urls.iter().enumerate() {
        if let Some(raw_url) = item.as_str() {
            let valid = validate_http_url(raw_url, &format!("urls[{}]", idx))?;
            out_urls.push(Value::String(valid));
        } else if let Some(item_obj) = item.as_object() {
            let Some(raw_url) = item_obj.get("url").and_then(Value::as_str) else {
                return Err(format!("Missing required string field 'urls[{}].url'", idx));
            };
            let mut item_out = serde_json::Map::new();
            item_out.insert(
                "url".to_string(),
                Value::String(validate_http_url(raw_url, &format!("urls[{}].url", idx))?),
            );
            project_optional_metadata_fields(item_obj, &mut item_out)?;
            out_urls.push(Value::Object(item_out));
        } else {
            return Err(format!(
                "Batch entry 'urls[{}]' must be a string or object",
                idx
            ));
        }
    }
    out.insert("urls".to_string(), Value::Array(out_urls));
    Ok(Value::Object(out))
}

pub(crate) fn validate_grab_media_payload(value: &Value) -> Result<Value, String> {
    let Some(obj) = value.as_object() else {
        return Err("Payload must be a JSON object".to_string());
    };
    let mut out = serde_json::Map::new();
    project_optional_metadata_fields(obj, &mut out)?;

    let mut has_valid_url = out.contains_key("pageUrl");
    if let Some(val) = obj.get("url") {
        if !val.is_null() {
            let Some(s) = val.as_str() else {
                return Err("Field 'url' must be a string".to_string());
            };
            if !s.trim().is_empty() {
                let valid = validate_http_url(s, "url")?;
                out.insert("url".to_string(), Value::String(valid));
                has_valid_url = true;
            }
        }
    }

    if !has_valid_url {
        return Err(
            "Grab media payload requires a valid http/https 'url' or 'pageUrl'".to_string(),
        );
    }
    Ok(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn test_payload_validation() {
        // Download payload validation
        assert!(validate_download_payload_value(&serde_json::json!({
            "url": "https://example.com/a.zip"
        }))
        .is_ok());
        assert!(validate_download_payload_value(&serde_json::json!({
            "url": "file:///etc/passwd"
        }))
        .is_err());
        assert!(validate_download_payload_value(&serde_json::json!({
            "filename": "no-url.zip"
        }))
        .is_err());
        assert!(
            validate_download_payload_value(&serde_json::json!(["not", "an", "object"])).is_err()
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

        // Unknown keys are stripped (projection allowlist)
        let projected_dl = validate_download_payload_value(&serde_json::json!({
            "type": "download",
            "url": "  https://example.com/a.zip  ",
            "filename": "a.zip",
            "extraEvil": { "nested": true },
            "pageUrl": null
        }))
        .unwrap();
        let dl_obj = projected_dl.as_object().unwrap();
        assert_eq!(dl_obj.get("url").unwrap(), "https://example.com/a.zip");
        assert_eq!(dl_obj.get("filename").unwrap(), "a.zip");
        assert!(!dl_obj.contains_key("extraEvil"));
        assert!(!dl_obj.contains_key("type"));
        assert!(!dl_obj.contains_key("pageUrl"));

        let projected_batch = validate_batch_download_payload(&serde_json::json!({
            "urls": [{ "url": "https://example.com/1.zip", "filename": "1.zip", "injected": "x" }],
            "unknownTop": 42
        }))
        .unwrap();
        let batch_obj = projected_batch.as_object().unwrap();
        assert!(!batch_obj.contains_key("unknownTop"));
        assert!(!batch_obj["urls"][0]
            .as_object()
            .unwrap()
            .contains_key("injected"));

        let projected_grab = validate_grab_media_payload(&serde_json::json!({
            "url": "https://example.com/v.mp4",
            "pageUrl": "https://example.com/watch",
            "extra": "drop"
        }))
        .unwrap();
        assert!(!projected_grab.as_object().unwrap().contains_key("extra"));

        // Per-field byte caps
        assert!(validate_download_payload_value(&serde_json::json!({
            "url": format!("https://example.com/{}", "a".repeat(MAX_URL_BYTES))
        }))
        .is_err());
        assert!(validate_download_payload_value(&serde_json::json!({
            "url": "https://example.com/a.zip",
            "filename": "f".repeat(MAX_FILENAME_BYTES + 1)
        }))
        .is_err());
        assert!(validate_download_payload_value(&serde_json::json!({
            "url": "https://example.com/a.zip",
            "cookies": "c".repeat(MAX_COOKIES_BYTES + 1)
        }))
        .is_err());
        assert!(validate_download_payload_value(&serde_json::json!({
            "url": "https://example.com/a.zip",
            "userAgent": "u".repeat(MAX_USER_AGENT_BYTES + 1)
        }))
        .is_err());
        assert!(validate_download_payload_value(&serde_json::json!({
            "url": "https://example.com/a.zip",
            "referrer": "r".repeat(MAX_REFERRER_BYTES + 1)
        }))
        .is_err());
        assert!(validate_download_payload_value(&serde_json::json!({
            "url": "https://example.com/a.zip",
            "pageUrl": format!("https://example.com/{}", "p".repeat(MAX_URL_BYTES))
        }))
        .is_err());
    }

    #[test]
    fn test_checksum_projection_and_validation() {
        let valid_cases = [
            ("md5", "a".repeat(32)),
            ("sha1", "b".repeat(40)),
            ("sha224", "c".repeat(56)),
            ("SHA-256", "D".repeat(64)),
            ("sha384", "e".repeat(96)),
            ("sha512", "f".repeat(128)),
        ];
        for (algo, digest) in valid_cases {
            let projected = validate_download_payload_value(&serde_json::json!({
                "url": "https://example.com/file.bin",
                "checksum": {
                    "algorithm": algo,
                    "digest": digest,
                    "source": "labeled",
                    "timestamp": 1700000000000_u64
                }
            }))
            .unwrap();
            let cs = projected
                .as_object()
                .unwrap()
                .get("checksum")
                .expect("valid checksum must be preserved")
                .as_object()
                .unwrap();
            assert_eq!(
                cs.get("algorithm").unwrap().as_str().unwrap(),
                algo.to_ascii_lowercase().replace('-', "")
            );
            assert_eq!(
                cs.get("digest").unwrap().as_str().unwrap(),
                digest.to_ascii_lowercase()
            );
            assert_eq!(cs.get("source").unwrap().as_str().unwrap(), "labeled");
            assert_eq!(
                cs.get("timestamp").unwrap().as_u64().unwrap(),
                1700000000000
            );
        }

        // Empty trimmed source simply omits optional source while keeping valid checksum
        let empty_src = validate_download_payload_value(&serde_json::json!({
            "url": "https://example.com/file.bin",
            "checksum": {
                "algorithm": "sha256",
                "digest": "a".repeat(64),
                "source": "   "
            }
        }))
        .unwrap();
        let cs = empty_src
            .as_object()
            .unwrap()
            .get("checksum")
            .expect("empty source must not drop valid checksum")
            .as_object()
            .unwrap();
        assert!(!cs.contains_key("source"));

        // Invalid checksums are cleanly dropped without failing the download payload
        let invalid_cases = [
            serde_json::json!({ "algorithm": "crc32", "digest": "deadbeef" }),
            serde_json::json!({ "algorithm": "s-h-a-2-5-6", "digest": "a".repeat(64) }),
            serde_json::json!({ "algorithm": "sha256", "digest": "a".repeat(63) }),
            serde_json::json!({ "algorithm": "sha256", "digest": format!("{}g", "a".repeat(63)) }),
            serde_json::json!({ "algorithm": "md5", "digest": "a".repeat(32), "extra": true }),
            serde_json::json!({ "algorithm": "md5", "digest": "a".repeat(32), "source": "x".repeat(MAX_CHECKSUM_SOURCE_BYTES + 1) }),
            serde_json::json!({ "algorithm": "md5", "digest": "a".repeat(32), "timestamp": -1 }),
            serde_json::json!({ "algorithm": "md5", "digest": "a".repeat(32), "timestamp": 1.5 }),
            serde_json::json!("not-an-object"),
        ];
        for bad in invalid_cases {
            let projected = validate_download_payload_value(&serde_json::json!({
                "url": "https://example.com/file.bin",
                "checksum": bad
            }))
            .expect("invalid checksum must not fail download payload");
            assert!(
                !projected.as_object().unwrap().contains_key("checksum"),
                "expected invalid checksum to be dropped"
            );
        }
    }

    #[test]
    fn test_sanitize_canonical_filename_adversarial_vectors() {
        assert_eq!(
            sanitize_canonical_filename("report\u{202E}fdp.exe").unwrap(),
            "reportfdp.exe"
        );
        assert_eq!(
            sanitize_canonical_filename("in\u{200B}vis\u{FEFF}ible.pdf").unwrap(),
            "invisible.pdf"
        );
        assert_eq!(
            sanitize_canonical_filename("CON .txt").unwrap(),
            "_CON .txt"
        );
        assert_eq!(sanitize_canonical_filename("nul").unwrap(), "_nul");
        assert_eq!(
            sanitize_canonical_filename("COM1.exe").unwrap(),
            "_COM1.exe"
        );
        assert_eq!(sanitize_canonical_filename("..foo").unwrap(), "foo");
        assert_eq!(sanitize_canonical_filename("-rf.sh").unwrap(), "rf.sh");
        assert_eq!(
            sanitize_canonical_filename("a:b*c?.exe").unwrap(),
            "abc.exe"
        );
        assert_eq!(
            sanitize_canonical_filename("trailing. . . ").unwrap(),
            "trailing"
        );
        assert!(sanitize_canonical_filename("...").is_err());
        assert!(sanitize_canonical_filename("\u{202E}\u{200B}").is_err());

        let long_name = format!("{}.tar", "a".repeat(250));
        let capped = sanitize_canonical_filename(&long_name).unwrap();
        assert_eq!(capped.chars().count(), 200);
        assert!(capped.ends_with(".tar"));

        let cjk_long = format!("{}.mp4", "漢".repeat(120));
        let cjk_capped = sanitize_canonical_filename(&cjk_long).unwrap();
        assert!(cjk_capped.chars().count() <= 200);
        assert!(cjk_capped.len() <= 255);
        assert!(cjk_capped.ends_with(".mp4"));

        let emoji_long = format!("{}.bin", "😀".repeat(80));
        let emoji_capped = sanitize_canonical_filename(&emoji_long).unwrap();
        assert!(emoji_capped.chars().count() <= 200);
        assert!(emoji_capped.len() <= 255);
        assert!(emoji_capped.ends_with(".bin"));
    }

    #[test]
    fn test_risk_metadata_projection_allowlist() {
        let projected = validate_batch_download_payload(&serde_json::json!({
            "urls": [{
                "url": "https://example.com/setup.pdf.exe",
                "risky": true,
                "riskReasons": ["double-extension", "EXECUTABLE", "unknown-evil", "executable"]
            }]
        }))
        .unwrap();
        let item = projected["urls"][0].as_object().unwrap();
        assert_eq!(item.get("risky"), Some(&serde_json::json!(true)));
        assert_eq!(
            item.get("riskReasons"),
            Some(&serde_json::json!(["double-extension", "executable"]))
        );
    }

    struct TestTempDir(std::path::PathBuf);

    impl TestTempDir {
        fn new(prefix: &str) -> Self {
            let unique = format!(
                "{}_{}_{}",
                prefix,
                std::process::id(),
                generate_hex_token::<8>("test-dir").unwrap()
            );
            let path = std::env::temp_dir().join(unique);
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestTempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn test_remove_legacy_bridge_config_removes_only_regular_file() {
        let temp = TestTempDir::new("pdm_legacy_bridge_cfg");
        let dir = &temp.0;
        let legacy = dir.join(LEGACY_BRIDGE_CONFIG_FILE);
        let keep_file = dir.join("nmh-config.json");

        // Missing file is a no-op.
        assert!(!remove_legacy_bridge_config_in_dir(dir));

        // Regular file is removed while sibling files and directory remain intact.
        fs::write(&legacy, br#"{"token":"stale"}"#).unwrap();
        fs::write(&keep_file, br#"{"ok":true}"#).unwrap();
        assert!(remove_legacy_bridge_config_in_dir(dir));
        assert!(!legacy.exists());
        assert!(keep_file.exists());
        assert!(dir.is_dir());

        // Directory named bridge-config.json is left untouched.
        fs::create_dir(&legacy).unwrap();
        assert!(!remove_legacy_bridge_config_in_dir(dir));
        assert!(legacy.is_dir());
        fs::remove_dir(&legacy).unwrap();

        // Symlink named bridge-config.json is left untouched (and target preserved).
        #[cfg(unix)]
        {
            let target = dir.join("outside-target.json");
            fs::write(&target, br#"{"keep":true}"#).unwrap();
            std::os::unix::fs::symlink(&target, &legacy).unwrap();
            assert!(!remove_legacy_bridge_config_in_dir(dir));
            assert!(fs::symlink_metadata(&legacy)
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(target.exists());
        }
    }
}
