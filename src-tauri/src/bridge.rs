use serde_json::Value;
use std::fs;
use tauri::Manager;

const MAX_BATCH_DOWNLOAD_URLS: usize = 100;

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
    }
}
