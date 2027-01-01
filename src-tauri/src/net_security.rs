use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::sync::Arc;
use std::time::Duration;
use tauri_plugin_http::reqwest;

const DEFAULT_FETCH_MAX_BYTES: usize = 5 * 1024 * 1024;
const MAX_FETCH_MAX_BYTES: usize = 10 * 1024 * 1024;
const MAX_FETCH_REQUEST_BODY_BYTES: usize = 1024 * 1024;
const MAX_FETCH_HEADERS: usize = 32;
const MAX_FETCH_HEADER_BYTES: usize = 8192;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchPublicUrlResponse {
    pub status: u16,
    pub ok: bool,
    pub content_type: String,
    pub headers: std::collections::HashMap<String, String>,
    pub body: String,
    pub final_url: String,
}

pub(crate) fn is_public_ipv4(v4: Ipv4Addr) -> bool {
    let octets = v4.octets();
    let is_this_network = octets[0] == 0;
    let is_cgnat = octets[0] == 100 && (octets[1] & 0b1100_0000) == 64;
    let is_ietf_protocol = octets[0] == 192 && octets[1] == 0 && octets[2] == 0;
    let is_benchmarking = octets[0] == 198 && (octets[1] == 18 || octets[1] == 19);
    let is_reserved = octets[0] >= 240;

    !(v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_multicast()
        || v4.is_broadcast()
        || v4.is_unspecified()
        || v4.is_documentation()
        || is_this_network
        || is_cgnat
        || is_ietf_protocol
        || is_benchmarking
        || is_reserved)
}

pub(crate) fn is_public_ipv6(v6: Ipv6Addr) -> bool {
    if let Some(mapped_v4) = v6.to_ipv4_mapped() {
        return is_public_ipv4(mapped_v4);
    }
    let segs = v6.segments();
    // Reject deprecated IPv4-compatible IPv6 addresses (::/96)
    if segs[0..6] == [0, 0, 0, 0, 0, 0] {
        return false;
    }
    let is_unique_local = (segs[0] & 0xfe00) == 0xfc00;
    let is_unicast_link_local = (segs[0] & 0xffc0) == 0xfe80;
    let is_site_local = (segs[0] & 0xffc0) == 0xfec0;
    let is_documentation = segs[0] == 0x2001 && segs[1] == 0x0db8;
    let is_teredo = segs[0] == 0x2001 && segs[1] == 0x0000;
    let is_benchmarking = segs[0] == 0x2001 && segs[1] == 0x0002 && segs[2] == 0;
    let is_orchid = segs[0] == 0x2001 && (segs[1] & 0xfff0) == 0x0010;
    let is_orchid_v2 = segs[0] == 0x2001 && (segs[1] & 0xfff0) == 0x0020;
    let is_6to4 = segs[0] == 0x2002;
    let is_discard = segs[0] == 0x0100 && segs[1] == 0 && segs[2] == 0 && segs[3] == 0;
    let is_nat64_well_known = segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2..6] == [0, 0, 0, 0];
    let is_nat64_local = segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0x0001;

    !(v6.is_loopback()
        || v6.is_unspecified()
        || v6.is_multicast()
        || is_unique_local
        || is_unicast_link_local
        || is_site_local
        || is_documentation
        || is_teredo
        || is_benchmarking
        || is_orchid
        || is_orchid_v2
        || is_6to4
        || is_discard
        || is_nat64_well_known
        || is_nat64_local)
}

pub(crate) fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => is_public_ipv6(v6),
    }
}

pub(crate) fn filter_public_socket_addrs(
    host: &str,
    addrs: Vec<SocketAddr>,
) -> Result<reqwest::dns::Addrs, Box<dyn std::error::Error + Send + Sync>> {
    if addrs.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::AddrNotAvailable,
            format!("DNS resolution for '{}' returned no addresses", host),
        )
        .into());
    }
    for addr in &addrs {
        if !is_public_ip(addr.ip()) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "Blocked non-public IP address '{}' resolved for host '{}'",
                    addr.ip(),
                    host
                ),
            )
            .into());
        }
    }
    Ok(Box::new(addrs.into_iter()))
}

pub(crate) struct PublicIpOnlyResolver;

impl reqwest::dns::Resolve for PublicIpOnlyResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let host_for_lookup = host.clone();
            let addrs: Vec<SocketAddr> = match tauri::async_runtime::TokioHandle::try_current() {
                Ok(handle) => handle
                    .spawn_blocking(move || (host_for_lookup.as_str(), 0u16).to_socket_addrs())
                    .await
                    .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?
                    .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?
                    .collect(),
                Err(_) => (host.as_str(), 0u16)
                    .to_socket_addrs()
                    .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?
                    .collect(),
            };
            filter_public_socket_addrs(&host, addrs)
        })
    }
}

pub(crate) fn is_redirect_scheme_downgrade(
    previous: &[reqwest::Url],
    target: &reqwest::Url,
) -> bool {
    target.scheme() == "http" && previous.iter().any(|u| u.scheme() == "https")
}

fn same_origin(a: &reqwest::Url, b: &reqwest::Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str()
            .zip(b.host_str())
            .is_some_and(|(ha, hb)| ha.eq_ignore_ascii_case(hb))
        && a.port_or_known_default() == b.port_or_known_default()
}

pub(crate) fn should_strip_auth_header_on_redirect(
    header_name_lower: &str,
    origin_url: &reqwest::Url,
    target_url: &reqwest::Url,
) -> bool {
    if same_origin(origin_url, target_url) {
        return false;
    }
    matches!(
        header_name_lower,
        "authorization" | "proxy-authorization" | "cookie" | "x-api-key" | "x-auth-token"
    )
}

pub(crate) fn should_validate_url_dns(proxy: Option<&crate::proxy::ResolvedProxy>) -> bool {
    proxy.map(|p| !p.allow_local_proxy).unwrap_or(true)
}

#[derive(PartialEq, Eq)]
struct ProxyRoutingKey<'a> {
    id: &'a str,
    protocol: crate::proxy::ProxyProtocol,
    host: &'a str,
    port: u16,
    username: Option<&'a str>,
    password: Option<&'a str>,
    allow_local_proxy: bool,
}

fn proxy_routing_key(proxy: Option<&crate::proxy::ResolvedProxy>) -> Option<ProxyRoutingKey<'_>> {
    proxy.map(|p| ProxyRoutingKey {
        id: p.id.as_str(),
        protocol: p.protocol,
        host: p.host.as_str(),
        port: p.port,
        username: p.username.as_deref(),
        password: p.password.as_deref(),
        allow_local_proxy: p.allow_local_proxy,
    })
}

pub(crate) fn trim_referer_for_cross_origin(raw: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(raw.trim()).ok()?;
    match parsed.scheme() {
        "http" | "https" => {}
        _ => return None,
    }
    let host = parsed.host_str()?;
    let port_part = parsed.port().map(|p| format!(":{}", p)).unwrap_or_default();
    Some(format!("{}://{}{}/", parsed.scheme(), host, port_part))
}

fn is_method_rewrite_body_header(name_lower: &str) -> bool {
    matches!(
        name_lower,
        "content-type" | "content-encoding" | "content-language" | "content-length"
    )
}

fn is_redirect_status(status: reqwest::StatusCode) -> bool {
    matches!(
        status,
        reqwest::StatusCode::MOVED_PERMANENTLY
            | reqwest::StatusCode::FOUND
            | reqwest::StatusCode::SEE_OTHER
            | reqwest::StatusCode::TEMPORARY_REDIRECT
            | reqwest::StatusCode::PERMANENT_REDIRECT
    )
}

pub(crate) fn build_reqwest_client_with_proxy(
    timeout: Duration,
    max_redirects: usize,
    proxy: Option<&crate::proxy::ResolvedProxy>,
) -> Result<reqwest::Client, String> {
    let redirect_policy = if max_redirects == 0 {
        reqwest::redirect::Policy::none()
    } else {
        reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= max_redirects {
                return attempt.stop();
            }
            if is_redirect_scheme_downgrade(attempt.previous(), attempt.url()) {
                return attempt.error("Blocked redirect scheme downgrade from https to http");
            }
            if validate_public_url_syntax(attempt.url().as_str()).is_ok() {
                attempt.follow()
            } else {
                attempt.error("Blocked redirect to disallowed or non-public URL")
            }
        })
    };

    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(timeout)
        .redirect(redirect_policy);

    if let Some(resolved_proxy) = proxy {
        builder = builder.proxy(resolved_proxy.to_reqwest_proxy()?);
        if !resolved_proxy.allow_local_proxy {
            builder = builder.dns_resolver(Arc::new(PublicIpOnlyResolver));
        }
    } else {
        builder = builder
            .no_proxy()
            .dns_resolver(Arc::new(PublicIpOnlyResolver));
    }

    builder.build().map_err(|e| {
        format!(
            "Failed to build public HTTP client: {}",
            crate::proxy::redact_proxy_userinfo(&e.to_string())
        )
    })
}

pub(crate) fn validate_public_url_syntax(raw_url: &str) -> Result<reqwest::Url, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err("URL must not be empty".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("URL must not start with '-'".to_string());
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("URL must not contain whitespace or control characters".to_string());
    }

    let parsed = reqwest::Url::parse(trimmed).map_err(|e| format!("Invalid URL: {}", e))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => {
            return Err(format!(
                "Disallowed URL scheme '{}' (expected http or https)",
                other
            ))
        }
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("URL must not contain userinfo credentials".to_string());
    }

    let host_raw = parsed
        .host_str()
        .ok_or_else(|| "URL is missing a host".to_string())?;
    let host = host_raw.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
    {
        return Err(format!("Disallowed private or local host '{}'", host));
    }

    let host_unbracketed = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = host_unbracketed.parse::<IpAddr>() {
        if !is_public_ip(ip) {
            return Err(format!("Disallowed non-public IP host '{}'", ip));
        }
    }

    Ok(parsed)
}

pub(crate) fn validate_public_url_dns(parsed: &reqwest::Url) -> Result<(), String> {
    let host_raw = parsed
        .host_str()
        .ok_or_else(|| "URL is missing a host".to_string())?;
    let host = host_raw.trim_start_matches('[').trim_end_matches(']');
    let port = parsed.port_or_known_default().unwrap_or(80);

    if let Ok(ip) = host.parse::<IpAddr>() {
        if !is_public_ip(ip) {
            return Err(format!("Disallowed non-public IP host '{}'", ip));
        }
        return Ok(());
    }

    let addrs = (host, port)
        .to_socket_addrs()
        .map_err(|e| format!("DNS resolution failed for '{}': {}", host, e))?;
    let mut saw_any = false;
    for addr in addrs {
        saw_any = true;
        if !is_public_ip(addr.ip()) {
            return Err(format!(
                "Blocked non-public IP '{}' resolved for host '{}'",
                addr.ip(),
                host
            ));
        }
    }
    if !saw_any {
        return Err(format!(
            "DNS resolution for '{}' returned no addresses",
            host
        ));
    }
    Ok(())
}

pub(crate) fn is_allowed_loopback_host_value(host_header: Option<&str>, bound_port: u16) -> bool {
    let Some(raw) = host_header.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let expected_ip = format!("127.0.0.1:{}", bound_port);
    let expected_name = format!("localhost:{}", bound_port);
    raw.eq_ignore_ascii_case(&expected_ip) || raw.eq_ignore_ascii_case(&expected_name)
}

pub(crate) fn is_allowed_loopback_host(request: &tiny_http::Request, bound_port: u16) -> bool {
    let mut hosts = request
        .headers()
        .iter()
        .filter(|h| h.field.as_str().as_str().eq_ignore_ascii_case("Host"));
    let Some(first) = hosts.next() else {
        return false;
    };
    if hosts.next().is_some() {
        return false;
    }
    is_allowed_loopback_host_value(Some(first.value.as_str()), bound_port)
}

pub(crate) fn is_allowed_sec_fetch_site_value(val: &str) -> bool {
    let lower = val.trim().to_ascii_lowercase();
    lower == "none" || lower == "same-origin"
}

pub(crate) fn is_allowed_sec_fetch_site(request: &tiny_http::Request) -> bool {
    request
        .headers()
        .iter()
        .filter(|h| {
            h.field
                .as_str()
                .as_str()
                .eq_ignore_ascii_case("Sec-Fetch-Site")
        })
        .all(|h| is_allowed_sec_fetch_site_value(h.value.as_str()))
}

fn validate_fetch_method(raw: Option<&str>) -> Result<tauri_plugin_http::reqwest::Method, String> {
    use tauri_plugin_http::reqwest::Method;
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok(Method::GET),
        Some(m) if m.eq_ignore_ascii_case("GET") => Ok(Method::GET),
        Some(m) if m.eq_ignore_ascii_case("HEAD") => Ok(Method::HEAD),
        Some(m) if m.eq_ignore_ascii_case("POST") => Ok(Method::POST),
        Some(m) if m.eq_ignore_ascii_case("PUT") => Ok(Method::PUT),
        Some(m) if m.eq_ignore_ascii_case("OPTIONS") => Ok(Method::OPTIONS),
        Some(other) => Err(format!("Disallowed HTTP method '{}'", other)),
    }
}

fn is_forbidden_fetch_header(name_lower: &str) -> bool {
    matches!(
        name_lower,
        "host"
            | "content-length"
            | "transfer-encoding"
            | "connection"
            | "keep-alive"
            | "proxy-authorization"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "upgrade"
    )
}

fn sanitize_fetch_headers(
    raw_headers: Option<&std::collections::HashMap<String, String>>,
) -> Result<
    Vec<(
        tauri_plugin_http::reqwest::header::HeaderName,
        tauri_plugin_http::reqwest::header::HeaderValue,
    )>,
    String,
> {
    use tauri_plugin_http::reqwest::header::{HeaderName, HeaderValue};
    let Some(map) = raw_headers else {
        return Ok(Vec::new());
    };
    if map.len() > MAX_FETCH_HEADERS {
        return Err(format!(
            "Too many headers: {} exceeds maximum of {}",
            map.len(),
            MAX_FETCH_HEADERS
        ));
    }
    let mut out = Vec::with_capacity(map.len());
    for (k, v) in map {
        let name = k.trim();
        let value = v.trim();
        if name.len() + value.len() > MAX_FETCH_HEADER_BYTES {
            return Err(format!(
                "Header '{}' exceeds maximum length of {} bytes",
                name, MAX_FETCH_HEADER_BYTES
            ));
        }
        if name.bytes().any(|b| b < 0x20 || b == 0x7f)
            || value.bytes().any(|b| b < 0x20 || b == 0x7f)
        {
            return Err("Headers must not contain CR, LF, NUL, or control characters".to_string());
        }
        let lower = name.to_ascii_lowercase();
        if is_forbidden_fetch_header(&lower) {
            continue;
        }
        let hn = HeaderName::from_bytes(name.as_bytes())
            .map_err(|e| format!("Invalid header name '{}': {}", name, e))?;
        let hv = HeaderValue::from_str(value)
            .map_err(|e| format!("Invalid header value for '{}': {}", name, e))?;
        out.push((hn, hv));
    }
    Ok(out)
}

#[tauri::command]
pub async fn fetch_public_url(
    proxy_state: tauri::State<'_, Arc<crate::proxy::ProxyRouterState>>,
    url: String,
    method: Option<String>,
    headers: Option<std::collections::HashMap<String, String>>,
    body: Option<String>,
    max_bytes: Option<usize>,
) -> Result<FetchPublicUrlResponse, String> {
    let parsed_url = validate_public_url_syntax(&url)?;
    let req_method = validate_fetch_method(method.as_deref())?;
    let sanitized_headers = sanitize_fetch_headers(headers.as_ref())?;
    let body_cap = max_bytes
        .unwrap_or(DEFAULT_FETCH_MAX_BYTES)
        .clamp(1, MAX_FETCH_MAX_BYTES);

    if let Some(ref b) = body {
        if b.len() > MAX_FETCH_REQUEST_BODY_BYTES {
            return Err(format!(
                "Request body exceeds maximum allowed size of {} bytes",
                MAX_FETCH_REQUEST_BODY_BYTES
            ));
        }
    }

    let mut current_proxy = proxy_state.resolve_for_url(parsed_url.as_str())?;
    if should_validate_url_dns(current_proxy.as_ref()) {
        let url_for_dns = parsed_url.clone();
        tauri::async_runtime::spawn_blocking(move || validate_public_url_dns(&url_for_dns))
            .await
            .map_err(|e| format!("DNS validation task failed: {}", e))??;
    }

    // Use manual redirect handling so we can enforce https->http downgrade blocking,
    // per-hop proxy/DNS validation, and stripping of custom auth headers on cross-origin hops.
    let mut client = build_reqwest_client_with_proxy(
        std::time::Duration::from_secs(15),
        0,
        current_proxy.as_ref(),
    )?;

    const MAX_MANUAL_REDIRECTS: usize = 10;
    let mut current_url = parsed_url;
    let mut current_method = req_method;
    let mut current_headers = sanitized_headers;
    let mut current_body = body;
    let mut previous_urls: Vec<reqwest::Url> = Vec::new();

    let mut resp = loop {
        let mut req = client.request(current_method.clone(), current_url.clone());
        for (hn, hv) in &current_headers {
            req = req.header(hn.clone(), hv.clone());
        }
        if let Some(ref b) = current_body {
            req = req.body(b.clone());
        }

        let response = req.send().await.map_err(|e| {
            format!(
                "Public URL request failed: {}",
                crate::proxy::redact_proxy_userinfo(&e.to_string())
            )
        })?;

        if !is_redirect_status(response.status()) {
            break response;
        }
        if previous_urls.len() >= MAX_MANUAL_REDIRECTS {
            break response;
        }
        let Some(location_raw) = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
        else {
            break response;
        };
        let next_url = current_url
            .join(location_raw)
            .map_err(|e| format!("Invalid redirect Location URL: {}", e))?;
        let next_url = validate_public_url_syntax(next_url.as_str())?;

        previous_urls.push(current_url.clone());
        if is_redirect_scheme_downgrade(&previous_urls, &next_url) {
            return Err("Blocked redirect scheme downgrade from https to http".to_string());
        }
        let next_proxy = proxy_state.resolve_for_url(next_url.as_str())?;
        if should_validate_url_dns(next_proxy.as_ref()) {
            let url_for_dns = next_url.clone();
            tauri::async_runtime::spawn_blocking(move || validate_public_url_dns(&url_for_dns))
                .await
                .map_err(|e| format!("DNS validation task failed: {}", e))??;
        }
        if proxy_routing_key(next_proxy.as_ref()) != proxy_routing_key(current_proxy.as_ref()) {
            client = build_reqwest_client_with_proxy(
                std::time::Duration::from_secs(15),
                0,
                next_proxy.as_ref(),
            )?;
            current_proxy = next_proxy;
        }

        let is_cross_origin = !same_origin(&current_url, &next_url);
        let mut next_headers = Vec::with_capacity(current_headers.len());
        for (hn, hv) in current_headers {
            let lower = hn.as_str().to_ascii_lowercase();
            if should_strip_auth_header_on_redirect(&lower, &current_url, &next_url) {
                continue;
            }
            if is_cross_origin && lower == "referer" {
                if let Ok(raw_ref) = hv.to_str() {
                    if let Some(trimmed) = trim_referer_for_cross_origin(raw_ref) {
                        if let Ok(new_hv) = reqwest::header::HeaderValue::from_str(&trimmed) {
                            next_headers.push((hn, new_hv));
                        }
                    }
                }
                continue;
            }
            next_headers.push((hn, hv));
        }
        current_headers = next_headers;

        if matches!(
            response.status(),
            reqwest::StatusCode::SEE_OTHER
                | reqwest::StatusCode::MOVED_PERMANENTLY
                | reqwest::StatusCode::FOUND
        ) && current_method != reqwest::Method::GET
            && current_method != reqwest::Method::HEAD
        {
            current_method = reqwest::Method::GET;
            current_body = None;
            current_headers.retain(|(hn, _)| {
                !is_method_rewrite_body_header(&hn.as_str().to_ascii_lowercase())
            });
        }
        current_url = next_url;
    };

    let status = resp.status();
    let final_url = resp.url().to_string();
    let content_type = resp
        .headers()
        .get(tauri_plugin_http::reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let mut resp_headers = std::collections::HashMap::new();
    for (name, val) in resp.headers() {
        if let Ok(s) = val.to_str() {
            resp_headers.insert(name.as_str().to_ascii_lowercase(), s.to_string());
        }
    }

    if let Some(cl) = resp.content_length() {
        if cl > body_cap as u64 {
            return Err(format!(
                "Response Content-Length ({} bytes) exceeds limit ({} bytes)",
                cl, body_cap
            ));
        }
    }

    let mut collected = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Failed reading response body: {}", e))?
    {
        if collected.len().saturating_add(chunk.len()) > body_cap {
            return Err(format!(
                "Response body exceeded maximum allowed size of {} bytes",
                body_cap
            ));
        }
        collected.extend_from_slice(&chunk);
    }

    Ok(FetchPublicUrlResponse {
        status: status.as_u16(),
        ok: status.is_success(),
        content_type,
        headers: resp_headers,
        body: String::from_utf8_lossy(&collected).into_owned(),
        final_url,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_fetch_public_url_validation_helpers() {
        assert!(validate_fetch_method(None).is_ok());
        assert!(validate_fetch_method(Some("POST")).is_ok());
        assert!(validate_fetch_method(Some("DELETE")).is_err());

        let mut hdrs = std::collections::HashMap::new();
        hdrs.insert("Host".to_string(), "evil.com".to_string());
        hdrs.insert("Content-Length".to_string(), "99".to_string());
        hdrs.insert("Accept".to_string(), "application/json".to_string());
        let cleaned = sanitize_fetch_headers(Some(&hdrs)).expect("sanitize headers");
        assert_eq!(cleaned.len(), 1);
        assert_eq!(cleaned[0].0.as_str(), "accept");

        let mut bad_hdrs = std::collections::HashMap::new();
        bad_hdrs.insert("X-Test".to_string(), "ok\r\nInjected: 1".to_string());
        assert!(sanitize_fetch_headers(Some(&bad_hdrs)).is_err());

        // SSRF syntax checks via shared sidecar validator
        assert!(validate_public_url_syntax("https://example.com/api").is_ok());
        assert!(validate_public_url_syntax("http://127.0.0.1:8080/").is_err());
        assert!(validate_public_url_syntax("https://user:pass@example.com/").is_err());
        assert!(validate_public_url_syntax("file:///etc/passwd").is_err());
    }

    #[test]
    fn test_is_public_ipv6_blocks_transition_and_reserved_ranges() {
        for blocked in [
            "64:ff9b::127.0.0.1",
            "64:ff9b:1::1",
            "2002:7f00:0001::",
            "2001::1",
            "fec0::1",
            "2001:10::1",
            "2001:20::1",
            "fc00::1",
            "fe80::1",
            "::1",
            "::ffff:127.0.0.1",
        ] {
            let ip: IpAddr = blocked.parse().unwrap();
            assert!(
                !is_public_ip(ip),
                "expected IPv6 '{}' to be rejected as non-public",
                blocked
            );
        }
        let public_v6: IpAddr = "2606:4700:4700::1111".parse().unwrap();
        assert!(is_public_ip(public_v6));
    }

    #[test]
    fn test_is_public_http_url_validation() {
        assert!(validate_public_url_syntax("https://www.youtube.com/watch?v=dQw4w9WgXcQ").is_ok());
        assert!(validate_public_url_syntax("http://example.com/video.mp4").is_ok());

        assert!(validate_public_url_syntax("").is_err());
        assert!(validate_public_url_syntax("-v").is_err());
        assert!(validate_public_url_syntax("https://example.com/a b").is_err());
        assert!(validate_public_url_syntax("https://example.com/a\nb").is_err());
        assert!(validate_public_url_syntax("file:///etc/passwd").is_err());
        assert!(validate_public_url_syntax("javascript:alert(1)").is_err());
        assert!(validate_public_url_syntax("http://localhost:8080/x").is_err());
        assert!(validate_public_url_syntax("http://127.0.0.1:6800/jsonrpc").is_err());
        assert!(validate_public_url_syntax("http://169.254.169.254/latest").is_err());
        assert!(validate_public_url_syntax("http://10.0.0.1/internal").is_err());
        assert!(validate_public_url_syntax("http://[::1]:8080/").is_err());
        assert!(validate_public_url_syntax("https://user:pass@example.com/video.mp4").is_err());
        assert!(validate_public_url_syntax("http://[64:ff9b::127.0.0.1]/").is_err());
        assert!(validate_public_url_syntax("http://[2002:7f00:0001::]/").is_err());
        assert!(validate_public_url_syntax("http://[2001:0000::1]/").is_err());
    }

    #[test]
    fn test_redirect_downgrade_and_auth_header_stripping_and_proxied_dns() {
        let https_url = reqwest::Url::parse("https://api.example.com/start").unwrap();
        let http_url = reqwest::Url::parse("http://api.example.com/next").unwrap();
        let other_https = reqwest::Url::parse("https://cdn.other.org/asset").unwrap();
        let same_https = reqwest::Url::parse("https://api.example.com/other").unwrap();

        assert!(is_redirect_scheme_downgrade(
            std::slice::from_ref(&https_url),
            &http_url
        ));
        assert!(!is_redirect_scheme_downgrade(
            std::slice::from_ref(&https_url),
            &other_https
        ));
        assert!(!is_redirect_scheme_downgrade(
            std::slice::from_ref(&http_url),
            &https_url
        ));

        for hdr in [
            "authorization",
            "proxy-authorization",
            "cookie",
            "x-api-key",
            "x-auth-token",
        ] {
            assert!(
                should_strip_auth_header_on_redirect(hdr, &https_url, &other_https),
                "expected '{}' to be stripped on cross-origin redirect",
                hdr
            );
            assert!(
                !should_strip_auth_header_on_redirect(hdr, &https_url, &same_https),
                "expected '{}' to be preserved on same-origin redirect",
                hdr
            );
        }
        assert!(!should_strip_auth_header_on_redirect(
            "accept",
            &https_url,
            &other_https
        ));

        // Proxied DNS validation must still run for remote proxies unless allow_local_proxy is true.
        assert!(should_validate_url_dns(None));
        let remote_proxy = crate::proxy::ResolvedProxy {
            id: "remote".to_string(),
            protocol: crate::proxy::ProxyProtocol::Http,
            host: "1.1.1.1".to_string(),
            port: 8080,
            username: None,
            password: None,
            allow_local_proxy: false,
        };
        assert!(should_validate_url_dns(Some(&remote_proxy)));

        let local_proxy = crate::proxy::ResolvedProxy {
            id: "local".to_string(),
            protocol: crate::proxy::ProxyProtocol::Http,
            host: "127.0.0.1".to_string(),
            port: 7890,
            username: None,
            password: None,
            allow_local_proxy: true,
        };
        assert!(!should_validate_url_dns(Some(&local_proxy)));

        assert_eq!(
            trim_referer_for_cross_origin("https://example.com:8443/private/path?token=1#hash")
                .as_deref(),
            Some("https://example.com:8443/")
        );
        assert!(trim_referer_for_cross_origin("file:///etc/passwd").is_none());
        assert!(is_method_rewrite_body_header("content-type"));
        assert!(is_method_rewrite_body_header("content-encoding"));
        assert!(is_method_rewrite_body_header("content-language"));
        assert!(!is_method_rewrite_body_header("accept"));
    }
}
