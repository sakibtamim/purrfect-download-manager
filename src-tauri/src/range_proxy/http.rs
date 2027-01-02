use tauri_plugin_http::reqwest;
use tauri_plugin_http::reqwest::header::{HeaderName, HeaderValue};
use tiny_http::{Header, Response, StatusCode};

pub const MAX_FORWARDED_HEADERS: usize = 32;
pub const MAX_HEADER_LINE_BYTES: usize = 8192;
pub(super) const MAX_TOTAL_RANGE_RETRIES: usize = 8;
pub(super) const RETRY_RESET_PROGRESS_BYTES: u64 = 64 * 1024;
pub(super) const MAX_CONSECUTIVE_EMPTY_CHUNKS: usize = 32;

pub(super) const ALLOWED_FORWARDED_HEADERS: &[&str] = &[
    "user-agent",
    "referer",
    "cookie",
    "origin",
    "accept",
    "accept-language",
];

pub(crate) fn is_allowed_proxy_url(raw_url: &str) -> Result<reqwest::Url, String> {
    let parsed =
        reqwest::Url::parse(raw_url.trim()).map_err(|e| format!("Invalid target URL: {}", e))?;

    if parsed.scheme() != "https" {
        return Err(format!(
            "Disallowed URL scheme '{}' for range proxy (only https is permitted)",
            parsed.scheme()
        ));
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Target URL must not contain userinfo credentials".to_string());
    }

    if parsed.port().is_some_and(|p| p != 443) {
        return Err(
            "Disallowed port for range proxy (only default HTTPS port 443 is permitted)"
                .to_string(),
        );
    }

    let host = parsed
        .host_str()
        .ok_or_else(|| "Target URL is missing a host".to_string())?
        .trim_end_matches('.')
        .to_ascii_lowercase();

    if host == "googlevideo.com" || host.ends_with(".googlevideo.com") {
        Ok(parsed)
    } else {
        Err(format!(
            "Host '{}' is not allowed by the range proxy (only googlevideo.com is permitted)",
            host
        ))
    }
}

pub(super) fn validate_and_sanitize_forwarded_headers(
    raw_headers: &[String],
) -> Result<Vec<(HeaderName, HeaderValue)>, String> {
    if raw_headers.len() > MAX_FORWARDED_HEADERS {
        return Err(format!(
            "Too many forwarded headers: {} exceeds maximum of {}",
            raw_headers.len(),
            MAX_FORWARDED_HEADERS
        ));
    }

    let mut parsed = Vec::with_capacity(raw_headers.len());
    for line in raw_headers {
        if line.len() > MAX_HEADER_LINE_BYTES {
            return Err(format!(
                "Forwarded header exceeds maximum length of {} bytes",
                MAX_HEADER_LINE_BYTES
            ));
        }
        if line.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(
                "Forwarded header contains disallowed ASCII control characters".to_string(),
            );
        }
        let Some((name_raw, value_raw)) = line.split_once(':') else {
            return Err("Invalid forwarded header format: expected 'Name: Value'".to_string());
        };
        let name = name_raw.trim();
        let value = value_raw.trim();
        if name.is_empty() {
            return Err("Forwarded header name must not be empty".to_string());
        }

        let name_lower = name.to_ascii_lowercase();
        if !ALLOWED_FORWARDED_HEADERS.contains(&name_lower.as_str()) {
            continue;
        }

        let header_name = HeaderName::from_bytes(name.as_bytes())
            .map_err(|e| format!("Invalid forwarded header name '{}': {}", name, e))?;
        let header_value = HeaderValue::from_str(value)
            .map_err(|e| format!("Invalid forwarded header value for '{}': {}", name, e))?;
        parsed.push((header_name, header_value));
    }
    Ok(parsed)
}

pub(super) fn parse_range_header(raw: &str) -> Result<(u64, Option<u64>), ()> {
    let trimmed = raw.trim();
    let Some(prefix) = trimmed.as_bytes().get(..6) else {
        return Err(());
    };
    if !prefix.eq_ignore_ascii_case(b"bytes=") {
        return Err(());
    }
    let spec = trimmed[6..].trim();
    if spec.is_empty() || spec.contains(',') {
        return Err(());
    }
    let (start_str, end_str) = spec.split_once('-').ok_or(())?;
    if start_str.is_empty() {
        return Err(());
    }
    let start = start_str.trim().parse::<u64>().map_err(|_| ())?;
    let end_opt = if end_str.trim().is_empty() {
        None
    } else {
        let end = end_str.trim().parse::<u64>().map_err(|_| ())?;
        if end < start {
            return Err(());
        }
        Some(end)
    };
    Ok((start, end_opt))
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum ContentRange {
    Bytes {
        start: u64,
        end: u64,
        total: Option<u64>,
    },
    Unsatisfied {
        total: Option<u64>,
    },
}

pub(super) fn parse_content_range(header_val: &str) -> Option<ContentRange> {
    let trimmed = header_val.trim();
    let prefix = trimmed.as_bytes().get(..6)?;
    if !prefix.eq_ignore_ascii_case(b"bytes ") {
        return None;
    }
    let rest = trimmed[6..].trim();
    let (range_part, total_part) = rest.split_once('/')?;
    let total_str = total_part.trim();
    let total = if total_str == "*" {
        None
    } else {
        Some(total_str.parse::<u64>().ok()?)
    };

    let range_str = range_part.trim();
    if range_str == "*" {
        return Some(ContentRange::Unsatisfied { total });
    }

    let (start_str, end_str) = range_str.split_once('-')?;
    let start = start_str.trim().parse::<u64>().ok()?;
    let end = end_str.trim().parse::<u64>().ok()?;
    if end < start {
        return None;
    }
    if let Some(t) = total {
        if end >= t {
            return None;
        }
    } else if end == u64::MAX {
        return None;
    }
    Some(ContentRange::Bytes { start, end, total })
}

pub(super) fn parse_content_range_total(header_val: &str) -> Option<u64> {
    match parse_content_range(header_val)? {
        ContentRange::Bytes { total, .. } | ContentRange::Unsatisfied { total } => total,
    }
}

pub(super) fn make_header(name: &[u8], value: &str) -> Option<Header> {
    Header::from_bytes(name, value.as_bytes()).ok()
}

pub(super) fn push_nosniff_header(headers: &mut Vec<Header>) {
    if let Some(h) = make_header(b"X-Content-Type-Options", "nosniff") {
        headers.push(h);
    }
}

pub(super) fn respond_status(request: tiny_http::Request, status: u16, body: &str) {
    let mut resp = Response::from_string(body).with_status_code(StatusCode(status));
    if let Some(h) = make_header(b"X-Content-Type-Options", "nosniff") {
        resp.add_header(h);
    }
    let _ = request.respond(resp);
}

pub(super) fn respond_416(request: tiny_http::Request, total: Option<u64>) {
    let mut resp = Response::from_string("Range Not Satisfiable").with_status_code(StatusCode(416));
    let range_val = match total {
        Some(t) => format!("bytes */{}", t),
        None => "bytes */*".to_string(),
    };
    if let Some(h) = make_header(b"Content-Range", &range_val) {
        resp.add_header(h);
    }
    if let Some(h) = make_header(b"Accept-Ranges", "bytes") {
        resp.add_header(h);
    }
    if let Some(h) = make_header(b"X-Content-Type-Options", "nosniff") {
        resp.add_header(h);
    }
    let _ = request.respond(resp);
}

pub(super) fn sanitize_upstream_content_type(raw: Option<&str>) -> String {
    let Some(val) = raw else {
        return "application/octet-stream".to_string();
    };
    let mime = val
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let is_valid_token = !mime.is_empty()
        && mime.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'/' | b'-' | b'+' | b'.' | b'_' | b'!' | b'#' | b'$' | b'&' | b'^'
                )
        });
    if is_valid_token
        && (mime.starts_with("video/")
            || mime.starts_with("audio/")
            || mime == "application/octet-stream")
    {
        mime
    } else {
        "application/octet-stream".to_string()
    }
}

pub(super) fn extract_content_type(resp: &reqwest::Response) -> Option<String> {
    let raw = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok());
    Some(sanitize_upstream_content_type(raw))
}
