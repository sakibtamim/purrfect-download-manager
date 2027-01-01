mod http;
mod pool;
mod readers;

use std::collections::HashMap;
#[cfg(test)]
use std::collections::HashSet;
#[cfg(test)]
use std::io::Read;
#[cfg(test)]
use std::net::SocketAddr;
use std::io;
#[cfg(not(test))]
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, Instant};

use tauri_plugin_http::reqwest;
use tauri_plugin_http::reqwest::header::{HeaderName, HeaderValue};
use tiny_http::{Method, Response, Server, StatusCode};

#[cfg(test)]
use crate::net_security::filter_public_socket_addrs;
use crate::net_security::{
    is_allowed_loopback_host, is_allowed_sec_fetch_site, is_public_ip, PublicIpOnlyResolver,
};

#[allow(unused_imports)]
pub use http::{MAX_FORWARDED_HEADERS, MAX_HEADER_LINE_BYTES};
pub(crate) use http::is_allowed_proxy_url;
use http::{
    extract_content_type, make_header, parse_content_range, parse_content_range_total,
    parse_range_header, push_nosniff_header, respond_416, respond_status,
    sanitize_upstream_content_type, validate_and_sanitize_forwarded_headers, ContentRange,
};
pub use pool::MAX_CONCURRENT_PROXY_REQUESTS;
use pool::{try_acquire_request_slot, ActiveRequestGuard, ProxyWorkerPool};
use readers::{send_stream_response, ChunkedRangeReader, UnboundedStreamReader};
#[cfg(test)]
use readers::record_empty_chunk;

pub const RANGE_CHUNK_SIZE_BYTES: u64 = 9 * 1024 * 1024; // 9 MiB (9_437_184 bytes)
pub const MAX_PROXY_TARGETS: usize = 256;
pub const MAX_CLIENT_CACHE_ENTRIES: usize = 65; // 64 proxies + direct (None)
pub const PROXY_TARGET_TTL: Duration = Duration::from_secs(2 * 60 * 60); // 2 hours

#[derive(Default)]
struct CachedTargetMeta {
    content_length: Option<u64>,
    content_type: Option<String>,
}

struct ProxyTarget {
    url: String,
    raw_headers: Vec<String>,
    headers: Vec<(HeaderName, HeaderValue)>,
    created_at: Instant,
    last_accessed_seq: AtomicU64,
    cached: Mutex<CachedTargetMeta>,
    has_served_upstream_ok: AtomicBool,
    initial_probe_in_flight: Mutex<bool>,
    initial_probe_cvar: Condvar,
}

impl ProxyTarget {
    fn is_expired(&self) -> bool {
        self.created_at.elapsed() > PROXY_TARGET_TTL
    }
}

struct ProbeFlightGuard<'a> {
    in_flight: &'a Mutex<bool>,
    cvar: &'a Condvar,
}

impl Drop for ProbeFlightGuard<'_> {
    fn drop(&mut self) {
        let mut guard = match self.in_flight.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = false;
        self.cvar.notify_all();
    }
}


type DedupIndex = HashMap<(String, Vec<String>), String>;

pub struct RangeProxyState {
    port: u16,
    server: Arc<Server>,
    client_cache: RwLock<HashMap<Option<String>, reqwest::Client>>,
    client_cache_rev: AtomicU64,
    proxy_router: Option<Arc<crate::proxy::ProxyRouterState>>,
    enforce_public_dns: bool,
    runtime: Arc<tauri::async_runtime::TokioRuntime>,
    targets: Arc<Mutex<HashMap<String, Arc<ProxyTarget>>>>,
    dedup_index: Arc<Mutex<DedupIndex>>,
    next_seq: Arc<AtomicU64>,
    retry_delays: Mutex<Vec<Duration>>,
    worker_pool: Arc<ProxyWorkerPool>,
    #[cfg(test)]
    test_allowed_redirect_origins: Arc<Mutex<HashSet<String>>>,
}

impl Drop for RangeProxyState {
    fn drop(&mut self) {
        self.worker_pool.shutdown();
        self.server.unblock();
    }
}


impl RangeProxyState {
    #[cfg(test)]
    pub fn start() -> Result<Arc<Self>, String> {
        Self::start_with_options(true, None)
    }

    pub fn start_with_proxy(
        proxy_router: Arc<crate::proxy::ProxyRouterState>,
    ) -> Result<Arc<Self>, String> {
        Self::start_with_options(true, Some(proxy_router))
    }

    #[cfg(test)]
    pub fn start_for_mock_tests() -> Result<Arc<Self>, String> {
        Self::start_with_options(false, None)
    }

    fn build_reqwest_client(
        runtime: &tauri::async_runtime::TokioRuntime,
        enforce_public_dns: bool,
        proxy: Option<&crate::proxy::ResolvedProxy>,
        #[cfg(test)] test_allowed_redirect_origins: &Arc<Mutex<HashSet<String>>>,
    ) -> Result<reqwest::Client, String> {
        #[cfg(test)]
        let test_allowed_for_policy = Arc::clone(test_allowed_redirect_origins);

        let redirect_policy = reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= 10 {
                return attempt.stop();
            }
            let url_str = attempt.url().as_str();
            if is_allowed_proxy_url(url_str).is_ok() {
                return attempt.follow();
            }
            #[cfg(test)]
            {
                if let Ok(guard) = test_allowed_for_policy.lock() {
                    if let (Some(h), Some(p)) = (
                        attempt.url().host_str(),
                        attempt.url().port_or_known_default(),
                    ) {
                        let key = format!("{}:{}", h.to_ascii_lowercase(), p);
                        if guard.contains(&key) {
                            return attempt.follow();
                        }
                    }
                }
            }
            attempt.error("Blocked redirect to disallowed host")
        });

        let reqwest_proxy = match proxy {
            Some(p) => Some(p.to_reqwest_proxy()?),
            None => None,
        };

        runtime
            .block_on(async {
                let mut builder = reqwest::Client::builder()
                    .pool_max_idle_per_host(32)
                    .connect_timeout(Duration::from_secs(15))
                    .read_timeout(Duration::from_secs(30))
                    .redirect(redirect_policy);
                if let Some(rp) = reqwest_proxy {
                    builder = builder.proxy(rp);
                    if enforce_public_dns && proxy.is_some_and(|p| !p.allow_local_proxy) {
                        builder = builder.dns_resolver(Arc::new(PublicIpOnlyResolver));
                    }
                } else {
                    builder = builder.no_proxy();
                    if enforce_public_dns {
                        builder = builder.dns_resolver(Arc::new(PublicIpOnlyResolver));
                    }
                }
                builder.build()
            })
            .map_err(|e| {
                format!(
                    "Failed to build reqwest client for range proxy: {}",
                    crate::proxy::redact_proxy_userinfo(&e.to_string())
                )
            })
    }

    fn start_with_options(
        enforce_public_dns: bool,
        proxy_router: Option<Arc<crate::proxy::ProxyRouterState>>,
    ) -> Result<Arc<Self>, String> {
        let runtime = tauri::async_runtime::TokioRuntime::new()
            .map_err(|e| format!("Failed to initialize Tokio runtime for range proxy: {}", e))?;

        #[cfg(test)]
        let test_allowed_redirect_origins = Arc::new(Mutex::new(HashSet::<String>::new()));

        let initial_client = Self::build_reqwest_client(
            &runtime,
            enforce_public_dns,
            None,
            #[cfg(test)]
            &test_allowed_redirect_origins,
        )?;
        let mut initial_map = HashMap::new();
        initial_map.insert(None, initial_client);
        let initial_rev = proxy_router.as_ref().map(|r| r.revision()).unwrap_or(0);

        let server = Arc::new(
            Server::http("127.0.0.1:0")
                .map_err(|e| format!("Failed to bind local range proxy server: {}", e))?,
        );

        let port = server
            .server_addr()
            .to_ip()
            .map(|addr| addr.port())
            .ok_or_else(|| "Range proxy server did not expose a bound TCP port".to_string())?;

        let worker_pool = ProxyWorkerPool::new();
        let state = Arc::new(Self {
            port,
            server: Arc::clone(&server),
            client_cache: RwLock::new(initial_map),
            client_cache_rev: AtomicU64::new(initial_rev),
            proxy_router,
            enforce_public_dns,
            runtime: Arc::new(runtime),
            targets: Arc::new(Mutex::new(HashMap::new())),
            dedup_index: Arc::new(Mutex::new(HashMap::new())),
            next_seq: Arc::new(AtomicU64::new(1)),
            retry_delays: Mutex::new(vec![
                Duration::from_millis(1000),
                Duration::from_millis(2000),
            ]),
            worker_pool: Arc::clone(&worker_pool),
            #[cfg(test)]
            test_allowed_redirect_origins,
        });

        let accept_state = Arc::downgrade(&state);
        let accept_server = Arc::clone(&server);
        std::thread::Builder::new()
            .name("pdm-range-proxy-accept".to_string())
            .spawn(move || {
                for request in accept_server.incoming_requests() {
                    let Some(strong_state) = accept_state.upgrade() else {
                        break;
                    };
                    dispatch_request_to_pool(&strong_state, request);
                }
                if let Some(strong_state) = accept_state.upgrade() {
                    strong_state.worker_pool.shutdown();
                }
            })
            .map_err(|e| format!("Failed to spawn range proxy accept thread: {}", e))?;

        Ok(state)
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub(crate) fn has_target(&self, token: &str) -> bool {
        let mut targets = match self.targets.lock() {
            Ok(guard) => guard,
            Err(_) => return false,
        };
        if let Some(target) = targets.get(token) {
            if !target.is_expired() {
                return true;
            }
            if let Some(evicted) = targets.remove(token) {
                if let Ok(mut dedup) = self.dedup_index.lock() {
                    dedup.remove(&(evicted.url.clone(), evicted.raw_headers.clone()));
                }
            }
        }
        false
    }

    #[cfg(test)]
    pub fn revoke_target(&self, token_or_url: &str) -> bool {
        let token = token_or_url.trim().rsplit('/').next().unwrap_or("").trim();
        if token.is_empty() {
            return false;
        }
        let Ok(mut targets) = self.targets.lock() else {
            return false;
        };
        if let Some(removed) = targets.remove(token) {
            if let Ok(mut dedup) = self.dedup_index.lock() {
                dedup.remove(&(removed.url.clone(), removed.raw_headers.clone()));
            }
            true
        } else {
            false
        }
    }

    pub fn register_target(&self, url: String, headers: Vec<String>) -> Result<String, String> {
        let parsed = is_allowed_proxy_url(&url)?;
        self.register_target_validated(parsed.to_string(), headers)
    }

    #[cfg(test)]
    pub fn allow_test_redirect_origin(&self, host_port: &str) {
        if let Ok(mut guard) = self.test_allowed_redirect_origins.lock() {
            guard.insert(host_port.to_ascii_lowercase());
        }
    }

    #[cfg(test)]
    pub fn set_retry_delays_for_test(&self, delays: Vec<Duration>) {
        if let Ok(mut guard) = self.retry_delays.lock() {
            *guard = delays;
        }
    }

    #[cfg(test)]
    pub fn register_target_for_test(
        &self,
        url: String,
        headers: Vec<String>,
    ) -> Result<String, String> {
        let parsed = reqwest::Url::parse(url.trim())
            .map_err(|e| format!("Invalid test target URL: {}", e))?;
        match parsed.scheme() {
            "http" | "https" => {}
            other => return Err(format!("Unsupported test scheme: {}", other)),
        }
        self.register_target_validated(parsed.to_string(), headers)
    }

    fn register_target_validated(
        &self,
        normalized_url: String,
        headers: Vec<String>,
    ) -> Result<String, String> {
        let parsed_headers = validate_and_sanitize_forwarded_headers(&headers)?;
        let key = (normalized_url.clone(), headers.clone());

        let mut targets = self
            .targets
            .lock()
            .map_err(|_| "Range proxy targets lock poisoned".to_string())?;
        let mut dedup = self
            .dedup_index
            .lock()
            .map_err(|_| "Range proxy dedup lock poisoned".to_string())?;

        if let Some(existing_token) = dedup.get(&key).cloned() {
            if let Some(existing_target) = targets.get(&existing_token) {
                if !existing_target.is_expired() {
                    let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
                    existing_target
                        .last_accessed_seq
                        .store(seq, Ordering::Relaxed);
                    return Ok(format!(
                        "http://127.0.0.1:{}/stream/{}",
                        self.port, existing_token
                    ));
                }
            }
            targets.remove(&existing_token);
            dedup.remove(&key);
        }

        // Prune any expired targets before LRU eviction
        let expired_tokens: Vec<String> = targets
            .iter()
            .filter(|(_, t)| t.is_expired())
            .map(|(tok, _)| tok.clone())
            .collect();
        for tok in expired_tokens {
            if let Some(evicted) = targets.remove(&tok) {
                dedup.remove(&(evicted.url.clone(), evicted.raw_headers.clone()));
            }
        }

        while targets.len() >= MAX_PROXY_TARGETS {
            let lru_token = targets
                .iter()
                .min_by_key(|(_, target)| target.last_accessed_seq.load(Ordering::Relaxed))
                .map(|(tok, _)| tok.clone());
            if let Some(tok) = lru_token {
                if let Some(evicted) = targets.remove(&tok) {
                    dedup.remove(&(evicted.url.clone(), evicted.raw_headers.clone()));
                }
            } else {
                break;
            }
        }

        let mut token = crate::bridge::generate_ephemeral_token()?;
        while targets.contains_key(&token) {
            token = crate::bridge::generate_ephemeral_token()?;
        }

        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        let target = Arc::new(ProxyTarget {
            url: normalized_url,
            raw_headers: headers,
            headers: parsed_headers,
            created_at: Instant::now(),
            last_accessed_seq: AtomicU64::new(seq),
            cached: Mutex::new(CachedTargetMeta::default()),
            has_served_upstream_ok: AtomicBool::new(false),
            initial_probe_in_flight: Mutex::new(false),
            initial_probe_cvar: Condvar::new(),
        });

        targets.insert(token.clone(), target);
        dedup.insert(key, token.clone());

        Ok(format!("http://127.0.0.1:{}/stream/{}", self.port, token))
    }

    fn get_target(&self, token: &str) -> Option<Arc<ProxyTarget>> {
        let mut targets = self.targets.lock().ok()?;
        let target = targets.get(token).cloned()?;
        if target.is_expired() {
            targets.remove(token);
            if let Ok(mut dedup) = self.dedup_index.lock() {
                dedup.remove(&(target.url.clone(), target.raw_headers.clone()));
            }
            return None;
        }
        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        target.last_accessed_seq.store(seq, Ordering::Relaxed);
        Some(target)
    }

    fn get_client_for_url(&self, target_url: &str) -> Result<reqwest::Client, String> {
        let (resolved_proxy, rev) = match self.proxy_router {
            Some(ref router) => router.resolve_for_url_with_rev(target_url)?,
            None => (None, 0),
        };
        let cache_key = resolved_proxy.as_ref().map(|p| p.id.clone());

        if self.client_cache_rev.load(Ordering::Acquire) == rev {
            if let Ok(guard) = self.client_cache.read() {
                if let Some(existing) = guard.get(&cache_key) {
                    return Ok(existing.clone());
                }
            }
        }

        let built = Self::build_reqwest_client(
            &self.runtime,
            self.enforce_public_dns,
            resolved_proxy.as_ref(),
            #[cfg(test)]
            &self.test_allowed_redirect_origins,
        )?;

        if let Ok(mut guard) = self.client_cache.write() {
            let cur = self.client_cache_rev.load(Ordering::Acquire);
            if rev < cur {
                // Stale resolution — do not downgrade a newer cache.
                return Ok(built);
            }
            if rev > cur {
                guard.clear();
                self.client_cache_rev.store(rev, Ordering::Release);
            }
            if !guard.contains_key(&cache_key) && guard.len() >= MAX_CLIENT_CACHE_ENTRIES {
                guard.clear();
            }
            guard.insert(cache_key, built.clone());
        }

        Ok(built)
    }

    fn fetch_upstream_range(
        &self,
        target: &ProxyTarget,
        start: u64,
        end_inclusive: u64,
    ) -> Result<reqwest::Response, String> {
        #[cfg(not(test))]
        if let Ok(parsed) = reqwest::Url::parse(&target.url) {
            if let Some(host) = parsed.host_str() {
                let unbracketed = host.trim_start_matches('[').trim_end_matches(']');
                if let Ok(ip) = unbracketed.parse::<IpAddr>() {
                    if !is_public_ip(ip) {
                        return Err(format!("Blocked non-public upstream IP '{}'", ip));
                    }
                }
            }
        }

        let client = self.get_client_for_url(&target.url)?;
        let mut req = client.get(&target.url);
        for (hn, hv) in &target.headers {
            req = req.header(hn, hv);
        }
        req = req.header(
            reqwest::header::RANGE,
            format!("bytes={}-{}", start, end_inclusive),
        );

        self.runtime
            .block_on(async move { req.send().await })
            .map_err(|e| {
                format!(
                    "Upstream request failed: {}",
                    crate::proxy::redact_proxy_userinfo(&e.to_string())
                )
            })
    }

    fn fetch_upstream_range_with_initial_retry(
        &self,
        target: &ProxyTarget,
        start: u64,
        end_inclusive: u64,
    ) -> Result<reqwest::Response, String> {
        if target.has_served_upstream_ok.load(Ordering::Acquire) {
            return self.fetch_upstream_range(target, start, end_inclusive);
        }

        // Coalesce concurrent initial probes without holding a mutex across sleep/network I/O.
        {
            let mut in_flight = target
                .initial_probe_in_flight
                .lock()
                .map_err(|_| "Range proxy initial probe lock poisoned".to_string())?;
            while *in_flight {
                in_flight = target
                    .initial_probe_cvar
                    .wait(in_flight)
                    .map_err(|_| "Range proxy initial probe lock poisoned".to_string())?;
            }
            if target.has_served_upstream_ok.load(Ordering::Acquire) {
                drop(in_flight);
                return self.fetch_upstream_range(target, start, end_inclusive);
            }
            *in_flight = true;
        }
        let _flight_guard = ProbeFlightGuard {
            in_flight: &target.initial_probe_in_flight,
            cvar: &target.initial_probe_cvar,
        };

        let mut resp = self.fetch_upstream_range(target, start, end_inclusive)?;

        let is_initial_retryable = |status: reqwest::StatusCode| {
            status == reqwest::StatusCode::FORBIDDEN
                || status == reqwest::StatusCode::SERVICE_UNAVAILABLE
        };

        if is_initial_retryable(resp.status()) {
            let delays = self
                .retry_delays
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default();

            for delay in delays {
                std::thread::sleep(delay);
                resp = self.fetch_upstream_range(target, start, end_inclusive)?;
                if !is_initial_retryable(resp.status()) {
                    break;
                }
            }
        }

        let status = resp.status();
        if status.is_success() || status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
            target.has_served_upstream_ok.store(true, Ordering::Release);
        }

        Ok(resp)
    }
}


fn dispatch_request_to_pool(state: &Arc<RangeProxyState>, request: tiny_http::Request) {
    let pool = &state.worker_pool;
    if !try_acquire_request_slot(&pool.active_requests) {
        respond_status(
            request,
            503,
            "Service Unavailable: Range proxy request concurrency limit reached",
        );
        return;
    }

    let need_spawn = {
        let Ok(mut guard) = pool.inner.lock() else {
            pool.active_requests.fetch_sub(1, Ordering::AcqRel);
            respond_status(request, 503, "Service Unavailable");
            return;
        };
        if guard.shutdown {
            pool.active_requests.fetch_sub(1, Ordering::AcqRel);
            respond_status(request, 503, "Service Unavailable");
            return;
        }
        guard.queue.push_back(request);
        if guard.idle_workers == 0 && guard.active_workers < MAX_CONCURRENT_PROXY_REQUESTS {
            guard.active_workers += 1;
            true
        } else {
            pool.condvar.notify_one();
            false
        }
    };

    if need_spawn {
        let worker_state = Arc::clone(state);
        if let Err(err) = std::thread::Builder::new()
            .name("pdm-range-proxy-worker".to_string())
            .spawn(move || run_worker_loop(worker_state))
        {
            log::warn!("Failed to spawn range proxy worker thread: {}", err);
            let mut failed_req = None;
            if let Ok(mut guard) = pool.inner.lock() {
                guard.active_workers = guard.active_workers.saturating_sub(1);
                if guard.active_workers == 0 {
                    failed_req = guard.queue.pop_back();
                } else {
                    pool.condvar.notify_one();
                }
            }
            if let Some(req) = failed_req {
                pool.active_requests.fetch_sub(1, Ordering::AcqRel);
                respond_status(req, 503, "Service Unavailable: Worker pool exhausted");
            }
        }
    }
}

fn run_worker_loop(state: Arc<RangeProxyState>) {
    let pool = Arc::clone(&state.worker_pool);
    loop {
        let maybe_req = {
            let Ok(mut guard) = pool.inner.lock() else {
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
                let (next_guard, wait_res) =
                    match pool.condvar.wait_timeout(guard, Duration::from_secs(5)) {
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
        let _slot_guard = ActiveRequestGuard(Arc::clone(&pool.active_requests));
        handle_request(Arc::clone(&state), req);
    }
}


fn handle_request(state: Arc<RangeProxyState>, request: tiny_http::Request) {
    // Enforce loopback-only client address
    let is_loopback = request
        .remote_addr()
        .map(|addr| addr.ip().is_loopback())
        .unwrap_or(false);
    if !is_loopback {
        respond_status(request, 403, "Forbidden");
        return;
    }

    // Validate Host header to prevent DNS rebinding / host confusion
    if !is_allowed_loopback_host(&request, state.port) {
        respond_status(request, 403, "Forbidden");
        return;
    }

    // Block requests carrying an Origin header or disallowed Sec-Fetch-Site to prevent browser CSRF
    if request.headers().iter().any(|h| h.field.equiv("Origin"))
        || !is_allowed_sec_fetch_site(&request)
    {
        respond_status(request, 403, "Forbidden");
        return;
    }

    let method = request.method().clone();
    if method != Method::Get && method != Method::Head {
        let mut resp =
            Response::from_string("Method Not Allowed").with_status_code(StatusCode(405));
        if let Some(h) = make_header(b"Allow", "GET, HEAD") {
            resp.add_header(h);
        }
        if let Some(h) = make_header(b"X-Content-Type-Options", "nosniff") {
            resp.add_header(h);
        }
        let _ = request.respond(resp);
        return;
    }

    let path = request.url().split('?').next().unwrap_or("");
    let Some(token) = path.strip_prefix("/stream/") else {
        respond_status(request, 404, "Not Found");
        return;
    };
    if token.is_empty() || token.contains('/') {
        respond_status(request, 404, "Not Found");
        return;
    }

    let Some(target) = state.get_target(token) else {
        respond_status(request, 404, "Not Found");
        return;
    };

    if method == Method::Head {
        handle_head(state, request, target);
        return;
    }

    handle_get(state, request, target);
}

fn handle_head(state: Arc<RangeProxyState>, request: tiny_http::Request, target: Arc<ProxyTarget>) {
    let (mut cached_len, mut cached_ct) = target
        .cached
        .lock()
        .map(|g| (g.content_length, g.content_type.clone()))
        .unwrap_or((None, None));

    if cached_len.is_none() {
        let resp = match state.fetch_upstream_range_with_initial_retry(&target, 0, 0) {
            Ok(r) => r,
            Err(e) => {
                respond_status(request, 502, &e);
                return;
            }
        };

        let status = resp.status();
        let ct = extract_content_type(&resp);

        let discovered_total = if status == reqwest::StatusCode::PARTIAL_CONTENT {
            resp.headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(parse_content_range_total)
        } else if status == reqwest::StatusCode::OK {
            resp.content_length().or_else(|| {
                resp.headers()
                    .get(reqwest::header::CONTENT_LENGTH)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.trim().parse::<u64>().ok())
            })
        } else if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
            let total = resp
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(parse_content_range_total);
            if total == Some(0) {
                Some(0)
            } else {
                respond_status(request, 416, "Upstream Range Not Satisfiable");
                return;
            }
        } else {
            respond_status(
                request,
                status.as_u16(),
                &format!("Upstream returned {}", status),
            );
            return;
        };

        let Some(total) = discovered_total else {
            respond_status(request, 502, "Upstream did not report content length");
            return;
        };

        if let Ok(mut guard) = target.cached.lock() {
            guard.content_length = Some(total);
            if guard.content_type.is_none() {
                guard.content_type = ct.clone();
            }
        }
        cached_len = Some(total);
        if cached_ct.is_none() {
            cached_ct = ct;
        }
    }

    let total = cached_len.unwrap_or(0);
    let len_usize = match usize::try_from(total) {
        Ok(n) if n < usize::MAX => n,
        _ => {
            respond_status(request, 502, "Content-Length exceeds platform limits");
            return;
        }
    };

    let mut headers = Vec::new();
    push_nosniff_header(&mut headers);
    if let Some(h) = make_header(b"Accept-Ranges", "bytes") {
        headers.push(h);
    }
    let safe_ct = sanitize_upstream_content_type(cached_ct.as_deref());
    if let Some(h) = make_header(b"Content-Type", &safe_ct) {
        headers.push(h);
    }

    let resp = Response::new(StatusCode(200), headers, io::empty(), Some(len_usize), None)
        .with_chunked_threshold(usize::MAX);
    let _ = request.respond(resp);
}

fn handle_get(state: Arc<RangeProxyState>, request: tiny_http::Request, target: Arc<ProxyTarget>) {
    let raw_range = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("Range"))
        .map(|h| h.value.as_str().to_string());

    let (has_range_header, req_start, req_end_opt) = match raw_range {
        Some(ref val) => match parse_range_header(val) {
            Ok((s, e)) => (true, s, e),
            Err(()) => {
                let cached_total = target.cached.lock().ok().and_then(|g| g.content_length);
                respond_416(request, cached_total);
                return;
            }
        },
        None => (false, 0, None),
    };

    let (cached_len, cached_ct) = target
        .cached
        .lock()
        .map(|g| (g.content_length, g.content_type.clone()))
        .unwrap_or((None, None));

    if let Some(total) = cached_len {
        if total == 0 {
            if has_range_header {
                respond_416(request, Some(0));
            } else {
                let mut headers = Vec::new();
                push_nosniff_header(&mut headers);
                if let Some(h) = make_header(b"Accept-Ranges", "bytes") {
                    headers.push(h);
                }
                let safe_ct = sanitize_upstream_content_type(cached_ct.as_deref());
                if let Some(h) = make_header(b"Content-Type", &safe_ct) {
                    headers.push(h);
                }
                let resp = Response::new(StatusCode(200), headers, io::empty(), Some(0), None)
                    .with_chunked_threshold(usize::MAX);
                let _ = request.respond(resp);
            }
            return;
        }

        if req_start >= total {
            respond_416(request, Some(total));
            return;
        }

        let actual_end = req_end_opt.map(|e| e.min(total - 1)).unwrap_or(total - 1);
        let first_chunk_end = actual_end.min(req_start.saturating_add(RANGE_CHUNK_SIZE_BYTES - 1));

        let upstream_resp = match state.fetch_upstream_range_with_initial_retry(
            &target,
            req_start,
            first_chunk_end,
        ) {
            Ok(r) => r,
            Err(e) => {
                respond_status(request, 502, &e);
                return;
            }
        };

        let status = upstream_resp.status();
        if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
            respond_416(request, Some(total));
            return;
        }
        if !status.is_success() {
            respond_status(
                request,
                status.as_u16(),
                &format!("Upstream returned {}", status),
            );
            return;
        }

        let ct = cached_ct.or_else(|| extract_content_type(&upstream_resp));
        let single_200_mode = status == reqwest::StatusCode::OK;
        let chunk_end = if status == reqwest::StatusCode::PARTIAL_CONTENT {
            let parsed_cr = upstream_resp
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(parse_content_range);
            let Some(ContentRange::Bytes {
                start,
                end,
                total: cr_total,
            }) = parsed_cr
            else {
                respond_status(
                    request,
                    502,
                    "Upstream returned 206 with invalid or missing Content-Range",
                );
                return;
            };
            if start != req_start || end >= total || cr_total != Some(total) {
                respond_status(
                    request,
                    502,
                    "Upstream returned 206 with mismatched Content-Range",
                );
                return;
            }
            end.min(actual_end)
        } else {
            actual_end
        };

        let reader = ChunkedRangeReader::new(
            Arc::clone(&state),
            Arc::clone(&target),
            upstream_resp,
            req_start,
            actual_end,
            chunk_end,
            Some(total),
            single_200_mode,
            if single_200_mode { req_start } else { 0 },
        );

        send_stream_response(
            request,
            has_range_header,
            req_start,
            actual_end,
            total,
            ct.as_deref(),
            reader,
        );
        return;
    }

    // Metadata not cached yet: fetch first bounded chunk directly and reuse open stream
    let max_first_end = req_start.saturating_add(RANGE_CHUNK_SIZE_BYTES - 1);
    let probe_end = req_end_opt
        .map(|e| e.min(max_first_end))
        .unwrap_or(max_first_end);

    let upstream_resp =
        match state.fetch_upstream_range_with_initial_retry(&target, req_start, probe_end) {
            Ok(r) => r,
            Err(e) => {
                respond_status(request, 502, &e);
                return;
            }
        };

    let status = upstream_resp.status();
    let ct = extract_content_type(&upstream_resp);

    if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        let total = upstream_resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_content_range_total);
        if let Some(t) = total {
            if let Ok(mut guard) = target.cached.lock() {
                guard.content_length = Some(t);
                if guard.content_type.is_none() {
                    guard.content_type = ct;
                }
            }
        }
        respond_416(request, total);
        return;
    }

    if !status.is_success() {
        respond_status(
            request,
            status.as_u16(),
            &format!("Upstream returned {}", status),
        );
        return;
    }

    if status == reqwest::StatusCode::PARTIAL_CONTENT {
        let parsed_cr = upstream_resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_content_range);

        let Some(ContentRange::Bytes {
            start,
            end,
            total: Some(total),
        }) = parsed_cr
        else {
            respond_status(
                request,
                502,
                "Upstream returned 206 without valid Content-Range total",
            );
            return;
        };

        if start != req_start || end >= total {
            respond_status(
                request,
                502,
                "Upstream returned 206 with mismatched Content-Range",
            );
            return;
        }

        if let Ok(mut guard) = target.cached.lock() {
            guard.content_length = Some(total);
            if guard.content_type.is_none() {
                guard.content_type = ct.clone();
            }
        }

        if total == 0 || req_start >= total {
            respond_416(request, Some(total));
            return;
        }

        let actual_end = req_end_opt.map(|e| e.min(total - 1)).unwrap_or(total - 1);
        let chunk_end = end.min(actual_end);

        let reader = ChunkedRangeReader::new(
            Arc::clone(&state),
            Arc::clone(&target),
            upstream_resp,
            req_start,
            actual_end,
            chunk_end,
            Some(total),
            false,
            0,
        );

        send_stream_response(
            request,
            has_range_header,
            req_start,
            actual_end,
            total,
            ct.as_deref(),
            reader,
        );
    } else {
        // Upstream returned 200 OK (non-range response)
        let total_opt = upstream_resp.content_length().or_else(|| {
            upstream_resp
                .headers()
                .get(reqwest::header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok())
        });

        let Some(total) = total_opt else {
            if has_range_header {
                respond_status(
                    request,
                    502,
                    "Upstream returned 200 OK without Content-Length for Range request",
                );
                return;
            }
            // Unknown length, non-range GET: stream chunked via tiny_http
            let mut headers = Vec::new();
            push_nosniff_header(&mut headers);
            let safe_ct = sanitize_upstream_content_type(ct.as_deref());
            if let Some(h) = make_header(b"Content-Type", &safe_ct) {
                headers.push(h);
            }
            let reader = UnboundedStreamReader::new(Arc::clone(&state), upstream_resp);
            let resp = Response::new(StatusCode(200), headers, reader, None, None);
            let _ = request.respond(resp);
            return;
        };

        if let Ok(mut guard) = target.cached.lock() {
            guard.content_length = Some(total);
            if guard.content_type.is_none() {
                guard.content_type = ct.clone();
            }
        }

        if total == 0 {
            if has_range_header {
                respond_416(request, Some(0));
            } else {
                let mut headers = Vec::new();
                push_nosniff_header(&mut headers);
                if let Some(h) = make_header(b"Accept-Ranges", "bytes") {
                    headers.push(h);
                }
                let safe_ct = sanitize_upstream_content_type(ct.as_deref());
                if let Some(h) = make_header(b"Content-Type", &safe_ct) {
                    headers.push(h);
                }
                let resp = Response::new(StatusCode(200), headers, io::empty(), Some(0), None)
                    .with_chunked_threshold(usize::MAX);
                let _ = request.respond(resp);
            }
            return;
        }

        if req_start >= total {
            respond_416(request, Some(total));
            return;
        }

        let actual_end = req_end_opt.map(|e| e.min(total - 1)).unwrap_or(total - 1);
        let reader = ChunkedRangeReader::new(
            Arc::clone(&state),
            Arc::clone(&target),
            upstream_resp,
            req_start,
            actual_end,
            actual_end,
            Some(total),
            true,
            req_start,
        );

        send_stream_response(
            request,
            has_range_header,
            req_start,
            actual_end,
            total,
            ct.as_deref(),
            reader,
        );
    }
}



#[cfg(test)]
mod tests;
