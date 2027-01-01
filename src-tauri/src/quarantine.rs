use std::fs;
use std::path::{Component, Path};
#[cfg(target_os = "macos")]
use std::time::{SystemTime, UNIX_EPOCH};

use tauri_plugin_http::reqwest;

const SENSITIVE_QUERY_KEYS: &[&str] = &[
    "token",
    "access_token",
    "refresh_token",
    "id_token",
    "auth",
    "authorization",
    "sig",
    "signature",
    "key",
    "api_key",
    "apikey",
    "expires",
    "expire",
    "jwt",
    "code",
    "session",
    "session_id",
    "sid",
    "cookie",
    "secret",
    "password",
    "pass",
    "hdnts",
    "hdnea",
    "policy",
    "key-pair-id",
];

fn is_sensitive_query_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    if lower.starts_with("x-amz-") || lower.starts_with("x-goog-") {
        return true;
    }
    SENSITIVE_QUERY_KEYS.contains(&lower.as_str())
}

/// Redacts credentials, fragments, and sensitive query parameters from an HTTP(S) URL
/// before persisting it to OS quarantine metadata (`Zone.Identifier`, `user.xdg.origin.url`).
pub(crate) fn redact_url_for_quarantine(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut parsed = reqwest::Url::parse(trimmed).ok()?;
    match parsed.scheme() {
        "http" | "https" => {}
        _ => return None,
    }
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    parsed.set_fragment(None);

    let filtered_pairs: Vec<(String, String)> = parsed
        .query_pairs()
        .filter(|(k, _)| !is_sensitive_query_key(k))
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();

    if filtered_pairs.is_empty() {
        parsed.set_query(None);
    } else {
        let mut pairs = parsed.query_pairs_mut();
        pairs.clear();
        for (k, v) in filtered_pairs {
            pairs.append_pair(&k, &v);
        }
        drop(pairs);
    }

    Some(parsed.into())
}

/// Formats the Windows NTFS `:Zone.Identifier` alternate data stream payload.
#[allow(dead_code)]
pub(crate) fn format_zone_identifier(source_url: &str, referrer_url: Option<&str>) -> String {
    let mut out = String::from("[ZoneTransfer]\r\nZoneId=3\r\n");
    if let Some(host_url) = redact_url_for_quarantine(source_url) {
        out.push_str("HostUrl=");
        out.push_str(&host_url);
        out.push_str("\r\n");
    }
    if let Some(ref_url) = referrer_url.and_then(redact_url_for_quarantine) {
        out.push_str("ReferrerUrl=");
        out.push_str(&ref_url);
        out.push_str("\r\n");
    }
    out
}

/// Formats the macOS `com.apple.quarantine` extended attribute value.
#[allow(dead_code)]
pub(crate) fn format_macos_quarantine(unix_secs: u64) -> String {
    format!("0081;{:08x};PurrfectDownloadManager;", unix_secs)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn open_regular_nofollow(path: &Path) -> Result<fs::File, String> {
    use std::os::unix::fs::OpenOptionsExt;

    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|e| format!("Failed to open download for quarantine tagging: {}", e))?;
    let meta = file.metadata().map_err(|e| {
        format!(
            "Failed to stat opened download for quarantine tagging: {}",
            e
        )
    })?;
    if !meta.is_file() {
        return Err("Refusing to tag non-regular file or symlink".to_string());
    }
    Ok(file)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn fset_xattr_bytes(file: &fs::File, path: &Path, name: &str, value: &[u8]) -> Result<(), String> {
    use std::ffi::CString;
    use std::os::unix::io::AsRawFd;

    let c_name =
        CString::new(name).map_err(|_| "xattr name contains interior NUL byte".to_string())?;

    let rc = unsafe {
        #[cfg(target_os = "linux")]
        {
            libc::fsetxattr(
                file.as_raw_fd(),
                c_name.as_ptr(),
                value.as_ptr() as *const libc::c_void,
                value.len(),
                0,
            )
        }
        #[cfg(target_os = "macos")]
        {
            libc::fsetxattr(
                file.as_raw_fd(),
                c_name.as_ptr(),
                value.as_ptr() as *const libc::c_void,
                value.len(),
                0,
                0,
            )
        }
    };

    if rc == 0 {
        return Ok(());
    }

    let err = std::io::Error::last_os_error();
    let errno = err.raw_os_error().unwrap_or(0);
    #[cfg(target_os = "linux")]
    let is_unsupported = matches!(errno, libc::EOPNOTSUPP | libc::ENOSYS | libc::EROFS);
    #[cfg(target_os = "macos")]
    let is_unsupported = matches!(
        errno,
        libc::ENOTSUP | libc::EOPNOTSUPP | libc::ENOSYS | libc::EROFS
    );

    if is_unsupported {
        log::warn!(
            "Skipping xattr '{}' on '{}': filesystem does not support extended attributes ({})",
            name,
            path.display(),
            err
        );
        return Ok(());
    }

    Err(format!(
        "Failed to set xattr '{}' on '{}': {}",
        name,
        path.display(),
        err
    ))
}

#[cfg(target_os = "linux")]
pub(crate) fn read_xdg_xattr_urls(path: &Path) -> (Option<String>, Option<String>) {
    use std::ffi::CString;
    use std::os::unix::io::AsRawFd;

    let Ok(file) = open_regular_nofollow(path) else {
        return (None, None);
    };
    let read_one = |name: &str| -> Option<String> {
        let c_name = CString::new(name).ok()?;
        let mut buf = [0u8; 4096];
        let n = unsafe {
            libc::fgetxattr(
                file.as_raw_fd(),
                c_name.as_ptr(),
                buf.as_mut_ptr() as *mut libc::c_void,
                buf.len(),
            )
        };
        if n <= 0 {
            return None;
        }
        let raw = String::from_utf8(buf[..n as usize].to_vec()).ok()?;
        redact_url_for_quarantine(&raw)
    };
    (
        read_one("user.xdg.origin.url"),
        read_one("user.xdg.referrer.url"),
    )
}

#[cfg(not(target_os = "linux"))]
#[allow(dead_code)]
pub(crate) fn read_xdg_xattr_urls(_path: &Path) -> (Option<String>, Option<String>) {
    (None, None)
}

#[cfg(target_os = "linux")]
pub(crate) fn apply_download_quarantine(
    path: &Path,
    source_url: &str,
    referrer_url: Option<&str>,
) -> Result<(), String> {
    let file = open_regular_nofollow(path)?;

    if let Some(origin) = redact_url_for_quarantine(source_url) {
        fset_xattr_bytes(&file, path, "user.xdg.origin.url", origin.as_bytes())?;
    }
    if let Some(referrer) = referrer_url.and_then(redact_url_for_quarantine) {
        fset_xattr_bytes(&file, path, "user.xdg.referrer.url", referrer.as_bytes())?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub(crate) fn apply_download_quarantine(
    path: &Path,
    _source_url: &str,
    _referrer_url: Option<&str>,
) -> Result<(), String> {
    let file = open_regular_nofollow(path)?;

    let unix_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let value = format_macos_quarantine(unix_secs);
    fset_xattr_bytes(&file, path, "com.apple.quarantine", value.as_bytes())
}

#[cfg(target_os = "windows")]
pub(crate) fn apply_download_quarantine(
    path: &Path,
    source_url: &str,
    referrer_url: Option<&str>,
) -> Result<(), String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|e| format!("Failed to stat download for quarantine tagging: {}", e))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("Refusing to tag non-regular file or symlink".to_string());
    }

    let mut ads_path = path.as_os_str().to_os_string();
    ads_path.push(":Zone.Identifier");
    let payload = format_zone_identifier(source_url, referrer_url);
    if let Err(err) = fs::write(&ads_path, payload.as_bytes()) {
        log::warn!(
            "Failed to write Zone.Identifier ADS for '{}': {}",
            path.display(),
            err
        );
    }
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
pub(crate) fn apply_download_quarantine(
    _path: &Path,
    _source_url: &str,
    _referrer_url: Option<&str>,
) -> Result<(), String> {
    let _ = ();
    Ok(())
}

fn validate_quarantine_path(
    raw_path: &str,
    allowed_roots: &[std::path::PathBuf],
) -> Result<std::path::PathBuf, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || raw_path.chars().any(|c| c.is_control()) {
        return Err("Invalid file path".to_string());
    }
    let p = Path::new(trimmed);
    if !p.is_absolute() {
        return Err("Permission denied: File path must be absolute".to_string());
    }
    if p.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("Permission denied: File path must not contain '..'".to_string());
    }
    let meta = fs::symlink_metadata(p).map_err(|e| format!("File cannot be accessed: {}", e))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("Permission denied: Target path is not a regular file".to_string());
    }
    let canonical = fs::canonicalize(p).map_err(|e| format!("Failed to resolve path: {}", e))?;
    if !canonical.is_file() {
        return Err("Permission denied: Target path is not a regular file".to_string());
    }
    if !allowed_roots.iter().any(|root| canonical.starts_with(root)) {
        return Err(
            "Permission denied: Target file is outside allowed download directories".to_string(),
        );
    }
    Ok(canonical)
}

#[tauri::command]
pub fn mark_download_quarantine(
    app: tauri::AppHandle,
    path: String,
    source_url: String,
    referrer_url: Option<String>,
) -> Result<(), String> {
    let allowed_roots = crate::fs_ops::resolve_allowed_download_roots(&app);
    let canonical = validate_quarantine_path(&path, &allowed_roots)?;
    apply_download_quarantine(&canonical, &source_url, referrer_url.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_redact_url_for_quarantine_strips_secrets_and_userinfo() {
        let raw = "https://alice:s3cr3t@cdn.example.com/files/setup.exe?id=42&token=tok123&X-Amz-Signature=deadbeef&sig=abc&expires=9999&safe=yes#frag";
        let redacted = redact_url_for_quarantine(raw).expect("redacted url");
        assert!(!redacted.contains("alice"));
        assert!(!redacted.contains("s3cr3t"));
        assert!(!redacted.contains("tok123"));
        assert!(!redacted.contains("deadbeef"));
        assert!(!redacted.contains("sig="));
        assert!(!redacted.contains("expires="));
        assert!(!redacted.contains("#frag"));
        assert!(redacted.contains("id=42"));
        assert!(redacted.contains("safe=yes"));
        assert!(redacted.starts_with("https://cdn.example.com/files/setup.exe?"));

        let all_sensitive = "https://example.com/dl?token=secret&key=123&auth=bearer";
        assert_eq!(
            redact_url_for_quarantine(all_sensitive).as_deref(),
            Some("https://example.com/dl")
        );

        assert!(redact_url_for_quarantine("file:///etc/passwd").is_none());
        assert!(redact_url_for_quarantine("javascript:alert(1)").is_none());
        assert!(redact_url_for_quarantine("").is_none());
    }

    #[test]
    fn test_format_zone_identifier_and_macos_quarantine() {
        let zi = format_zone_identifier(
            "https://user:pw@example.com/file.zip?token=abc&v=1",
            Some("https://ref.example.com/page?code=xyz&tab=2"),
        );
        assert_eq!(
            zi,
            "[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://example.com/file.zip?v=1\r\nReferrerUrl=https://ref.example.com/page?tab=2\r\n"
        );

        let zi_no_url = format_zone_identifier("", None);
        assert_eq!(zi_no_url, "[ZoneTransfer]\r\nZoneId=3\r\n");

        assert_eq!(
            format_macos_quarantine(0x6592_0001),
            "0081;65920001;PurrfectDownloadManager;"
        );
        assert_eq!(
            format_macos_quarantine(1),
            "0081;00000001;PurrfectDownloadManager;"
        );
    }

    #[test]
    fn test_validate_quarantine_path_rejects_traversal_symlinks_and_outside_roots() {
        let base = std::env::temp_dir().join(format!(
            "pdm_quarantine_val_test_{}",
            crate::bridge::generate_ephemeral_token().unwrap()
        ));
        let allowed = base.join("downloads");
        let outside = base.join("outside");
        fs::create_dir_all(&allowed).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let good_file = allowed.join("sample.bin");
        let bad_file = outside.join("other.bin");
        fs::write(&good_file, b"ok").unwrap();
        fs::write(&bad_file, b"no").unwrap();

        let roots = vec![allowed.canonicalize().unwrap()];

        assert!(validate_quarantine_path(&good_file.to_string_lossy(), &roots).is_ok());
        assert!(validate_quarantine_path(&bad_file.to_string_lossy(), &roots).is_err());
        assert!(validate_quarantine_path("relative.bin", &roots).is_err());
        assert!(validate_quarantine_path(
            &format!("{}/../outside/other.bin", allowed.display()),
            &roots
        )
        .is_err());

        #[cfg(unix)]
        {
            let link = allowed.join("link.bin");
            std::os::unix::fs::symlink(&good_file, &link).unwrap();
            assert!(validate_quarantine_path(&link.to_string_lossy(), &roots).is_err());
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn test_linux_xdg_origin_url_round_trip() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let temp_file = std::env::temp_dir().join(format!(
            "pdm_quarantine_xattr_test_{}.bin",
            crate::bridge::generate_ephemeral_token().unwrap()
        ));
        fs::write(&temp_file, b"payload").unwrap();

        let res = apply_download_quarantine(
            &temp_file,
            "https://example.com/archive.tar.gz?token=secret&ver=2#top",
            Some("https://downloads.example.com/list?session=abc"),
        );
        assert!(res.is_ok(), "apply_download_quarantine failed: {:?}", res);

        let read_xattr = |name: &str| -> Result<Option<String>, std::io::Error> {
            let c_path = CString::new(temp_file.as_os_str().as_bytes()).unwrap();
            let c_name = CString::new(name).unwrap();
            let mut buf = [0u8; 512];
            let n = unsafe {
                libc::getxattr(
                    c_path.as_ptr(),
                    c_name.as_ptr(),
                    buf.as_mut_ptr() as *mut libc::c_void,
                    buf.len(),
                )
            };
            if n < 0 {
                let err = std::io::Error::last_os_error();
                if matches!(
                    err.raw_os_error(),
                    Some(libc::EOPNOTSUPP) | Some(libc::ENOSYS) | Some(libc::ENODATA)
                ) {
                    return Ok(None);
                }
                return Err(err);
            }
            Ok(Some(
                String::from_utf8_lossy(&buf[..n as usize]).into_owned(),
            ))
        };

        if let Ok(Some(origin)) = read_xattr("user.xdg.origin.url") {
            assert_eq!(origin, "https://example.com/archive.tar.gz?ver=2");
            let referrer = read_xattr("user.xdg.referrer.url").unwrap();
            assert_eq!(
                referrer.as_deref(),
                Some("https://downloads.example.com/list")
            );
            let (prop_origin, prop_ref) = read_xdg_xattr_urls(&temp_file);
            assert_eq!(
                prop_origin.as_deref(),
                Some("https://example.com/archive.tar.gz?ver=2")
            );
            assert_eq!(
                prop_ref.as_deref(),
                Some("https://downloads.example.com/list")
            );
        }

        let _ = fs::remove_file(&temp_file);
    }

    #[cfg(unix)]
    #[test]
    fn test_apply_download_quarantine_rejects_symlink_nofollow() {
        let base = std::env::temp_dir().join(format!(
            "pdm_quarantine_symlink_test_{}",
            crate::bridge::generate_ephemeral_token().unwrap()
        ));
        fs::create_dir_all(&base).unwrap();
        let target = base.join("target.bin");
        let link = base.join("link.bin");
        fs::write(&target, b"data").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();

        assert!(apply_download_quarantine(&link, "https://example.com/f.bin", None).is_err());

        let _ = fs::remove_dir_all(&base);
    }
}
