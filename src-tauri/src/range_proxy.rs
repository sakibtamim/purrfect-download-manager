#[cfg(test)]
use std::collections::HashSet;
use std::collections::{HashMap, VecDeque};
use std::io::{self, Read};
use std::net::IpAddr;
#[cfg(test)]
use std::net::SocketAddr;

#[cfg(test)]
use crate::net_security::filter_public_socket_addrs;
use crate::net_security::{
    is_allowed_loopback_host, is_allowed_sec_fetch_site, is_public_ip, PublicIpOnlyResolver,
};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, Instant};
use tauri_plugin_http::reqwest;
use tauri_plugin_http::reqwest::header::{HeaderName, HeaderValue};
use tiny_http::{Header, Method, Response, Server, StatusCode};

pub const RANGE_CHUNK_SIZE_BYTES: u64 = 9 * 1024 * 1024; // 9 MiB (9_437_184 bytes)
pub const MAX_PROXY_TARGETS: usize = 256;
pub const MAX_CLIENT_CACHE_ENTRIES: usize = 65; // 64 proxies + direct (None)
pub const MAX_CONCURRENT_PROXY_REQUESTS: usize = 64;
pub const MAX_FORWARDED_HEADERS: usize = 32;
pub const MAX_HEADER_LINE_BYTES: usize = 8192;
pub const PROXY_TARGET_TTL: Duration = Duration::from_secs(2 * 60 * 60); // 2 hours
const MAX_TOTAL_RANGE_RETRIES: usize = 8;
const RETRY_RESET_PROGRESS_BYTES: u64 = 64 * 1024;
const MAX_CONSECUTIVE_EMPTY_CHUNKS: usize = 32;

const ALLOWED_FORWARDED_HEADERS: &[&str] = &[
    "user-agent",
    "referer",
    "cookie",
    "origin",
    "accept",
    "accept-language",
];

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

struct WorkerPoolInner {
    queue: VecDeque<tiny_http::Request>,
    active_workers: usize,
    idle_workers: usize,
    shutdown: bool,
}

struct ProxyWorkerPool {
    inner: Mutex<WorkerPoolInner>,
    condvar: Condvar,
    active_requests: Arc<AtomicUsize>,
}

impl ProxyWorkerPool {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(WorkerPoolInner {
                queue: VecDeque::new(),
                active_workers: 0,
                idle_workers: 0,
                shutdown: false,
            }),
            condvar: Condvar::new(),
            active_requests: Arc::new(AtomicUsize::new(0)),
        })
    }

    fn shutdown(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.shutdown = true;
            self.condvar.notify_all();
        }
    }
}

struct ActiveRequestGuard(Arc<AtomicUsize>);

impl Drop for ActiveRequestGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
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

fn validate_and_sanitize_forwarded_headers(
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

impl RangeProxyState {
    #[allow(dead_code)]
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

    #[allow(dead_code)]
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

fn try_acquire_request_slot(active_requests: &AtomicUsize) -> bool {
    let mut current = active_requests.load(Ordering::Acquire);
    loop {
        if current >= MAX_CONCURRENT_PROXY_REQUESTS {
            return false;
        }
        match active_requests.compare_exchange_weak(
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

fn parse_range_header(raw: &str) -> Result<(u64, Option<u64>), ()> {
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
enum ContentRange {
    Bytes {
        start: u64,
        end: u64,
        total: Option<u64>,
    },
    Unsatisfied {
        total: Option<u64>,
    },
}

fn parse_content_range(header_val: &str) -> Option<ContentRange> {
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
    }
    Some(ContentRange::Bytes { start, end, total })
}

fn parse_content_range_total(header_val: &str) -> Option<u64> {
    match parse_content_range(header_val)? {
        ContentRange::Bytes { total, .. } | ContentRange::Unsatisfied { total } => total,
    }
}

fn make_header(name: &[u8], value: &str) -> Option<Header> {
    Header::from_bytes(name, value.as_bytes()).ok()
}

fn push_nosniff_header(headers: &mut Vec<Header>) {
    if let Some(h) = make_header(b"X-Content-Type-Options", "nosniff") {
        headers.push(h);
    }
}

fn respond_status(request: tiny_http::Request, status: u16, body: &str) {
    let mut resp = Response::from_string(body).with_status_code(StatusCode(status));
    if let Some(h) = make_header(b"X-Content-Type-Options", "nosniff") {
        resp.add_header(h);
    }
    let _ = request.respond(resp);
}

fn respond_416(request: tiny_http::Request, total: Option<u64>) {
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

fn sanitize_upstream_content_type(raw: Option<&str>) -> String {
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

fn extract_content_type(resp: &reqwest::Response) -> Option<String> {
    let raw = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok());
    Some(sanitize_upstream_content_type(raw))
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

fn send_stream_response<R: Read + Send + 'static>(
    request: tiny_http::Request,
    has_range_header: bool,
    req_start: u64,
    actual_end: u64,
    total: u64,
    content_type: Option<&str>,
    reader: R,
) {
    let response_len = actual_end - req_start + 1;
    let len_usize = match usize::try_from(response_len) {
        Ok(n) if n < usize::MAX => n,
        _ => {
            respond_status(request, 502, "Response size exceeds platform limits");
            return;
        }
    };

    let mut headers = Vec::new();
    push_nosniff_header(&mut headers);
    if let Some(h) = make_header(b"Accept-Ranges", "bytes") {
        headers.push(h);
    }
    let safe_ct = sanitize_upstream_content_type(content_type);
    if let Some(h) = make_header(b"Content-Type", &safe_ct) {
        headers.push(h);
    }

    let status = if has_range_header {
        if let Some(h) = make_header(
            b"Content-Range",
            &format!("bytes {}-{}/{}", req_start, actual_end, total),
        ) {
            headers.push(h);
        }
        StatusCode(206)
    } else {
        StatusCode(200)
    };

    let resp = Response::new(status, headers, reader, Some(len_usize), None)
        .with_chunked_threshold(usize::MAX);
    let _ = request.respond(resp);
}

struct UnboundedStreamReader {
    state: Arc<RangeProxyState>,
    resp: Option<reqwest::Response>,
    leftover: Vec<u8>,
    leftover_pos: usize,
    consecutive_empty_chunks: usize,
}

impl UnboundedStreamReader {
    fn new(state: Arc<RangeProxyState>, resp: reqwest::Response) -> Self {
        Self {
            state,
            resp: Some(resp),
            leftover: Vec::new(),
            leftover_pos: 0,
            consecutive_empty_chunks: 0,
        }
    }
}

fn record_empty_chunk(consecutive_empty_chunks: &mut usize) -> io::Result<()> {
    *consecutive_empty_chunks = consecutive_empty_chunks.saturating_add(1);
    if *consecutive_empty_chunks >= MAX_CONSECUTIVE_EMPTY_CHUNKS {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "Upstream stream sent too many consecutive empty chunks",
        ));
    }
    Ok(())
}

impl Read for UnboundedStreamReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if self.leftover_pos < self.leftover.len() {
            let avail = self.leftover.len() - self.leftover_pos;
            let to_copy = avail.min(buf.len());
            buf[..to_copy]
                .copy_from_slice(&self.leftover[self.leftover_pos..self.leftover_pos + to_copy]);
            self.leftover_pos += to_copy;
            return Ok(to_copy);
        }
        let Some(ref mut resp) = self.resp else {
            return Ok(0);
        };
        loop {
            match self.state.runtime.block_on(async { resp.chunk().await }) {
                Ok(Some(bytes)) => {
                    if bytes.is_empty() {
                        if let Err(err) = record_empty_chunk(&mut self.consecutive_empty_chunks) {
                            self.resp = None;
                            return Err(err);
                        }
                        continue;
                    }
                    self.consecutive_empty_chunks = 0;
                    let to_copy = bytes.len().min(buf.len());
                    buf[..to_copy].copy_from_slice(&bytes[..to_copy]);
                    if to_copy < bytes.len() {
                        self.leftover.clear();
                        self.leftover.extend_from_slice(&bytes[to_copy..]);
                        self.leftover_pos = 0;
                    }
                    return Ok(to_copy);
                }
                Ok(None) => {
                    self.resp = None;
                    return Ok(0);
                }
                Err(e) => {
                    self.resp = None;
                    return Err(io::Error::other(e.to_string()));
                }
            }
        }
    }
}

struct ChunkedRangeReader {
    state: Arc<RangeProxyState>,
    target: Arc<ProxyTarget>,
    current_resp: Option<reqwest::Response>,
    leftover: Vec<u8>,
    leftover_pos: usize,
    next_offset: u64,
    end_inclusive: u64,
    current_chunk_end_inclusive: u64,
    expected_total: Option<u64>,
    single_200_mode: bool,
    skip_bytes: u64,
    retries_for_current_pos: u8,
    total_retries: usize,
    bytes_since_last_retry: u64,
    consecutive_empty_chunks: usize,
}

impl ChunkedRangeReader {
    #[allow(clippy::too_many_arguments)]
    fn new(
        state: Arc<RangeProxyState>,
        target: Arc<ProxyTarget>,
        initial_resp: reqwest::Response,
        start_offset: u64,
        end_inclusive: u64,
        current_chunk_end_inclusive: u64,
        expected_total: Option<u64>,
        single_200_mode: bool,
        skip_bytes: u64,
    ) -> Self {
        Self {
            state,
            target,
            current_resp: Some(initial_resp),
            leftover: Vec::new(),
            leftover_pos: 0,
            next_offset: start_offset,
            end_inclusive,
            current_chunk_end_inclusive,
            expected_total,
            single_200_mode,
            skip_bytes,
            retries_for_current_pos: 0,
            total_retries: 0,
            bytes_since_last_retry: 0,
            consecutive_empty_chunks: 0,
        }
    }

    fn can_retry(&self) -> bool {
        self.retries_for_current_pos == 0 && self.total_retries < MAX_TOTAL_RANGE_RETRIES
    }

    fn record_retry(&mut self) {
        self.retries_for_current_pos = self.retries_for_current_pos.saturating_add(1);
        self.total_retries = self.total_retries.saturating_add(1);
        self.bytes_since_last_retry = 0;
        self.consecutive_empty_chunks = 0;
    }

    fn record_progress(&mut self, bytes: usize) {
        self.bytes_since_last_retry = self.bytes_since_last_retry.saturating_add(bytes as u64);
        if self.bytes_since_last_retry >= RETRY_RESET_PROGRESS_BYTES {
            self.retries_for_current_pos = 0;
        }
    }

    fn open_next_chunk(&mut self) -> io::Result<()> {
        let chunk_end = self
            .end_inclusive
            .min(self.next_offset.saturating_add(RANGE_CHUNK_SIZE_BYTES - 1));
        let resp = self
            .state
            .fetch_upstream_range(&self.target, self.next_offset, chunk_end)
            .map_err(io::Error::other)?;

        let status = resp.status();
        if status != reqwest::StatusCode::PARTIAL_CONTENT {
            if status == reqwest::StatusCode::OK && self.next_offset == 0 {
                self.single_200_mode = true;
                self.current_chunk_end_inclusive = self.end_inclusive;
                self.current_resp = Some(resp);
                return Ok(());
            }
            return Err(io::Error::other(format!(
                "Unexpected upstream status {} for range {}-{}",
                status, self.next_offset, chunk_end
            )));
        }

        let parsed_cr = resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_content_range);

        let Some(ContentRange::Bytes { start, end, total }) = parsed_cr else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "Upstream returned 206 without valid Content-Range for offset {}",
                    self.next_offset
                ),
            ));
        };

        let invalid_total = match (total, self.expected_total) {
            (Some(t), Some(expected)) => end >= t || t != expected,
            (Some(t), None) => end >= t,
            (None, Some(_)) => true,
            (None, None) => false,
        };

        if start != self.next_offset || invalid_total {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "Upstream returned mismatched 206 Content-Range {}-{}/{:?} (expected start {}, total {:?})",
                    start, end, total, self.next_offset, self.expected_total
                ),
            ));
        }

        self.current_chunk_end_inclusive = end.min(self.end_inclusive);
        self.current_resp = Some(resp);
        Ok(())
    }
}

impl Read for ChunkedRangeReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() || self.next_offset > self.end_inclusive {
            return Ok(0);
        }

        if self.leftover_pos < self.leftover.len() {
            let remaining_req =
                (self.end_inclusive - self.next_offset + 1).min(buf.len() as u64) as usize;
            let avail = self.leftover.len() - self.leftover_pos;
            let to_copy = avail.min(remaining_req);
            buf[..to_copy]
                .copy_from_slice(&self.leftover[self.leftover_pos..self.leftover_pos + to_copy]);
            self.leftover_pos += to_copy;
            self.next_offset += to_copy as u64;
            self.record_progress(to_copy);
            return Ok(to_copy);
        }

        loop {
            if self.next_offset > self.end_inclusive {
                return Ok(0);
            }

            if self.current_resp.is_none() {
                if self.single_200_mode {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        format!(
                            "Upstream 200 stream ended prematurely at offset {} (expected through {})",
                            self.next_offset, self.end_inclusive
                        ),
                    ));
                }
                if let Err(err) = self.open_next_chunk() {
                    if err.kind() != io::ErrorKind::InvalidData && self.can_retry() {
                        self.record_retry();
                        continue;
                    }
                    return Err(err);
                }
            }

            let chunk_res = {
                let resp = self
                    .current_resp
                    .as_mut()
                    .expect("current_resp initialized above");
                self.state.runtime.block_on(async { resp.chunk().await })
            };

            match chunk_res {
                Ok(Some(bytes)) => {
                    if bytes.is_empty() {
                        if let Err(err) = record_empty_chunk(&mut self.consecutive_empty_chunks) {
                            self.current_resp = None;
                            return Err(err);
                        }
                        continue;
                    }
                    self.consecutive_empty_chunks = 0;
                    let mut slice: &[u8] = &bytes;
                    if self.skip_bytes > 0 {
                        let skip = (slice.len() as u64).min(self.skip_bytes) as usize;
                        slice = &slice[skip..];
                        self.skip_bytes -= skip as u64;
                        if slice.is_empty() {
                            continue;
                        }
                    }

                    let remaining_req = self.end_inclusive - self.next_offset + 1;
                    let to_copy = (slice.len() as u64)
                        .min(buf.len() as u64)
                        .min(remaining_req) as usize;
                    buf[..to_copy].copy_from_slice(&slice[..to_copy]);

                    if to_copy < slice.len() && (to_copy as u64) < remaining_req {
                        self.leftover.clear();
                        self.leftover.extend_from_slice(&slice[to_copy..]);
                        self.leftover_pos = 0;
                    }

                    self.next_offset += to_copy as u64;
                    self.record_progress(to_copy);
                    return Ok(to_copy);
                }
                Ok(None) => {
                    self.current_resp = None;
                    if self.next_offset > self.end_inclusive {
                        return Ok(0);
                    }
                    // If the current bounded chunk finished cleanly, open the next bounded chunk
                    if !self.single_200_mode && self.next_offset > self.current_chunk_end_inclusive
                    {
                        self.retries_for_current_pos = 0;
                        continue;
                    }
                    // Otherwise upstream ended prematurely mid-chunk
                    if !self.single_200_mode && self.can_retry() {
                        self.record_retry();
                        continue;
                    }
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        format!(
                            "Upstream stream ended prematurely at offset {} (expected through {})",
                            self.next_offset, self.end_inclusive
                        ),
                    ));
                }
                Err(e) => {
                    self.current_resp = None;
                    if !self.single_200_mode && self.can_retry() {
                        self.record_retry();
                        continue;
                    }
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        format!(
                            "Upstream stream read error at offset {}: {}",
                            self.next_offset, e
                        ),
                    ));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::{Shutdown, TcpListener};

    fn make_deterministic_payload(size: usize) -> Vec<u8> {
        let mut data = Vec::with_capacity(size);
        for i in 0..size {
            data.push(((i.wrapping_mul(31).wrapping_add(i >> 8)) & 0xff) as u8);
        }
        data
    }

    struct MockUpstream {
        base_url: String,
        recorded_ranges: Arc<Mutex<Vec<String>>>,
        recorded_user_agents: Arc<Mutex<Vec<String>>>,
        initial_status_queue: Arc<Mutex<VecDeque<u16>>>,
        shutdown: Arc<AtomicBool>,
    }

    impl Drop for MockUpstream {
        fn drop(&mut self) {
            self.shutdown.store(true, Ordering::Relaxed);
        }
    }

    fn spawn_mock_upstream(
        payload: Arc<Vec<u8>>,
        truncate_first_mid_chunk: bool,
        always_truncate_mid_chunk: bool,
    ) -> MockUpstream {
        spawn_mock_upstream_with_statuses(
            payload,
            truncate_first_mid_chunk,
            always_truncate_mid_chunk,
            Vec::new(),
        )
    }

    fn spawn_mock_upstream_with_statuses(
        payload: Arc<Vec<u8>>,
        truncate_first_mid_chunk: bool,
        always_truncate_mid_chunk: bool,
        initial_statuses: Vec<u16>,
    ) -> MockUpstream {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock upstream");
        let port = listener.local_addr().unwrap().port();
        let recorded_ranges = Arc::new(Mutex::new(Vec::new()));
        let recorded_user_agents = Arc::new(Mutex::new(Vec::new()));
        let initial_status_queue = Arc::new(Mutex::new(VecDeque::from(initial_statuses)));
        let shutdown = Arc::new(AtomicBool::new(false));

        let ranges_ref = Arc::clone(&recorded_ranges);
        let ua_ref = Arc::clone(&recorded_user_agents);
        let status_queue_ref = Arc::clone(&initial_status_queue);
        let shutdown_ref = Arc::clone(&shutdown);
        let did_truncate_once = Arc::new(AtomicBool::new(false));

        std::thread::spawn(move || {
            for stream_res in listener.incoming() {
                if shutdown_ref.load(Ordering::Relaxed) {
                    break;
                }
                let Ok(stream) = stream_res else {
                    break;
                };
                let payload = Arc::clone(&payload);
                let ranges_ref = Arc::clone(&ranges_ref);
                let ua_ref = Arc::clone(&ua_ref);
                let status_queue_ref = Arc::clone(&status_queue_ref);
                let did_truncate_once = Arc::clone(&did_truncate_once);
                let shutdown_ref = Arc::clone(&shutdown_ref);

                std::thread::spawn(move || {
                    let Ok(mut writer) = stream.try_clone() else {
                        return;
                    };
                    let mut reader = BufReader::new(stream);

                    while !shutdown_ref.load(Ordering::Relaxed) {
                        let mut req_line = String::new();
                        match reader.read_line(&mut req_line) {
                            Ok(0) | Err(_) => break,
                            Ok(_) => {}
                        }

                        let mut range_hdr: Option<String> = None;
                        let mut ua_hdr: Option<String> = None;
                        loop {
                            let mut line = String::new();
                            match reader.read_line(&mut line) {
                                Ok(0) | Err(_) => return,
                                Ok(_) => {}
                            }
                            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                            if trimmed.is_empty() {
                                break;
                            }
                            if let Some((name, val)) = trimmed.split_once(':') {
                                if name.trim().eq_ignore_ascii_case("Range") {
                                    range_hdr = Some(val.trim().to_string());
                                } else if name.trim().eq_ignore_ascii_case("User-Agent") {
                                    ua_hdr = Some(val.trim().to_string());
                                }
                            }
                        }

                        if let Some(u) = ua_hdr {
                            ua_ref.lock().unwrap().push(u);
                        }

                        if let Some(ref r) = range_hdr {
                            ranges_ref.lock().unwrap().push(r.clone());
                        } else {
                            ranges_ref.lock().unwrap().push("NONE".to_string());
                        }

                        if let Some(code) = status_queue_ref.lock().unwrap().pop_front() {
                            let reason = match code {
                                403 => "Forbidden",
                                503 => "Service Unavailable",
                                _ => "Error",
                            };
                            let body = format!("Mock status {}", code);
                            let hdr = format!(
                                "HTTP/1.1 {} {}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{}",
                                code,
                                reason,
                                body.len(),
                                body
                            );
                            if writer.write_all(hdr.as_bytes()).is_err() || writer.flush().is_err()
                            {
                                break;
                            }
                            continue;
                        }

                        let Some(range_str) = range_hdr else {
                            let hdr = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                                payload.len()
                            );
                            if writer.write_all(hdr.as_bytes()).is_err()
                                || writer.write_all(&payload).is_err()
                                || writer.flush().is_err()
                            {
                                break;
                            }
                            continue;
                        };

                        let (start, end_opt) =
                            parse_range_header(&range_str).expect("valid range header");
                        let total = payload.len() as u64;
                        if start >= total {
                            let hdr = format!(
                                "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{}\r\nContent-Length: 0\r\n\r\n",
                                total
                            );
                            let _ = writer.write_all(hdr.as_bytes());
                            let _ = writer.flush();
                            continue;
                        }

                        let end = end_opt.map(|e| e.min(total - 1)).unwrap_or(total - 1);
                        let slice = &payload[start as usize..=end as usize];

                        let did_first = did_truncate_once.swap(true, Ordering::SeqCst);
                        let should_truncate =
                            (truncate_first_mid_chunk && !did_first) || always_truncate_mid_chunk;

                        if should_truncate && slice.len() > 1024 {
                            let send_bytes = if always_truncate_mid_chunk && did_first {
                                0
                            } else {
                                512
                            };
                            let hdr = format!(
                                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                start,
                                end,
                                total,
                                slice.len()
                            );
                            let _ = writer.write_all(hdr.as_bytes());
                            if send_bytes > 0 {
                                let _ = writer.write_all(&slice[..send_bytes]);
                            }
                            let _ = writer.flush();
                            let _ = writer.shutdown(Shutdown::Both);
                            break;
                        }

                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                            start,
                            end,
                            total,
                            slice.len()
                        );
                        if writer.write_all(hdr.as_bytes()).is_err()
                            || writer.write_all(slice).is_err()
                            || writer.flush().is_err()
                        {
                            break;
                        }
                    }
                });
            }
        });

        MockUpstream {
            base_url: format!("http://127.0.0.1:{}/videoplayback?itag=137", port),
            recorded_ranges,
            recorded_user_agents,
            initial_status_queue,
            shutdown,
        }
    }

    fn assert_all_upstream_ranges_bounded(ranges: &[String]) {
        assert!(!ranges.is_empty(), "expected at least one upstream request");
        for r in ranges {
            assert_ne!(r, "NONE", "upstream received request without Range header");
            let (start, end_opt) = parse_range_header(r)
                .unwrap_or_else(|_| panic!("invalid upstream Range header: {}", r));
            let end = end_opt.unwrap_or_else(|| {
                panic!(
                    "upstream received open-ended Range header '{}', expected bounded range",
                    r
                )
            });
            let span = end - start + 1;
            assert!(
                span <= RANGE_CHUNK_SIZE_BYTES,
                "upstream Range '{}' span {} exceeds RANGE_CHUNK_SIZE_BYTES ({})",
                r,
                span,
                RANGE_CHUNK_SIZE_BYTES
            );
        }
    }

    #[test]
    fn test_is_allowed_proxy_url() {
        assert!(is_allowed_proxy_url(
            "https://rr4---sn-jpgjax-q5je7.googlevideo.com/videoplayback?itag=137"
        )
        .is_ok());
        assert!(is_allowed_proxy_url("https://googlevideo.com/videoplayback").is_ok());
        assert!(is_allowed_proxy_url("https://RR1.GOOGLEVIDEO.COM:443/videoplayback").is_ok());

        // Reject http://, userinfo credentials, non-443 ports, and non-googlevideo hosts
        assert!(is_allowed_proxy_url("http://RR1.GOOGLEVIDEO.COM/videoplayback").is_err());
        assert!(is_allowed_proxy_url("https://user@rr1.googlevideo.com/videoplayback").is_err());
        assert!(
            is_allowed_proxy_url("https://user:pass@rr1.googlevideo.com/videoplayback").is_err()
        );
        assert!(is_allowed_proxy_url("https://rr1.googlevideo.com:8443/videoplayback").is_err());
        assert!(is_allowed_proxy_url("https://rr1.googlevideo.com:80/videoplayback").is_err());
        assert!(is_allowed_proxy_url("http://localhost:8080/stream").is_err());
        assert!(is_allowed_proxy_url("http://127.0.0.1:6800/jsonrpc").is_err());
        assert!(is_allowed_proxy_url("https://example.com/file.mp4").is_err());
        assert!(is_allowed_proxy_url("https://googlevideo.com.evil.com/video").is_err());
        assert!(is_allowed_proxy_url("https://evilgooglevideo.com/video").is_err());
        assert!(is_allowed_proxy_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn test_splits_open_ended_range_into_9mib_chunks_and_streams_exact_20mib() {
        let total_size = 20 * 1024 * 1024; // 20 MiB -> 9 + 9 + 2 MiB
        let payload = Arc::new(make_deterministic_payload(total_size));
        let upstream = spawn_mock_upstream(Arc::clone(&payload), false, false);

        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        let proxy_url = proxy
            .register_target_for_test(
                upstream.base_url.clone(),
                vec!["User-Agent: PDM-Test/1.0".to_string()],
            )
            .expect("register test target");

        let client = reqwest::Client::new();
        let (status, content_range, content_length, accept_ranges, body) =
            proxy.runtime.block_on(async {
                let resp = client
                    .get(&proxy_url)
                    .header("Range", "bytes=0-")
                    .send()
                    .await
                    .expect("proxy GET failed");
                let status = resp.status();
                let cr = resp
                    .headers()
                    .get("content-range")
                    .map(|v| v.to_str().unwrap().to_string());
                let cl = resp
                    .headers()
                    .get("content-length")
                    .map(|v| v.to_str().unwrap().to_string());
                let ar = resp
                    .headers()
                    .get("accept-ranges")
                    .map(|v| v.to_str().unwrap().to_string());
                let bytes = resp.bytes().await.expect("read proxy body");
                (status, cr, cl, ar, bytes)
            });

        assert_eq!(status, reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(content_range.as_deref(), Some("bytes 0-20971519/20971520"));
        assert_eq!(content_length.as_deref(), Some("20971520"));
        assert_eq!(accept_ranges.as_deref(), Some("bytes"));
        assert_eq!(body.len(), total_size);
        assert_eq!(body.as_ref(), payload.as_slice());

        let recorded = upstream.recorded_ranges.lock().unwrap().clone();
        assert_all_upstream_ranges_bounded(&recorded);
        assert_eq!(
            recorded,
            vec![
                "bytes=0-9437183",
                "bytes=9437184-18874367",
                "bytes=18874368-20971519"
            ]
        );
        let uas = upstream.recorded_user_agents.lock().unwrap();
        assert!(uas.iter().all(|u| u == "PDM-Test/1.0"));
    }

    #[test]
    fn test_splits_offset_open_ended_range_cleanly() {
        let total_size = 20 * 1024 * 1024;
        let payload = Arc::new(make_deterministic_payload(total_size));
        let upstream = spawn_mock_upstream(Arc::clone(&payload), false, false);

        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        let proxy_url = proxy
            .register_target_for_test(upstream.base_url.clone(), vec![])
            .expect("register test target");

        let offset: usize = 10_000_000;
        let client = reqwest::Client::new();
        let (status, content_range, body) = proxy.runtime.block_on(async {
            let resp = client
                .get(&proxy_url)
                .header("Range", format!("bytes={}-", offset))
                .send()
                .await
                .expect("proxy offset GET failed");
            let status = resp.status();
            let cr = resp
                .headers()
                .get("content-range")
                .map(|v| v.to_str().unwrap().to_string());
            let bytes = resp.bytes().await.expect("read proxy offset body");
            (status, cr, bytes)
        });

        assert_eq!(status, reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            content_range.as_deref(),
            Some("bytes 10000000-20971519/20971520")
        );
        assert_eq!(body.as_ref(), &payload[offset..]);

        let recorded = upstream.recorded_ranges.lock().unwrap().clone();
        assert_all_upstream_ranges_bounded(&recorded);
        assert_eq!(
            recorded,
            vec!["bytes=10000000-19437183", "bytes=19437184-20971519"]
        );
    }

    #[test]
    fn test_head_request_and_origin_csrf_rejection() {
        let total_size = 12 * 1024 * 1024;
        let payload = Arc::new(make_deterministic_payload(total_size));
        let upstream = spawn_mock_upstream(Arc::clone(&payload), false, false);

        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        let proxy_url = proxy
            .register_target_for_test(upstream.base_url.clone(), vec![])
            .expect("register test target");

        let client = reqwest::Client::new();
        let (
            head_status,
            head_cl,
            head_ar,
            origin_status,
            bad_method_status,
            not_found_status,
            bad_range_status,
        ) = proxy.runtime.block_on(async {
            let head = client.head(&proxy_url).send().await.expect("HEAD failed");
            let head_status = head.status();
            let head_cl = head
                .headers()
                .get("content-length")
                .map(|v| v.to_str().unwrap().to_string());
            let head_ar = head
                .headers()
                .get("accept-ranges")
                .map(|v| v.to_str().unwrap().to_string());

            let origin_resp = client
                .get(&proxy_url)
                .header("Origin", "https://evil.example")
                .send()
                .await
                .expect("Origin GET failed");

            let post_resp = client.post(&proxy_url).send().await.expect("POST failed");

            let nf_resp = client
                .get(format!(
                    "http://127.0.0.1:{}/stream/does-not-exist",
                    proxy.port()
                ))
                .send()
                .await
                .expect("404 GET failed");

            let br_resp = client
                .get(&proxy_url)
                .header("Range", "bytes=99999999-")
                .send()
                .await
                .expect("416 GET failed");

            (
                head_status,
                head_cl,
                head_ar,
                origin_resp.status(),
                post_resp.status(),
                nf_resp.status(),
                br_resp.status(),
            )
        });

        assert_eq!(head_status, reqwest::StatusCode::OK);
        assert_eq!(head_cl.as_deref(), Some("12582912"));
        assert_eq!(head_ar.as_deref(), Some("bytes"));
        assert_eq!(origin_status, reqwest::StatusCode::FORBIDDEN);
        assert_eq!(bad_method_status, reqwest::StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(not_found_status, reqwest::StatusCode::NOT_FOUND);
        assert_eq!(bad_range_status, reqwest::StatusCode::RANGE_NOT_SATISFIABLE);

        let recorded = upstream.recorded_ranges.lock().unwrap().clone();
        assert_all_upstream_ranges_bounded(&recorded);
        assert_eq!(recorded, vec!["bytes=0-0"]);
    }

    #[test]
    fn test_max_proxy_targets_eviction_and_deduplication() {
        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");

        let first_url = proxy
            .register_target(
                "https://rr1---sn-test.googlevideo.com/videoplayback?id=0".to_string(),
                vec!["User-Agent: Test".to_string()],
            )
            .expect("register first");

        // Registering exact same (url, headers) deduplicates to the exact same proxy URL
        let dup_url = proxy
            .register_target(
                "https://rr1---sn-test.googlevideo.com/videoplayback?id=0".to_string(),
                vec!["User-Agent: Test".to_string()],
            )
            .expect("dedup first");
        assert_eq!(first_url, dup_url);

        // Fill up to MAX_PROXY_TARGETS + 1 distinct targets to trigger eviction of id=0
        let mut last_url = String::new();
        for i in 1..=MAX_PROXY_TARGETS {
            last_url = proxy
                .register_target(
                    format!(
                        "https://rr1---sn-test.googlevideo.com/videoplayback?id={}",
                        i
                    ),
                    vec![],
                )
                .expect("register target");
        }

        assert_eq!(proxy.targets.lock().unwrap().len(), MAX_PROXY_TARGETS);

        let first_token = first_url.rsplit('/').next().unwrap();
        let last_token = last_url.rsplit('/').next().unwrap();
        assert!(
            proxy.get_target(first_token).is_none(),
            "oldest target should have been evicted"
        );
        assert!(
            proxy.get_target(last_token).is_some(),
            "newest target should remain registered"
        );

        // Registering id=0 again must now issue a fresh token since it was evicted
        let re_registered = proxy
            .register_target(
                "https://rr1---sn-test.googlevideo.com/videoplayback?id=0".to_string(),
                vec!["User-Agent: Test".to_string()],
            )
            .expect("re-register evicted");
        assert_ne!(re_registered, first_url);
    }

    #[test]
    fn test_premature_truncation_retries_once_and_recovers() {
        let total_size = 10 * 1024 * 1024;
        let payload = Arc::new(make_deterministic_payload(total_size));
        let upstream = spawn_mock_upstream(Arc::clone(&payload), true, false);

        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        let proxy_url = proxy
            .register_target_for_test(upstream.base_url.clone(), vec![])
            .expect("register test target");

        let client = reqwest::Client::new();
        let body = proxy.runtime.block_on(async {
            let resp = client
                .get(&proxy_url)
                .header("Range", "bytes=0-")
                .send()
                .await
                .expect("GET failed");
            assert_eq!(resp.status(), reqwest::StatusCode::PARTIAL_CONTENT);
            resp.bytes().await.expect("read recovered body")
        });

        assert_eq!(body.len(), total_size);
        assert_eq!(body.as_ref(), payload.as_slice());

        let recorded = upstream.recorded_ranges.lock().unwrap().clone();
        assert_all_upstream_ranges_bounded(&recorded);
        // Should show initial 0-9437183, retry from 512-9437183, and second chunk 9437184-10485759
        assert_eq!(
            recorded,
            vec![
                "bytes=0-9437183",
                "bytes=512-9437695",
                "bytes=9437696-10485759",
            ]
        );
    }

    #[test]
    fn test_repeated_truncation_does_not_silently_succeed() {
        let total_size = 100 * 1024;
        let payload = Arc::new(make_deterministic_payload(total_size));
        let upstream = spawn_mock_upstream(Arc::clone(&payload), false, true);

        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        let proxy_url = proxy
            .register_target_for_test(upstream.base_url.clone(), vec![])
            .expect("register test target");

        let (status, content_range_res) = proxy.runtime.block_on(async {
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(3))
                .build()
                .expect("build client");
            let resp = client
                .get(&proxy_url)
                .header("Range", "bytes=0-")
                .header("Connection", "close")
                .send()
                .await
                .expect("GET header failed");
            let status = resp.status();
            let bytes_res = resp.bytes().await;
            (status, bytes_res)
        });

        assert_eq!(status, reqwest::StatusCode::PARTIAL_CONTENT);
        // Because Content-Length was 102400 and the proxy aborted on UnexpectedEof,
        // reqwest must return an error instead of silently returning truncated bytes.
        assert!(
            content_range_res.is_err(),
            "expected error on unrecoverable upstream truncation"
        );
    }

    #[test]
    fn test_parse_range_header_handles_non_ascii_safely() {
        assert_eq!(parse_range_header("bytes=0-"), Ok((0, None)));
        assert_eq!(parse_range_header("BYTES=10-20"), Ok((10, Some(20))));
        // Multi-byte UTF-8 where byte index 6 falls inside a codepoint must return Err(()) instead of panicking
        assert_eq!(parse_range_header("🔥🔥"), Err(()));
        assert_eq!(parse_range_header("bytes🔥=0-"), Err(()));
        assert_eq!(parse_range_header("bytes=10-5"), Err(()));
        assert_eq!(parse_range_header("bytes=-500"), Err(()));
    }

    #[test]
    fn test_strips_accept_encoding_while_forwarding_user_agent() {
        let sanitized = validate_and_sanitize_forwarded_headers(&[
            "Accept-Encoding: gzip, deflate, br".to_string(),
            "accept-encoding: zstd".to_string(),
            "Range: bytes=0-100".to_string(),
            "Host: evil.example".to_string(),
            "User-Agent: PDM-Agent/2.0".to_string(),
            "Referer: https://www.youtube.com/".to_string(),
        ])
        .expect("valid headers");
        let pairs: Vec<(String, String)> = sanitized
            .iter()
            .map(|(n, v)| (n.as_str().to_string(), v.to_str().unwrap().to_string()))
            .collect();
        assert_eq!(
            pairs,
            vec![
                ("user-agent".to_string(), "PDM-Agent/2.0".to_string()),
                (
                    "referer".to_string(),
                    "https://www.youtube.com/".to_string()
                ),
            ]
        );

        let payload = Arc::new(make_deterministic_payload(4096));
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind header probe server");
        let port = listener.local_addr().unwrap().port();
        let captured_headers = Arc::new(Mutex::new(Vec::<String>::new()));
        let captured_ref = Arc::clone(&captured_headers);

        std::thread::spawn(move || {
            if let Ok((stream, _)) = listener.accept() {
                let mut writer = stream.try_clone().unwrap();
                let mut reader = BufReader::new(stream);
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        break;
                    }
                    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                    if trimmed.is_empty() {
                        break;
                    }
                    captured_ref.lock().unwrap().push(trimmed.to_string());
                }
                let hdr = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload.len() - 1,
                    payload.len(),
                    payload.len()
                );
                let _ = writer.write_all(hdr.as_bytes());
                let _ = writer.write_all(&payload);
                let _ = writer.flush();
            }
        });

        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        let proxy_url = proxy
            .register_target_for_test(
                format!("http://127.0.0.1:{}/videoplayback", port),
                vec![
                    "Accept-Encoding: gzip, br".to_string(),
                    "User-Agent: PDM-Agent/2.0".to_string(),
                ],
            )
            .expect("register");

        let body = proxy.runtime.block_on(async {
            reqwest::Client::new()
                .get(&proxy_url)
                .header("Range", "bytes=0-")
                .send()
                .await
                .expect("GET")
                .bytes()
                .await
                .expect("bytes")
        });
        assert_eq!(body.len(), 4096);

        let hdrs = captured_headers.lock().unwrap();
        assert!(hdrs
            .iter()
            .any(|h| h.eq_ignore_ascii_case("user-agent: PDM-Agent/2.0")));
        assert!(!hdrs
            .iter()
            .any(|h| h.to_ascii_lowercase().starts_with("accept-encoding:")));
    }

    #[test]
    fn test_ssrf_redirect_blocked_for_disallowed_hosts_and_allowed_for_permitted_target() {
        use std::sync::atomic::AtomicUsize;

        // Disallowed target server (must never be hit by proxy redirects)
        let secret_listener = TcpListener::bind("127.0.0.1:0").expect("bind secret server");
        let secret_port = secret_listener.local_addr().unwrap().port();
        let secret_hits = Arc::new(AtomicUsize::new(0));
        let secret_hits_ref = Arc::clone(&secret_hits);
        std::thread::spawn(move || {
            for stream in secret_listener.incoming().flatten() {
                secret_hits_ref.fetch_add(1, Ordering::SeqCst);
                let mut s = stream;
                let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nSECRET");
            }
        });

        // Explicitly permitted mock target server for positive redirect test
        let allowed_payload = make_deterministic_payload(1024);
        let allowed_listener = TcpListener::bind("127.0.0.1:0").expect("bind allowed server");
        let allowed_port = allowed_listener.local_addr().unwrap().port();
        let allowed_payload_clone = allowed_payload.clone();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = allowed_listener.accept() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        break;
                    }
                    if line.trim_end_matches(&['\r', '\n'][..]).is_empty() {
                        break;
                    }
                }
                let hdr = "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-1023/1024\r\nContent-Length: 1024\r\nConnection: close\r\n\r\n".to_string();
                let _ = stream.write_all(hdr.as_bytes());
                let _ = stream.write_all(&allowed_payload_clone);
            }
        });

        // Redirector upstream server
        let redir_listener = TcpListener::bind("127.0.0.1:0").expect("bind redir server");
        let redir_port = redir_listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for stream in redir_listener.incoming().flatten() {
                let mut writer = stream.try_clone().unwrap();
                let mut reader = BufReader::new(stream);
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
                    continue;
                }
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        break;
                    }
                    if line.trim_end_matches(&['\r', '\n'][..]).is_empty() {
                        break;
                    }
                }
                let location = if req_line.contains("/to-secret") {
                    format!("http://127.0.0.1:{}/secret", secret_port)
                } else if req_line.contains("/to-metadata") {
                    "http://169.254.169.254/latest/meta-data".to_string()
                } else {
                    format!("http://127.0.0.1:{}/videoplayback", allowed_port)
                };
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nLocation: {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    location
                );
                let _ = writer.write_all(resp.as_bytes());
            }
        });

        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        proxy.allow_test_redirect_origin(&format!("127.0.0.1:{}", allowed_port));

        let secret_proxy_url = proxy
            .register_target_for_test(format!("http://127.0.0.1:{}/to-secret", redir_port), vec![])
            .expect("register secret redir");
        let meta_proxy_url = proxy
            .register_target_for_test(
                format!("http://127.0.0.1:{}/to-metadata", redir_port),
                vec![],
            )
            .expect("register metadata redir");
        let allowed_proxy_url = proxy
            .register_target_for_test(
                format!("http://127.0.0.1:{}/to-allowed", redir_port),
                vec![],
            )
            .expect("register allowed redir");

        let (secret_status, meta_status, allowed_status, allowed_body) =
            proxy.runtime.block_on(async {
                let client = reqwest::Client::new();
                let r1 = client
                    .get(&secret_proxy_url)
                    .header("Range", "bytes=0-")
                    .send()
                    .await
                    .expect("secret redir GET");
                let r2 = client
                    .get(&meta_proxy_url)
                    .header("Range", "bytes=0-")
                    .send()
                    .await
                    .expect("meta redir GET");
                let r3 = client
                    .get(&allowed_proxy_url)
                    .header("Range", "bytes=0-")
                    .send()
                    .await
                    .expect("allowed redir GET");
                let r3_status = r3.status();
                let r3_bytes = r3.bytes().await.expect("allowed redir bytes");
                (r1.status(), r2.status(), r3_status, r3_bytes)
            });

        assert_eq!(secret_status, reqwest::StatusCode::BAD_GATEWAY);
        assert_eq!(meta_status, reqwest::StatusCode::BAD_GATEWAY);
        assert_eq!(
            secret_hits.load(Ordering::SeqCst),
            0,
            "disallowed loopback target must never be contacted"
        );
        assert_eq!(allowed_status, reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(allowed_body.as_ref(), allowed_payload.as_slice());
    }

    #[test]
    fn test_subchunk_206_responses_stream_seamlessly_and_rejects_mismatched_start() {
        let total_size = 10 * 1024 * 1024; // 10 MiB
        let subchunk_cap: u64 = 4 * 1024 * 1024; // Upstream caps each 206 response at 4 MiB
        let payload = Arc::new(make_deterministic_payload(total_size));
        let recorded_ranges = Arc::new(Mutex::new(Vec::<String>::new()));

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind subchunk server");
        let port = listener.local_addr().unwrap().port();
        let payload_ref = Arc::clone(&payload);
        let ranges_ref = Arc::clone(&recorded_ranges);

        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let payload_ref = Arc::clone(&payload_ref);
                let ranges_ref = Arc::clone(&ranges_ref);
                std::thread::spawn(move || {
                    let mut writer = stream.try_clone().unwrap();
                    let mut reader = BufReader::new(stream);
                    loop {
                        let mut req_line = String::new();
                        if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
                            break;
                        }
                        let mut range_hdr = None;
                        loop {
                            let mut line = String::new();
                            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                                return;
                            }
                            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                            if trimmed.is_empty() {
                                break;
                            }
                            if let Some((n, v)) = trimmed.split_once(':') {
                                if n.trim().eq_ignore_ascii_case("Range") {
                                    range_hdr = Some(v.trim().to_string());
                                }
                            }
                        }
                        let Some(r) = range_hdr else { break };
                        ranges_ref.lock().unwrap().push(r.clone());
                        let (start, end_opt) = parse_range_header(&r).unwrap();

                        if req_line.contains("/bad-start") {
                            // Deliberately respond with mismatched start offset (start + 1)
                            let bad_hdr = format!(
                                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: 4\r\nConnection: close\r\n\r\ntest",
                                start + 1,
                                start + 4,
                                total_size
                            );
                            let _ = writer.write_all(bad_hdr.as_bytes());
                            break;
                        }

                        let req_end = end_opt.unwrap_or((total_size as u64) - 1);
                        let capped_end = req_end
                            .min(start + subchunk_cap - 1)
                            .min((total_size as u64) - 1);
                        let slice = &payload_ref[start as usize..=capped_end as usize];
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                            start,
                            capped_end,
                            total_size,
                            slice.len()
                        );
                        if writer.write_all(hdr.as_bytes()).is_err()
                            || writer.write_all(slice).is_err()
                            || writer.flush().is_err()
                        {
                            break;
                        }
                    }
                });
            }
        });

        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        let subchunk_url = proxy
            .register_target_for_test(format!("http://127.0.0.1:{}/subchunk", port), vec![])
            .expect("register subchunk");
        let bad_start_url = proxy
            .register_target_for_test(format!("http://127.0.0.1:{}/bad-start", port), vec![])
            .expect("register bad-start");

        let (body, bad_status) = proxy.runtime.block_on(async {
            let client = reqwest::Client::new();
            let resp = client
                .get(&subchunk_url)
                .header("Range", "bytes=0-")
                .send()
                .await
                .expect("subchunk GET");
            assert_eq!(resp.status(), reqwest::StatusCode::PARTIAL_CONTENT);
            let bytes = resp.bytes().await.expect("subchunk bytes");

            let bad = client
                .get(&bad_start_url)
                .header("Range", "bytes=0-")
                .send()
                .await
                .expect("bad-start GET");
            (bytes, bad.status())
        });

        assert_eq!(body.len(), total_size);
        assert_eq!(body.as_ref(), payload.as_slice());
        assert_eq!(bad_status, reqwest::StatusCode::BAD_GATEWAY);

        let ranges = recorded_ranges.lock().unwrap().clone();
        // Verify proxy requested 9 MiB slices, and cleanly advanced from 4 MiB -> 8 MiB -> 10 MiB without retrying
        assert_eq!(
            ranges[..3],
            [
                "bytes=0-9437183".to_string(),
                "bytes=4194304-10485759".to_string(),
                "bytes=8388608-10485759".to_string(),
            ]
        );
    }

    #[test]
    fn test_initial_403_retries_recover_transparently_on_get() {
        let payload = Arc::new(make_deterministic_payload(512 * 1024));
        let upstream =
            spawn_mock_upstream_with_statuses(Arc::clone(&payload), false, false, vec![403, 403]);

        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        proxy.set_retry_delays_for_test(vec![Duration::from_millis(10), Duration::from_millis(20)]);
        let proxy_url = proxy
            .register_target_for_test(upstream.base_url.clone(), vec![])
            .expect("register target");

        let (status, body) = proxy.runtime.block_on(async {
            let client = reqwest::Client::new();
            let resp = client.get(&proxy_url).send().await.expect("GET proxy");
            let status = resp.status();
            let bytes = resp.bytes().await.expect("GET bytes");
            (status, bytes)
        });

        assert_eq!(status, reqwest::StatusCode::OK);
        assert_eq!(body.as_ref(), payload.as_slice());
        assert_eq!(upstream.recorded_ranges.lock().unwrap().len(), 3);
    }

    #[test]
    fn test_initial_503_recovers_transparently_on_head_and_get() {
        let payload = Arc::new(make_deterministic_payload(256 * 1024));
        let head_upstream =
            spawn_mock_upstream_with_statuses(Arc::clone(&payload), false, false, vec![503]);
        let get_upstream =
            spawn_mock_upstream_with_statuses(Arc::clone(&payload), false, false, vec![503]);

        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        proxy.set_retry_delays_for_test(vec![Duration::from_millis(10), Duration::from_millis(20)]);
        let head_proxy_url = proxy
            .register_target_for_test(head_upstream.base_url.clone(), vec![])
            .expect("register head target");
        let get_proxy_url = proxy
            .register_target_for_test(get_upstream.base_url.clone(), vec![])
            .expect("register get target");

        let (head_status, head_len, get_status, get_body) = proxy.runtime.block_on(async {
            let client = reqwest::Client::new();
            let head_resp = client
                .head(&head_proxy_url)
                .send()
                .await
                .expect("HEAD proxy");
            let head_status = head_resp.status();
            let head_len = head_resp
                .headers()
                .get("content-length")
                .map(|v| v.to_str().unwrap().to_string());

            let get_resp = client
                .get(&get_proxy_url)
                .header("Range", "bytes=0-")
                .send()
                .await
                .expect("GET proxy");
            let get_status = get_resp.status();
            let get_bytes = get_resp.bytes().await.expect("GET bytes");
            (head_status, head_len, get_status, get_bytes)
        });

        assert_eq!(head_status, reqwest::StatusCode::OK);
        assert_eq!(
            head_len.as_deref(),
            Some(payload.len().to_string().as_str())
        );
        assert_eq!(head_upstream.recorded_ranges.lock().unwrap().len(), 2);

        assert_eq!(get_status, reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(get_body.as_ref(), payload.as_slice());
        assert_eq!(get_upstream.recorded_ranges.lock().unwrap().len(), 2);
    }

    #[test]
    fn test_persistent_403_and_post_success_403_do_not_exceed_retry_bounds() {
        let payload = Arc::new(make_deterministic_payload(128 * 1024));
        let persistent_upstream = spawn_mock_upstream_with_statuses(
            Arc::clone(&payload),
            false,
            false,
            vec![403, 403, 403],
        );
        let post_ok_upstream =
            spawn_mock_upstream_with_statuses(Arc::clone(&payload), false, false, Vec::new());

        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        proxy.set_retry_delays_for_test(vec![Duration::from_millis(10), Duration::from_millis(20)]);
        let persistent_url = proxy
            .register_target_for_test(persistent_upstream.base_url.clone(), vec![])
            .expect("register persistent target");
        let post_ok_url = proxy
            .register_target_for_test(post_ok_upstream.base_url.clone(), vec![])
            .expect("register post-ok target");

        let (persistent_status, initial_head_status, post_ok_get_status) =
            proxy.runtime.block_on(async {
                let client = reqwest::Client::new();
                let p_resp = client
                    .get(&persistent_url)
                    .send()
                    .await
                    .expect("persistent 403 GET");

                // First succeed via HEAD so metadata is cached and has_served_upstream_ok == true
                let ok_head = client
                    .head(&post_ok_url)
                    .send()
                    .await
                    .expect("initial ok HEAD");

                // Subsequent 403 on cached-meta GET must fail immediately with 1 upstream attempt
                post_ok_upstream
                    .initial_status_queue
                    .lock()
                    .unwrap()
                    .push_back(403);
                let after_ok_get = client
                    .get(&post_ok_url)
                    .header("Range", "bytes=0-")
                    .send()
                    .await
                    .expect("post-success 403 GET");

                (p_resp.status(), ok_head.status(), after_ok_get.status())
            });

        assert_eq!(persistent_status, reqwest::StatusCode::FORBIDDEN);
        assert_eq!(persistent_upstream.recorded_ranges.lock().unwrap().len(), 3);

        assert_eq!(initial_head_status, reqwest::StatusCode::OK);
        assert_eq!(post_ok_get_status, reqwest::StatusCode::FORBIDDEN);
        // 1 attempt for initial HEAD + 1 attempt for post-success GET (no initial retry)
        assert_eq!(post_ok_upstream.recorded_ranges.lock().unwrap().len(), 2);
    }

    #[test]
    fn test_public_ip_only_resolver_blocks_non_public_ips() {
        let non_public = [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.10",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "192.0.2.1",
            "198.18.0.1",
            "240.0.0.1",
            "::1",
            "::",
            "fe80::1",
            "fc00::1",
            "fd12:3456:789a::1",
            "ff02::1",
            "2001:db8::1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "::ffff:10.0.0.1",
        ];
        for s in non_public {
            let ip: IpAddr = s.parse().expect("valid test IP");
            assert!(
                !is_public_ip(ip),
                "expected non-public IP to be blocked: {}",
                s
            );
            assert!(
                filter_public_socket_addrs(s, vec![SocketAddr::new(ip, 443)]).is_err(),
                "expected filter_public_socket_addrs to reject {}",
                s
            );
        }

        // Mixed DNS answer containing a public IP and a loopback IP must fail closed
        let mixed = vec![
            SocketAddr::new("142.250.190.46".parse().unwrap(), 443),
            SocketAddr::new("127.0.0.1".parse().unwrap(), 443),
        ];
        assert!(filter_public_socket_addrs("rebind.example", mixed).is_err());

        // Pure public IPv4 / IPv6 addresses are permitted
        let public_ips = ["142.250.190.46", "8.8.8.8", "2606:4700:4700::1111"];
        for s in public_ips {
            let ip: IpAddr = s.parse().expect("valid public IP");
            assert!(is_public_ip(ip), "expected public IP to be allowed: {}", s);
            assert!(filter_public_socket_addrs(s, vec![SocketAddr::new(ip, 443)]).is_ok());
        }

        // Production RangeProxyState::start() enforces PublicIpOnlyResolver against localhost DNS
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind probe");
        let port = listener.local_addr().unwrap().port();
        let prod_proxy = RangeProxyState::start().expect("start prod proxy");

        // Direct resolver test for "localhost"
        let resolved_localhost = prod_proxy.runtime.block_on(async {
            use reqwest::dns::Resolve;
            PublicIpOnlyResolver
                .resolve("localhost".parse().unwrap())
                .await
        });
        assert!(
            resolved_localhost.is_err(),
            "PublicIpOnlyResolver must reject localhost"
        );

        let proxy_url = prod_proxy
            .register_target_for_test(format!("http://localhost:{}/videoplayback", port), vec![])
            .expect("register test target");
        let status = prod_proxy.runtime.block_on(async {
            reqwest::Client::new()
                .get(&proxy_url)
                .send()
                .await
                .expect("GET prod proxy")
                .status()
        });
        assert_eq!(status, reqwest::StatusCode::BAD_GATEWAY);
    }

    #[test]
    fn test_host_and_sec_fetch_site_csrf_and_mime_hardening() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind html upstream");
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut writer = stream.try_clone().unwrap();
                let mut reader = BufReader::new(stream);
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        break;
                    }
                    if line.trim_end_matches(&['\r', '\n'][..]).is_empty() {
                        break;
                    }
                }
                let body = b"<script>alert(1)</script>";
                let hdr = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-{}/{}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len() - 1,
                    body.len(),
                    body.len()
                );
                let _ = writer.write_all(hdr.as_bytes());
                let _ = writer.write_all(body);
                let _ = writer.flush();
            }
        });

        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        let proxy_url = proxy
            .register_target_for_test(format!("http://127.0.0.1:{}/videoplayback", port), vec![])
            .expect("register");

        let (bad_host_status, cross_site_status, same_origin_status, nosniff, ct) =
            proxy.runtime.block_on(async {
                let client = reqwest::Client::new();
                let bad_host = client
                    .get(&proxy_url)
                    .header("Host", "evil.example:80")
                    .send()
                    .await
                    .expect("bad Host GET");
                let cross_site = client
                    .get(&proxy_url)
                    .header("Sec-Fetch-Site", "cross-site")
                    .send()
                    .await
                    .expect("cross-site GET");
                let same_origin = client
                    .get(&proxy_url)
                    .header("Sec-Fetch-Site", "same-origin")
                    .header("Range", "bytes=0-")
                    .send()
                    .await
                    .expect("same-origin GET");
                let nosniff = same_origin
                    .headers()
                    .get("x-content-type-options")
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_string());
                let ct = same_origin
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_string());
                (
                    bad_host.status(),
                    cross_site.status(),
                    same_origin.status(),
                    nosniff,
                    ct,
                )
            });

        assert_eq!(bad_host_status, reqwest::StatusCode::FORBIDDEN);
        assert_eq!(cross_site_status, reqwest::StatusCode::FORBIDDEN);
        assert_eq!(same_origin_status, reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(nosniff.as_deref(), Some("nosniff"));
        assert_eq!(ct.as_deref(), Some("application/octet-stream"));
        assert_eq!(
            sanitize_upstream_content_type(Some("video/mp4; codecs=\"avc1.640028\"")),
            "video/mp4"
        );
        assert_eq!(
            sanitize_upstream_content_type(Some("image/svg+xml")),
            "application/octet-stream"
        );
    }

    #[test]
    fn test_forwarded_header_bounds_allowlist_and_control_chars() {
        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        let valid_url = "https://rr1---sn-test.googlevideo.com/videoplayback?id=bounds".to_string();

        // > MAX_FORWARDED_HEADERS rejected
        let too_many: Vec<String> = (0..=MAX_FORWARDED_HEADERS)
            .map(|i| format!("User-Agent: Agent-{}", i))
            .collect();
        assert!(proxy.register_target(valid_url.clone(), too_many).is_err());

        // > MAX_HEADER_LINE_BYTES rejected
        let oversized = vec![format!("User-Agent: {}", "a".repeat(MAX_HEADER_LINE_BYTES))];
        assert!(proxy.register_target(valid_url.clone(), oversized).is_err());

        // ASCII control chars rejected
        for bad in [
            "User-Agent: bad\r\nX-Injected: 1",
            "Cookie: a=1\0b=2",
            "Referer: https://youtube.com/\x7f",
            "User-Agent: tab\tval",
        ] {
            assert!(
                proxy
                    .register_target(valid_url.clone(), vec![bad.to_string()])
                    .is_err(),
                "expected control char rejection for {:?}",
                bad
            );
        }

        // Malformed header rejected
        assert!(proxy
            .register_target(valid_url.clone(), vec!["NoColonHere".to_string()])
            .is_err());
        assert!(proxy
            .register_target(valid_url.clone(), vec![": empty-name".to_string()])
            .is_err());

        // Allowlist keeps only permitted headers
        let sanitized = validate_and_sanitize_forwarded_headers(&[
            "User-Agent: PDM/1.0".to_string(),
            "Referer: https://www.youtube.com/".to_string(),
            "Cookie: k=v".to_string(),
            "Origin: https://www.youtube.com".to_string(),
            "Accept: */*".to_string(),
            "Accept-Language: en-US".to_string(),
            "Authorization: Bearer secret".to_string(),
            "X-Evil-Header: nope".to_string(),
        ])
        .expect("allowlist check");
        assert_eq!(sanitized.len(), 6);
        assert!(!sanitized
            .iter()
            .any(|(n, _)| n.as_str() == "authorization" || n.as_str() == "x-evil-header"));
    }

    #[test]
    fn test_coalesced_initial_retry_serializes_concurrent_connections() {
        let payload = Arc::new(make_deterministic_payload(256 * 1024));
        let upstream =
            spawn_mock_upstream_with_statuses(Arc::clone(&payload), false, false, vec![403, 503]);

        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        proxy.set_retry_delays_for_test(vec![Duration::from_millis(25), Duration::from_millis(25)]);
        let proxy_url = proxy
            .register_target_for_test(upstream.base_url.clone(), vec![])
            .expect("register target");

        let results = proxy.runtime.block_on(async {
            let client = reqwest::Client::new();
            let mut tasks = Vec::new();
            for _ in 0..6 {
                let c = client.clone();
                let u = proxy_url.clone();
                tasks.push(
                    tauri::async_runtime::TokioHandle::current().spawn(async move {
                        let resp = c.get(&u).header("Range", "bytes=0-").send().await.unwrap();
                        let status = resp.status();
                        let bytes = resp.bytes().await.unwrap();
                        (status, bytes)
                    }),
                );
            }
            let mut out = Vec::new();
            for t in tasks {
                out.push(t.await.unwrap());
            }
            out
        });

        for (status, bytes) in results {
            assert_eq!(status, reqwest::StatusCode::PARTIAL_CONTENT);
            assert_eq!(bytes.as_ref(), payload.as_slice());
        }
        // 2 initial failed probes + 1 successful coalesced probe + 5 parallel fast-path requests = 8 total
        // (Without coalescing, 6 concurrent callers would multiply initial retries up to 18 requests.)
        let total_upstream_requests = upstream.recorded_ranges.lock().unwrap().len();
        assert_eq!(total_upstream_requests, 8);
    }

    #[test]
    fn test_chunked_reader_rejects_mismatched_content_range_total_across_chunks() {
        let total_size = 10 * 1024 * 1024;
        let payload = Arc::new(make_deterministic_payload(total_size));
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mismatch server");
        let port = listener.local_addr().unwrap().port();
        let payload_ref = Arc::clone(&payload);

        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let payload_ref = Arc::clone(&payload_ref);
                std::thread::spawn(move || {
                    let mut writer = stream.try_clone().unwrap();
                    let mut reader = BufReader::new(stream);
                    loop {
                        let mut req_line = String::new();
                        if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
                            break;
                        }
                        let mut range_hdr = None;
                        loop {
                            let mut line = String::new();
                            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                                return;
                            }
                            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                            if trimmed.is_empty() {
                                break;
                            }
                            if let Some((n, v)) = trimmed.split_once(':') {
                                if n.trim().eq_ignore_ascii_case("Range") {
                                    range_hdr = Some(v.trim().to_string());
                                }
                            }
                        }
                        let Some(r) = range_hdr else { break };
                        let (start, end_opt) = parse_range_header(&r).unwrap();
                        let end = end_opt
                            .unwrap_or((total_size as u64) - 1)
                            .min((total_size as u64) - 1);
                        let slice = &payload_ref[start as usize..=end as usize];
                        // First chunk reports real total; subsequent chunk lies about total!
                        let reported_total = if start == 0 {
                            total_size
                        } else {
                            total_size * 2
                        };
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                            start,
                            end,
                            reported_total,
                            slice.len()
                        );
                        if writer.write_all(hdr.as_bytes()).is_err()
                            || writer.write_all(slice).is_err()
                            || writer.flush().is_err()
                        {
                            break;
                        }
                    }
                });
            }
        });

        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        let proxy_url = proxy
            .register_target_for_test(format!("http://127.0.0.1:{}/mismatch", port), vec![])
            .expect("register");

        let body_res = proxy.runtime.block_on(async {
            reqwest::Client::builder()
                .timeout(Duration::from_secs(3))
                .build()
                .expect("build client")
                .get(&proxy_url)
                .header("Range", "bytes=0-")
                .header("Connection", "close")
                .send()
                .await
                .expect("GET header")
                .bytes()
                .await
        });
        assert!(
            body_res.is_err(),
            "expected stream abort when second chunk Content-Range total mismatches"
        );
    }

    #[test]
    fn test_lru_eviction_preserves_recently_accessed_target() {
        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");

        let url0 = proxy
            .register_target(
                "https://rr1---sn-test.googlevideo.com/videoplayback?lru=0".to_string(),
                vec![],
            )
            .expect("register 0");
        let url1 = proxy
            .register_target(
                "https://rr1---sn-test.googlevideo.com/videoplayback?lru=1".to_string(),
                vec![],
            )
            .expect("register 1");

        for i in 2..MAX_PROXY_TARGETS {
            proxy
                .register_target(
                    format!(
                        "https://rr1---sn-test.googlevideo.com/videoplayback?lru={}",
                        i
                    ),
                    vec![],
                )
                .expect("register filler");
        }

        let token0 = url0.rsplit('/').next().unwrap();
        let token1 = url1.rsplit('/').next().unwrap();

        // Touch token0 so token1 becomes the least recently accessed entry
        assert!(proxy.get_target(token0).is_some());

        // Inserting one more target must evict token1, NOT token0
        proxy
            .register_target(
                "https://rr1---sn-test.googlevideo.com/videoplayback?lru=overflow".to_string(),
                vec![],
            )
            .expect("register overflow");

        assert!(
            proxy.get_target(token0).is_some(),
            "recently accessed target should be retained by LRU"
        );
        assert!(
            proxy.get_target(token1).is_none(),
            "least-recently-used target should be evicted"
        );
    }

    #[test]
    fn test_concurrency_limit_returns_503_when_saturated() {
        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        let target_url = proxy
            .register_target(
                "https://rr1---sn-test.googlevideo.com/videoplayback?busy=1".to_string(),
                vec![],
            )
            .expect("register");

        proxy
            .worker_pool
            .active_requests
            .store(MAX_CONCURRENT_PROXY_REQUESTS, Ordering::SeqCst);

        let status = proxy.runtime.block_on(async {
            reqwest::Client::new()
                .get(&target_url)
                .send()
                .await
                .expect("busy GET")
                .status()
        });

        proxy.worker_pool.active_requests.store(0, Ordering::SeqCst);
        assert_eq!(status, reqwest::StatusCode::SERVICE_UNAVAILABLE);
    }

    #[test]
    fn test_range_proxy_revoke_and_ttl_expiry() {
        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        let proxy_url = proxy
            .register_target(
                "https://rr1---sn-test.googlevideo.com/videoplayback?itag=140".to_string(),
                vec![],
            )
            .expect("register");
        let token = proxy_url.rsplit('/').next().unwrap().to_string();
        assert!(proxy.has_target(&token));

        assert!(proxy.revoke_target(&proxy_url));
        assert!(!proxy.has_target(&token));
        assert!(!proxy.revoke_target(&token));

        let proxy_url2 = proxy
            .register_target(
                "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137".to_string(),
                vec![],
            )
            .expect("register 2");
        let token2 = proxy_url2.rsplit('/').next().unwrap().to_string();
        {
            let mut targets = proxy.targets.lock().unwrap();
            let old_target = targets.remove(&token2).unwrap();
            let expired_target = Arc::new(ProxyTarget {
                url: old_target.url.clone(),
                raw_headers: old_target.raw_headers.clone(),
                headers: old_target.headers.clone(),
                created_at: Instant::now() - (PROXY_TARGET_TTL + Duration::from_secs(5)),
                last_accessed_seq: AtomicU64::new(1),
                cached: Mutex::new(CachedTargetMeta::default()),
                has_served_upstream_ok: AtomicBool::new(false),
                initial_probe_in_flight: Mutex::new(false),
                initial_probe_cvar: Condvar::new(),
            });
            targets.insert(token2.clone(), expired_target);
        }
        assert!(!proxy.has_target(&token2));
    }

    #[test]
    fn test_chunked_reader_retry_cap_empty_chunks_and_wildcard_total() {
        // 1. Consecutive empty chunks terminate cleanly at MAX_CONSECUTIVE_EMPTY_CHUNKS
        let mut empty_count = 0usize;
        for _ in 0..(MAX_CONSECUTIVE_EMPTY_CHUNKS - 1) {
            assert!(record_empty_chunk(&mut empty_count).is_ok());
        }
        assert_eq!(
            record_empty_chunk(&mut empty_count).unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );

        // 2. Retry budget cap: 1-byte progress drops must NOT reset retries_for_current_pos
        let proxy = RangeProxyState::start_for_mock_tests().expect("start proxy");
        let drop_listener = TcpListener::bind("127.0.0.1:0").expect("bind drop server");
        let drop_port = drop_listener.local_addr().unwrap().port();
        let hit_count = Arc::new(AtomicUsize::new(0));
        let hit_count_ref = Arc::clone(&hit_count);
        std::thread::spawn(move || {
            for stream in drop_listener.incoming().flatten() {
                let n = hit_count_ref.fetch_add(1, Ordering::SeqCst);
                let mut writer = stream.try_clone().unwrap();
                let mut reader = BufReader::new(stream);
                let mut req_line = String::new();
                let _ = reader.read_line(&mut req_line);
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0
                        || line.trim_end_matches(&['\r', '\n'][..]).is_empty()
                    {
                        break;
                    }
                }
                let start = n.min(99);
                let hdr = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-99/100\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    start,
                    100 - start
                );
                let _ = writer.write_all(hdr.as_bytes());
                let _ = writer.write_all(b"x");
                let _ = writer.flush();
                let _ = writer.shutdown(Shutdown::Both);
            }
        });

        let target_url = proxy
            .register_target_for_test(format!("http://127.0.0.1:{}/video.mp4", drop_port), vec![])
            .expect("register");
        let token = target_url.rsplit('/').next().unwrap().to_string();
        let target = proxy.get_target(&token).unwrap();
        let initial_resp = proxy.fetch_upstream_range(&target, 0, 99).unwrap();
        let mut reader = ChunkedRangeReader::new(
            Arc::clone(&proxy),
            target,
            initial_resp,
            0,
            99,
            99,
            Some(100),
            false,
            0,
        );
        let mut out = Vec::new();
        assert!(reader.read_to_end(&mut out).is_err());
        assert!(
            hit_count.load(Ordering::SeqCst) <= 2,
            "expected retry cap without 64KiB progress, got {} requests",
            hit_count.load(Ordering::SeqCst)
        );
        assert!(!reader.can_retry());
        reader.total_retries = MAX_TOTAL_RANGE_RETRIES;
        reader.retries_for_current_pos = 0;
        assert!(!reader.can_retry());

        // 3. Content-Range: bytes 0-9/* rejected when expected_total is already known
        let wildcard_listener = TcpListener::bind("127.0.0.1:0").expect("bind wildcard server");
        let wildcard_port = wildcard_listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for stream in wildcard_listener.incoming().flatten() {
                let mut writer = stream.try_clone().unwrap();
                let mut reader = BufReader::new(stream);
                let mut req_line = String::new();
                let _ = reader.read_line(&mut req_line);
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0
                        || line.trim_end_matches(&['\r', '\n'][..]).is_empty()
                    {
                        break;
                    }
                }
                let hdr = "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-9/*\r\nContent-Type: video/mp4\r\nContent-Length: 10\r\nConnection: close\r\n\r\n0123456789";
                let _ = writer.write_all(hdr.as_bytes());
                let _ = writer.flush();
            }
        });
        let wc_url = proxy
            .register_target_for_test(format!("http://127.0.0.1:{}/wc.mp4", wildcard_port), vec![])
            .expect("register wc");
        let wc_token = wc_url.rsplit('/').next().unwrap().to_string();
        let wc_target = proxy.get_target(&wc_token).unwrap();
        let dummy_resp = proxy.fetch_upstream_range(&wc_target, 0, 9).unwrap();
        let mut wc_reader = ChunkedRangeReader::new(
            Arc::clone(&proxy),
            wc_target,
            dummy_resp,
            0,
            9,
            9,
            Some(100),
            false,
            0,
        );
        wc_reader.current_resp = None;
        let wc_err = wc_reader.open_next_chunk().unwrap_err();
        assert_eq!(wc_err.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn test_range_proxy_client_cache_invalidation_on_revision_bump() {
        let router = Arc::new(crate::proxy::ProxyRouterState::default());
        let state = RangeProxyState::start_with_options(false, Some(Arc::clone(&router)))
            .expect("start range proxy with router");

        let rev_before = state.client_cache_rev.load(Ordering::Acquire);
        let _ = state
            .get_client_for_url("https://rr1---sn-test.googlevideo.com/videoplayback")
            .expect("initial direct client");
        assert_eq!(state.client_cache.read().unwrap().len(), 1);

        let cfg = crate::proxy::ProxyConfig {
            enabled: true,
            allow_local_proxy: true,
            default_mode: crate::proxy::ProxyDefaultMode::Direct,
            default_proxy_id: None,
            proxies: vec![crate::proxy::ProxyEntry {
                id: "p1".to_string(),
                name: "P1".to_string(),
                protocol: crate::proxy::ProxyProtocol::Http,
                host: "127.0.0.1".to_string(),
                port: 8888,
                username: None,
                has_password: false,
                enabled: true,
                priority: 1,
            }],
            rules: vec![crate::proxy::ProxyRule {
                id: "r1".to_string(),
                pattern: "*.googlevideo.com".to_string(),
                target: "p1".to_string(),
                enabled: true,
            }],
        };
        router.set_config(cfg).expect("update config");
        let _ = state
            .get_client_for_url("https://rr1---sn-test.googlevideo.com/videoplayback")
            .expect("proxied client after rev bump");

        let rev_after = state.client_cache_rev.load(Ordering::Acquire);
        assert!(rev_after > rev_before);
        let cache = state.client_cache.read().unwrap();
        assert_eq!(
            cache.len(),
            1,
            "stale direct client must be evicted on revision bump"
        );
        assert!(cache.contains_key(&Some("p1".to_string())));
        drop(cache);

        // Ensure stale revision never downgrades cache.
        state
            .client_cache_rev
            .store(rev_after + 5, Ordering::Release);
        let _ = state
            .get_client_for_url("https://rr1---sn-test.googlevideo.com/videoplayback")
            .expect("call with older router rev");
        assert_eq!(
            state.client_cache_rev.load(Ordering::Acquire),
            rev_after + 5
        );
    }

    #[test]
    fn test_client_cache_entry_cap_enforced() {
        let state = RangeProxyState::start_for_mock_tests().expect("start proxy");
        let rev = state.client_cache_rev.load(Ordering::Acquire);
        let dummy = RangeProxyState::build_reqwest_client(
            &state.runtime,
            false,
            None,
            &state.test_allowed_redirect_origins,
        )
        .expect("build client");
        {
            let mut guard = state.client_cache.write().unwrap();
            guard.clear();
            for i in 0..MAX_CLIENT_CACHE_ENTRIES {
                guard.insert(Some(format!("p{}", i)), dummy.clone());
            }
            assert_eq!(guard.len(), MAX_CLIENT_CACHE_ENTRIES);
        }
        // Force a new uncached key (direct `None`) through get_client_for_url when at cap.
        let _ = state
            .get_client_for_url("https://rr1---sn-test.googlevideo.com/videoplayback")
            .expect("insert direct client");
        let guard = state.client_cache.read().unwrap();
        assert_eq!(state.client_cache_rev.load(Ordering::Acquire), rev);
        assert_eq!(guard.len(), 1);
        assert!(guard.contains_key(&None));
    }
}
