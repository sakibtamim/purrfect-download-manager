use serde_json::Value;
use std::fs;
use tauri::Manager;

const MAX_BATCH_DOWNLOAD_URLS: usize = 100;
const MAX_URL_BYTES: usize = 8 * 1024;
const MAX_REFERRER_BYTES: usize = 8 * 1024;
const MAX_FILENAME_BYTES: usize = 255;
const MAX_COOKIES_BYTES: usize = 32 * 1024;
const MAX_USER_AGENT_BYTES: usize = 1024;
const MAX_CHECKSUM_SOURCE_BYTES: usize = 64;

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
}
