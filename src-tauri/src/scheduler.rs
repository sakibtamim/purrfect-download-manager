use crate::aria2::Aria2Config;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use tauri::{Emitter, Manager};

const RPC_TIMEOUT: Duration = Duration::from_secs(3);
const TICK_INTERVAL_SECS: u64 = 15;
const MAX_RPC_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_SCHEDULER_PAUSED_GIDS: usize = 500;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BandwidthScheduleAction {
    Limit,
    Unlimited,
    PauseQueue,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BandwidthScheduleRule {
    pub id: String,
    pub days: Vec<u8>,
    pub start_min: u16,
    pub end_min: u16,
    pub action: BandwidthScheduleAction,
    #[serde(default)]
    pub limit_kbps: Option<u64>,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BandwidthScheduleConfig {
    pub enabled: bool,
    #[serde(default)]
    pub default_limit_kbps: u64,
    #[serde(default)]
    pub rules: Vec<BandwidthScheduleRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveSchedule {
    pub active: bool,
    pub rule_id: Option<String>,
    pub label: Option<String>,
    pub action: BandwidthScheduleAction,
    pub limit_kbps: u64,
    pub window_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerStatus {
    pub active: bool,
    pub rule_id: Option<String>,
    pub label: Option<String>,
    pub action: BandwidthScheduleAction,
    pub limit_kbps: u64,
    pub manual_override: bool,
    pub window_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ManualOverride {
    window_key: String,
    limit_kbps: u64,
}

#[derive(Debug, Default)]
struct InnerState {
    config: BandwidthScheduleConfig,
    manual_override: Option<ManualOverride>,
    scheduler_paused_gids: HashSet<String>,
    last_status: Option<SchedulerStatus>,
    last_logged_state: Option<(bool, bool, BandwidthScheduleAction, u64)>,
    in_pause_window: bool,
}

#[derive(Debug, Default)]
struct SchedulerWakeState {
    enabled: bool,
    generation: u64,
    shutdown: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SchedulerWakeEvent {
    Tick,
    ConfigChanged,
    Shutdown,
}

#[derive(Clone, Default)]
pub struct BandwidthSchedulerState {
    inner: Arc<Mutex<InnerState>>,
    wake: Arc<(Mutex<SchedulerWakeState>, Condvar)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ResolvedDecision {
    status: SchedulerStatus,
    should_pause_queue: bool,
    should_unpause_tracked: bool,
    apply_limit_bytes: Option<u64>,
    config_enabled: bool,
}

/// Returns `(day_of_week, minute_of_day)` in the OS local timezone.
/// `day_of_week`: 0 = Sunday .. 6 = Saturday.
/// `minute_of_day`: 0 .. 1439.
pub fn current_local_day_and_minute() -> (u8, u16) {
    #[cfg(unix)]
    {
        unsafe {
            let now = libc::time(std::ptr::null_mut());
            let mut tm = std::mem::MaybeUninit::<libc::tm>::zeroed();
            if !libc::localtime_r(&now, tm.as_mut_ptr()).is_null() {
                let tm = tm.assume_init();
                let day = tm.tm_wday.clamp(0, 6) as u8;
                let minute = (tm.tm_hour.clamp(0, 23) * 60 + tm.tm_min.clamp(0, 59)) as u16;
                return (day, minute);
            }
        }
    }

    #[cfg(windows)]
    {
        #[repr(C)]
        struct SystemTimeWin {
            w_year: u16,
            w_month: u16,
            w_day_of_week: u16,
            w_day: u16,
            w_hour: u16,
            w_minute: u16,
            w_second: u16,
            w_milliseconds: u16,
        }
        extern "system" {
            fn GetLocalTime(lp_system_time: *mut SystemTimeWin);
        }
        unsafe {
            let mut st = std::mem::MaybeUninit::<SystemTimeWin>::zeroed();
            GetLocalTime(st.as_mut_ptr());
            let st = st.assume_init();
            let day = st.w_day_of_week.min(6) as u8;
            let minute = st.w_hour.min(23) * 60 + st.w_minute.min(59);
            return (day, minute);
        }
    }

    #[cfg(not(windows))]
    {
        // Fallback (non-Unix/non-Windows or localtime_r failure): UTC day/minute from SystemTime.
        let secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let days_since_epoch = secs / 86_400;
        // 1970-01-01 was Thursday (4).
        let day = ((days_since_epoch + 4) % 7) as u8;
        let minute = ((secs % 86_400) / 60) as u16;
        (day, minute)
    }
}

pub fn validate_config(config: &BandwidthScheduleConfig) -> Result<(), String> {
    let mut seen_ids = HashSet::new();
    for rule in &config.rules {
        let id = rule.id.trim();
        if id.is_empty() {
            return Err("Schedule rule ID cannot be empty.".to_string());
        }
        if !seen_ids.insert(id.to_string()) {
            return Err(format!("Duplicate schedule rule ID '{}'.", id));
        }
        if rule.days.is_empty() {
            return Err(format!(
                "Schedule rule '{}' must select at least one day.",
                id
            ));
        }
        if rule.days.iter().any(|&d| d > 6) {
            return Err(format!(
                "Schedule rule '{}' contains an invalid day value (must be 0..6).",
                id
            ));
        }
        if rule.start_min > 1439 || rule.end_min > 1439 {
            return Err(format!(
                "Schedule rule '{}' time must be between 00:00 and 23:59.",
                id
            ));
        }
        if rule.action == BandwidthScheduleAction::Limit {
            match rule.limit_kbps {
                Some(v) if v > 0 => {}
                _ => {
                    return Err(format!(
                        "Schedule rule '{}' with action 'limit' requires a limit > 0 KB/s.",
                        id
                    ));
                }
            }
        }
    }
    Ok(())
}

pub fn evaluate_schedule(
    config: &BandwidthScheduleConfig,
    day: u8,
    minute: u16,
) -> EffectiveSchedule {
    let default_action = if config.default_limit_kbps > 0 {
        BandwidthScheduleAction::Limit
    } else {
        BandwidthScheduleAction::Unlimited
    };

    if !config.enabled {
        return EffectiveSchedule {
            active: false,
            rule_id: None,
            label: None,
            action: default_action,
            limit_kbps: config.default_limit_kbps,
            window_key: "disabled".to_string(),
        };
    }

    let prev_day = (day + 6) % 7;

    for rule in &config.rules {
        let matched_window_key = if rule.start_min == rule.end_min {
            if rule.days.contains(&day) {
                Some(format!("rule:{}:d{}:full", rule.id, day))
            } else {
                None
            }
        } else if rule.start_min < rule.end_min {
            if rule.days.contains(&day) && minute >= rule.start_min && minute < rule.end_min {
                Some(format!("rule:{}:d{}:{}", rule.id, day, rule.start_min))
            } else {
                None
            }
        } else {
            // Midnight wrap-around: e.g. 23:00 (1380) -> 06:00 (360).
            if rule.days.contains(&day) && minute >= rule.start_min {
                Some(format!("rule:{}:d{}:{}", rule.id, day, rule.start_min))
            } else if rule.days.contains(&prev_day) && minute < rule.end_min {
                Some(format!("rule:{}:d{}:{}", rule.id, prev_day, rule.start_min))
            } else {
                None
            }
        };

        if let Some(window_key) = matched_window_key {
            let limit_kbps = match rule.action {
                BandwidthScheduleAction::Limit => rule.limit_kbps.unwrap_or(0),
                BandwidthScheduleAction::Unlimited => 0,
                BandwidthScheduleAction::PauseQueue => 0,
            };
            return EffectiveSchedule {
                active: true,
                rule_id: Some(rule.id.clone()),
                label: rule.label.clone(),
                action: rule.action,
                limit_kbps,
                window_key,
            };
        }
    }

    EffectiveSchedule {
        active: false,
        rule_id: None,
        label: None,
        action: default_action,
        limit_kbps: config.default_limit_kbps,
        window_key: "default".to_string(),
    }
}

fn resolve_inner(inner: &mut InnerState, day: u8, minute: u16) -> ResolvedDecision {
    let eval = evaluate_schedule(&inner.config, day, minute);

    // Clear manual override whenever the active window boundary changes or scheduler is disabled.
    if !inner.config.enabled {
        inner.manual_override = None;
    } else if let Some(ref ov) = inner.manual_override {
        if ov.window_key != eval.window_key {
            inner.manual_override = None;
        }
    }

    let (manual_override, effective_limit_kbps, effective_action) =
        if let Some(ref ov) = inner.manual_override {
            let action = if ov.limit_kbps > 0 {
                BandwidthScheduleAction::Limit
            } else {
                BandwidthScheduleAction::Unlimited
            };
            (true, ov.limit_kbps, action)
        } else {
            (false, eval.limit_kbps, eval.action)
        };

    let eval_is_pause = inner.config.enabled && eval.action == BandwidthScheduleAction::PauseQueue;
    let want_pause =
        inner.config.enabled && effective_action == BandwidthScheduleAction::PauseQueue;
    let should_pause_queue = want_pause;
    // Do not silently unpause scheduler-paused GIDs while a manual speed override is active inside a pause_queue window.
    let hold_paused_for_override = inner.in_pause_window && manual_override && eval_is_pause;
    let should_unpause_tracked = (inner.in_pause_window || !inner.scheduler_paused_gids.is_empty())
        && !want_pause
        && !hold_paused_for_override;
    inner.in_pause_window = want_pause || hold_paused_for_override;

    let apply_limit_bytes = if inner.config.enabled && !want_pause {
        Some(effective_limit_kbps.saturating_mul(1024))
    } else {
        None
    };

    let status = SchedulerStatus {
        active: inner.config.enabled && (eval.active || manual_override),
        rule_id: eval.rule_id,
        label: eval.label,
        action: effective_action,
        limit_kbps: effective_limit_kbps,
        manual_override,
        window_key: eval.window_key,
    };

    ResolvedDecision {
        status,
        should_pause_queue,
        should_unpause_tracked,
        apply_limit_bytes,
        config_enabled: inner.config.enabled,
    }
}

pub fn load_config_from_json(value: Option<&Value>) -> BandwidthScheduleConfig {
    value
        .and_then(|v| serde_json::from_value::<BandwidthScheduleConfig>(v.clone()).ok())
        .filter(|cfg| validate_config(cfg).is_ok())
        .unwrap_or_default()
}

pub fn redact_secret(text: &str, secret: &str) -> String {
    if secret.is_empty() {
        return text.to_string();
    }
    text.replace(secret, "[REDACTED]")
}

fn build_jsonrpc_body(method: &str, secret: &str, extra_params: Vec<Value>) -> String {
    let mut params = Vec::with_capacity(extra_params.len() + 1);
    params.push(Value::String(format!("token:{}", secret)));
    params.extend(extra_params);
    json!({
        "jsonrpc": "2.0",
        "id": "pdm-scheduler",
        "method": method,
        "params": params,
    })
    .to_string()
}

fn decode_chunked_body(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < raw.len() {
        let rest = &raw[pos..];
        let Some(crlf_rel) = rest.windows(2).position(|w| w == b"\r\n") else {
            return Err("Malformed chunked HTTP response from aria2".to_string());
        };
        let size_line = std::str::from_utf8(&rest[..crlf_rel])
            .map_err(|_| "Invalid UTF-8 in chunk size line".to_string())?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(size_hex, 16)
            .map_err(|_| "Invalid chunk size in aria2 HTTP response".to_string())?;
        pos += crlf_rel + 2;
        if chunk_len == 0 {
            break;
        }
        let Some(chunk_end) = pos.checked_add(chunk_len) else {
            return Err("Truncated chunked HTTP response from aria2".to_string());
        };
        if chunk_end > raw.len() {
            return Err("Truncated chunked HTTP response from aria2".to_string());
        }
        out.extend_from_slice(&raw[pos..chunk_end]);
        pos = chunk_end;
        if pos.checked_add(2).is_some_and(|end| end <= raw.len()) && &raw[pos..pos + 2] == b"\r\n" {
            pos += 2;
        }
    }
    Ok(out)
}

fn parse_http_response(raw: &[u8], secret: &str) -> Result<Value, String> {
    let Some(header_end) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err("Invalid HTTP response from aria2 (missing header terminator)".to_string());
    };
    let header_str = std::str::from_utf8(&raw[..header_end])
        .map_err(|_| "Invalid UTF-8 in aria2 HTTP response headers".to_string())?;
    let mut lines = header_str.lines();
    let status_line = lines.next().unwrap_or("");
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);

    let mut is_chunked = false;
    let mut content_length: Option<usize> = None;
    for line in lines {
        if let Some((name, val)) = line.split_once(':') {
            let lname = name.trim().to_ascii_lowercase();
            let lval = val.trim().to_ascii_lowercase();
            if lname == "transfer-encoding" && lval.contains("chunked") {
                is_chunked = true;
            } else if lname == "content-length" {
                content_length = lval.parse::<usize>().ok();
            }
        }
    }

    let body_slice = &raw[header_end + 4..];
    let body_bytes = if is_chunked {
        decode_chunked_body(body_slice)?
    } else if let Some(len) = content_length {
        if body_slice.len() < len {
            return Err("Truncated HTTP response body from aria2".to_string());
        }
        body_slice[..len].to_vec()
    } else {
        body_slice.to_vec()
    };

    if !(200..300).contains(&status_code) {
        let snippet = String::from_utf8_lossy(&body_bytes);
        return Err(redact_secret(
            &format!("aria2 RPC HTTP {}: {}", status_code, snippet.trim()),
            secret,
        ));
    }

    let parsed: Value = serde_json::from_slice(&body_bytes)
        .map_err(|err| redact_secret(&format!("Invalid aria2 RPC JSON: {}", err), secret))?;
    if let Some(err_obj) = parsed.get("error") {
        return Err(redact_secret(
            &format!("aria2 RPC error: {}", err_obj),
            secret,
        ));
    }
    Ok(parsed.get("result").cloned().unwrap_or(Value::Null))
}

fn aria2_rpc_call(
    port: u16,
    secret: &str,
    method: &str,
    extra_params: Vec<Value>,
) -> Result<Value, String> {
    if port == 0 {
        return Err("aria2 daemon port is unavailable".to_string());
    }
    let body = build_jsonrpc_body(method, secret, extra_params);
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let mut stream = TcpStream::connect_timeout(&addr, RPC_TIMEOUT).map_err(|err| {
        redact_secret(&format!("Failed to connect to aria2 RPC: {}", err), secret)
    })?;
    let _ = stream.set_read_timeout(Some(RPC_TIMEOUT));
    let _ = stream.set_write_timeout(Some(RPC_TIMEOUT));

    let req = format!(
        "POST /jsonrpc HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        port,
        body.len(),
        body
    );
    stream.write_all(req.as_bytes()).map_err(|err| {
        redact_secret(
            &format!("Failed to write aria2 RPC request: {}", err),
            secret,
        )
    })?;

    let mut response = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if response.len().saturating_add(n) > MAX_RPC_RESPONSE_BYTES {
                    return Err("aria2 RPC response exceeded size limit".to_string());
                }
                response.extend_from_slice(&buf[..n]);
            }
            Err(err) => {
                return Err(redact_secret(
                    &format!("Failed to read aria2 RPC response: {}", err),
                    secret,
                ));
            }
        }
    }

    parse_http_response(&response, secret)
}

fn aria2_change_global_limit(port: u16, secret: &str, bytes_per_sec: u64) -> Result<(), String> {
    aria2_rpc_call(
        port,
        secret,
        "aria2.changeGlobalOption",
        vec![json!({ "max-overall-download-limit": bytes_per_sec.to_string() })],
    )?;
    Ok(())
}

fn aria2_tell_active_gids(port: u16, secret: &str) -> Result<Vec<String>, String> {
    let result = aria2_rpc_call(port, secret, "aria2.tellActive", vec![json!(["gid"])])?;
    let mut gids = Vec::new();
    if let Some(arr) = result.as_array() {
        for item in arr {
            if let Some(gid) = item.get("gid").and_then(|v| v.as_str()) {
                gids.push(gid.to_string());
            }
        }
    }
    Ok(gids)
}

fn aria2_pause_gid(port: u16, secret: &str, gid: &str) -> Result<(), String> {
    aria2_rpc_call(
        port,
        secret,
        "aria2.pause",
        vec![Value::String(gid.to_string())],
    )?;
    Ok(())
}

fn aria2_unpause_gid(port: u16, secret: &str, gid: &str) -> Result<(), String> {
    aria2_rpc_call(
        port,
        secret,
        "aria2.unpause",
        vec![Value::String(gid.to_string())],
    )?;
    Ok(())
}

fn record_paused_gids(state: &BandwidthSchedulerState, gids: impl IntoIterator<Item = String>) {
    if let Ok(mut inner) = state.inner.lock() {
        let mut skipped = 0usize;
        for gid in gids {
            if inner.scheduler_paused_gids.contains(&gid) {
                continue;
            }
            if inner.scheduler_paused_gids.len() >= MAX_SCHEDULER_PAUSED_GIDS {
                skipped += 1;
                continue;
            }
            inner.scheduler_paused_gids.insert(gid);
        }
        if skipped > 0 {
            log::warn!(
                "Scheduler paused-GID tracking reached cap ({}); skipped {} GID(s)",
                MAX_SCHEDULER_PAUSED_GIDS,
                skipped
            );
        }
    }
}

fn snapshot_paused_gids(state: &BandwidthSchedulerState) -> Vec<String> {
    if let Ok(inner) = state.inner.lock() {
        inner.scheduler_paused_gids.iter().cloned().collect()
    } else {
        Vec::new()
    }
}

fn remove_paused_gids(state: &BandwidthSchedulerState, gids: &[String]) {
    if gids.is_empty() {
        return;
    }
    if let Ok(mut inner) = state.inner.lock() {
        for gid in gids {
            inner.scheduler_paused_gids.remove(gid);
        }
    }
}

fn is_permanent_unpause_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("not found")
        || lower.contains("cannot be unpaused")
        || lower.contains("is not paused")
}

fn unpause_tracked_with<F>(state: &BandwidthSchedulerState, mut unpause_fn: F)
where
    F: FnMut(&str) -> Result<(), String>,
{
    let tracked = snapshot_paused_gids(state);
    let mut completed = Vec::new();
    for gid in tracked {
        match unpause_fn(&gid) {
            Ok(()) => completed.push(gid),
            Err(err) if is_permanent_unpause_error(&err) => {
                log::debug!("Scheduler dropping stale paused gid {}: {}", gid, err);
                completed.push(gid);
            }
            Err(err) => {
                log::warn!(
                    "Scheduler failed to unpause gid {} (will retry): {}",
                    gid,
                    err
                );
            }
        }
    }
    remove_paused_gids(state, &completed);
}

fn take_state_change_log_message(
    inner: &mut InnerState,
    config_enabled: bool,
    status: &SchedulerStatus,
) -> Option<String> {
    let key = (
        config_enabled,
        status.active,
        status.action,
        status.limit_kbps,
    );
    if inner.last_logged_state.as_ref() == Some(&key) {
        return None;
    }
    inner.last_logged_state = Some(key);
    Some(format!(
        "Schedule state updated (active={}, action={:?}, limit_kbps={})",
        status.active, status.action, status.limit_kbps
    ))
}

pub fn apply_schedule_now(
    app: &tauri::AppHandle,
    port: u16,
    secret: &str,
    state: &BandwidthSchedulerState,
    force_emit: bool,
) -> SchedulerStatus {
    let (day, minute) = current_local_day_and_minute();
    let decision = {
        let mut inner = state
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        resolve_inner(&mut inner, day, minute)
    };

    if decision.should_pause_queue {
        match aria2_tell_active_gids(port, secret) {
            Ok(active_gids) => {
                let mut newly_paused = Vec::new();
                for gid in active_gids {
                    match aria2_pause_gid(port, secret, &gid) {
                        Ok(()) => newly_paused.push(gid),
                        Err(err) => log::warn!("Scheduler failed to pause gid {}: {}", gid, err),
                    }
                }
                if !newly_paused.is_empty() {
                    record_paused_gids(state, newly_paused);
                }
            }
            Err(err) => log::warn!("Scheduler failed to list active downloads: {}", err),
        }
    } else if decision.should_unpause_tracked {
        unpause_tracked_with(state, |gid| aria2_unpause_gid(port, secret, gid));
    }

    if let Some(bytes_per_sec) = decision.apply_limit_bytes {
        if let Err(err) = aria2_change_global_limit(port, secret, bytes_per_sec) {
            log::warn!("Scheduler failed to apply speed limit: {}", err);
        }
    } else if !decision.config_enabled {
        // When disabled, retry-safe unpause of any tasks still tracked in scheduler_paused_gids.
        unpause_tracked_with(state, |gid| aria2_unpause_gid(port, secret, gid));
    }

    let (should_emit, log_message) = {
        let mut inner = state
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let changed = inner.last_status.as_ref() != Some(&decision.status);
        inner.last_status = Some(decision.status.clone());
        let log_message =
            take_state_change_log_message(&mut inner, decision.config_enabled, &decision.status);
        (force_emit || changed, log_message)
    };

    if let Some(msg) = log_message {
        if let Some(log_buf) = app.try_state::<crate::diagnostics::DiagnosticsLogBuffer>() {
            log_buf.push("info", "scheduler", &msg);
        }
    }

    if should_emit {
        let _ = app.emit("scheduler-state-changed", &decision.status);
    }

    decision.status
}

pub fn start_background_loop(
    app: tauri::AppHandle,
    port: u16,
    secret: String,
    lifecycle: crate::aria2::Aria2Lifecycle,
    state: BandwidthSchedulerState,
) {
    if port == 0 {
        return;
    }
    std::thread::spawn(move || {
        // Initial evaluation on startup once daemon is ready.
        if !state.wait_for_startup(Duration::from_secs(1), || lifecycle.is_shutdown()) {
            return;
        }
        apply_schedule_now(&app, port, &secret, &state, true);

        let mut observed_gen = state.current_wake_generation();
        let tick_interval = Duration::from_secs(TICK_INTERVAL_SECS);
        loop {
            match state.wait_for_next_wake(&mut observed_gen, tick_interval, || {
                lifecycle.is_shutdown()
            }) {
                SchedulerWakeEvent::Shutdown => return,
                // Config updates already call apply_schedule_now(..., true) synchronously;
                // loop immediately to park when disabled or restart the tick window when enabled.
                SchedulerWakeEvent::ConfigChanged => continue,
                SchedulerWakeEvent::Tick => {
                    apply_schedule_now(&app, port, &secret, &state, false);
                }
            }
        }
    });
}

#[tauri::command]
pub async fn update_bandwidth_schedule(
    app: tauri::AppHandle,
    aria2_cfg: tauri::State<'_, Aria2Config>,
    state: tauri::State<'_, BandwidthSchedulerState>,
    config: BandwidthScheduleConfig,
) -> Result<SchedulerStatus, String> {
    validate_config(&config)?;
    let port = aria2_cfg.port;
    let secret = aria2_cfg.secret.clone();
    let state_clone = state.inner().clone();
    state_clone.set_config_and_notify(config, true);
    tauri::async_runtime::spawn_blocking(move || {
        apply_schedule_now(&app, port, &secret, &state_clone, true)
    })
    .await
    .map_err(|err| format!("Scheduler update task failed: {}", err))
}

#[tauri::command]
pub fn get_scheduler_status(state: tauri::State<'_, BandwidthSchedulerState>) -> SchedulerStatus {
    let (day, minute) = current_local_day_and_minute();
    let inner = state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let eval = evaluate_schedule(&inner.config, day, minute);
    let override_active = inner
        .manual_override
        .as_ref()
        .is_some_and(|ov| inner.config.enabled && ov.window_key == eval.window_key);
    let (limit_kbps, action) = if override_active {
        let kb = inner
            .manual_override
            .as_ref()
            .map(|ov| ov.limit_kbps)
            .unwrap_or(eval.limit_kbps);
        let act = if kb > 0 {
            BandwidthScheduleAction::Limit
        } else {
            BandwidthScheduleAction::Unlimited
        };
        (kb, act)
    } else {
        (eval.limit_kbps, eval.action)
    };
    SchedulerStatus {
        active: inner.config.enabled && (eval.active || override_active),
        rule_id: eval.rule_id,
        label: eval.label,
        action,
        limit_kbps,
        manual_override: override_active,
        window_key: eval.window_key,
    }
}

#[tauri::command]
pub async fn set_scheduler_override(
    app: tauri::AppHandle,
    aria2_cfg: tauri::State<'_, Aria2Config>,
    state: tauri::State<'_, BandwidthSchedulerState>,
    limit_kbps: Option<u64>,
) -> Result<SchedulerStatus, String> {
    let port = aria2_cfg.port;
    let secret = aria2_cfg.secret.clone();
    let state_clone = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let (day, minute) = current_local_day_and_minute();
        let (status, apply_bytes) = {
            let mut inner = state_clone
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let eval = evaluate_schedule(&inner.config, day, minute);
            if !inner.config.enabled {
                inner.manual_override = None;
                let st = SchedulerStatus {
                    active: false,
                    rule_id: None,
                    label: None,
                    action: eval.action,
                    limit_kbps: eval.limit_kbps,
                    manual_override: false,
                    window_key: eval.window_key,
                };
                inner.last_status = Some(st.clone());
                (st, None)
            } else if let Some(kb) = limit_kbps {
                inner.manual_override = Some(ManualOverride {
                    window_key: eval.window_key.clone(),
                    limit_kbps: kb,
                });
                let act = if kb > 0 {
                    BandwidthScheduleAction::Limit
                } else {
                    BandwidthScheduleAction::Unlimited
                };
                let st = SchedulerStatus {
                    active: true,
                    rule_id: eval.rule_id,
                    label: eval.label,
                    action: act,
                    limit_kbps: kb,
                    manual_override: true,
                    window_key: eval.window_key,
                };
                inner.last_status = Some(st.clone());
                (st, Some(kb.saturating_mul(1024)))
            } else {
                inner.manual_override = None;
                let st = SchedulerStatus {
                    active: eval.active,
                    rule_id: eval.rule_id,
                    label: eval.label,
                    action: eval.action,
                    limit_kbps: eval.limit_kbps,
                    manual_override: false,
                    window_key: eval.window_key,
                };
                inner.last_status = Some(st.clone());
                (st, None)
            }
        };

        if let Some(bytes) = apply_bytes {
            if let Err(err) = aria2_change_global_limit(port, &secret, bytes) {
                log::warn!("Scheduler failed to apply override speed limit: {}", err);
            }
        }

        let _ = app.emit("scheduler-state-changed", &status);
        status
    })
    .await
    .map_err(|err| format!("Scheduler override task failed: {}", err))
}

#[tauri::command]
pub async fn clear_scheduler_override(
    app: tauri::AppHandle,
    aria2_cfg: tauri::State<'_, Aria2Config>,
    state: tauri::State<'_, BandwidthSchedulerState>,
) -> Result<SchedulerStatus, String> {
    let port = aria2_cfg.port;
    let secret = aria2_cfg.secret.clone();
    let state_clone = state.inner().clone();
    {
        let mut inner = state_clone
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.manual_override = None;
    }
    tauri::async_runtime::spawn_blocking(move || {
        apply_schedule_now(&app, port, &secret, &state_clone, true)
    })
    .await
    .map_err(|err| format!("Scheduler clear override task failed: {}", err))
}

impl BandwidthSchedulerState {
    pub fn set_initial_config(&self, config: BandwidthScheduleConfig) {
        self.set_config_and_notify(config, false);
    }

    /// Updates `inner.config` and `wake` atomically with respect to other config writers
    /// under consistent `inner -> wake` lock ordering so `wake.enabled` cannot diverge from
    /// `inner.config.enabled`.
    fn set_config_and_notify(&self, config: BandwidthScheduleConfig, clear_manual_override: bool) {
        let enabled = config.enabled;
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        inner.config = config;
        if clear_manual_override {
            inner.manual_override = None;
        }
        let (lock, cvar) = &*self.wake;
        let mut wake = lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        wake.enabled = enabled;
        wake.generation = wake.generation.wrapping_add(1);
        cvar.notify_all();
    }

    pub fn notify_shutdown(&self) {
        let (lock, cvar) = &*self.wake;
        let mut wake = lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        wake.shutdown = true;
        cvar.notify_all();
    }

    fn current_wake_generation(&self) -> u64 {
        let (lock, _) = &*self.wake;
        lock.lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .generation
    }

    fn wait_for_startup(&self, delay: Duration, is_shutdown: impl Fn() -> bool) -> bool {
        let (lock, cvar) = &*self.wake;
        let deadline = std::time::Instant::now() + delay;
        let mut wake = lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        loop {
            if wake.shutdown || is_shutdown() {
                return false;
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                return true;
            }
            let (next, res) = cvar
                .wait_timeout(wake, deadline - now)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            wake = next;
            if res.timed_out() {
                return !(wake.shutdown || is_shutdown());
            }
        }
    }

    fn wait_for_next_wake(
        &self,
        observed_gen: &mut u64,
        tick_interval: Duration,
        is_shutdown: impl Fn() -> bool,
    ) -> SchedulerWakeEvent {
        let (lock, cvar) = &*self.wake;
        let mut wake = lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut deadline: Option<std::time::Instant> = None;
        loop {
            if wake.shutdown || is_shutdown() {
                return SchedulerWakeEvent::Shutdown;
            }
            if wake.generation != *observed_gen {
                *observed_gen = wake.generation;
                return SchedulerWakeEvent::ConfigChanged;
            }
            if !wake.enabled {
                deadline = None;
                wake = cvar
                    .wait(wake)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                continue;
            }
            let target = *deadline.get_or_insert_with(|| std::time::Instant::now() + tick_interval);
            let now = std::time::Instant::now();
            if now >= target {
                return SchedulerWakeEvent::Tick;
            }
            let (next, res) = cvar
                .wait_timeout(wake, target - now)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            wake = next;
            if wake.shutdown || is_shutdown() {
                return SchedulerWakeEvent::Shutdown;
            }
            if wake.generation != *observed_gen {
                *observed_gen = wake.generation;
                return SchedulerWakeEvent::ConfigChanged;
            }
            if res.timed_out() {
                return SchedulerWakeEvent::Tick;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(
        id: &str,
        days: Vec<u8>,
        start_min: u16,
        end_min: u16,
        action: BandwidthScheduleAction,
        limit_kbps: Option<u64>,
    ) -> BandwidthScheduleRule {
        BandwidthScheduleRule {
            id: id.to_string(),
            days,
            start_min,
            end_min,
            action,
            limit_kbps,
            label: Some(id.to_string()),
        }
    }

    #[test]
    fn test_evaluate_disabled_returns_default() {
        let cfg = BandwidthScheduleConfig {
            enabled: false,
            default_limit_kbps: 500,
            rules: vec![rule(
                "r1",
                vec![1],
                60,
                120,
                BandwidthScheduleAction::Limit,
                Some(100),
            )],
        };
        let eff = evaluate_schedule(&cfg, 1, 90);
        assert!(!eff.active);
        assert_eq!(eff.rule_id, None);
        assert_eq!(eff.limit_kbps, 500);
        assert_eq!(eff.window_key, "disabled");
    }

    #[test]
    fn test_evaluate_normal_window_and_day_mask() {
        let cfg = BandwidthScheduleConfig {
            enabled: true,
            default_limit_kbps: 0,
            rules: vec![rule(
                "work",
                vec![1, 2, 3, 4, 5],
                9 * 60,
                17 * 60,
                BandwidthScheduleAction::Limit,
                Some(250),
            )],
        };
        // Monday 10:00 matches
        let eff = evaluate_schedule(&cfg, 1, 10 * 60);
        assert!(eff.active);
        assert_eq!(eff.rule_id.as_deref(), Some("work"));
        assert_eq!(eff.limit_kbps, 250);
        assert_eq!(eff.window_key, "rule:work:d1:540");

        // Monday 17:00 (end exclusive) falls back to default
        let after = evaluate_schedule(&cfg, 1, 17 * 60);
        assert!(!after.active);
        assert_eq!(after.window_key, "default");

        // Sunday 10:00 does not match weekday mask
        let sun = evaluate_schedule(&cfg, 0, 10 * 60);
        assert!(!sun.active);
    }

    #[test]
    fn test_evaluate_midnight_wrap_and_yesterday_wrap() {
        let cfg = BandwidthScheduleConfig {
            enabled: true,
            default_limit_kbps: 1000,
            rules: vec![rule(
                "night",
                vec![0, 1, 2, 3, 4], // Sun..Thu nights 23:00 -> 06:00 next morning
                23 * 60,
                6 * 60,
                BandwidthScheduleAction::Unlimited,
                None,
            )],
        };
        // Sunday 23:30 matches today's start
        let sun_late = evaluate_schedule(&cfg, 0, 23 * 60 + 30);
        assert!(sun_late.active);
        assert_eq!(sun_late.action, BandwidthScheduleAction::Unlimited);
        assert_eq!(sun_late.window_key, "rule:night:d0:1380");

        // Monday 02:00 matches Sunday's wrap with the SAME window_key!
        let mon_early = evaluate_schedule(&cfg, 1, 2 * 60);
        assert!(mon_early.active);
        assert_eq!(mon_early.window_key, "rule:night:d0:1380");

        // Friday 05:59 matches Thursday's wrap
        let fri_early = evaluate_schedule(&cfg, 5, 5 * 60 + 59);
        assert!(fri_early.active);
        assert_eq!(fri_early.window_key, "rule:night:d4:1380");

        // Saturday 02:00 does NOT match (Friday wasn't in days)
        let sat_early = evaluate_schedule(&cfg, 6, 2 * 60);
        assert!(!sat_early.active);
        assert_eq!(sat_early.limit_kbps, 1000);
    }

    #[test]
    fn test_evaluate_full_day_equal_start_end() {
        let cfg = BandwidthScheduleConfig {
            enabled: true,
            default_limit_kbps: 0,
            rules: vec![rule(
                "weekend",
                vec![0, 6],
                0,
                0,
                BandwidthScheduleAction::PauseQueue,
                None,
            )],
        };
        let sat = evaluate_schedule(&cfg, 6, 12 * 60);
        assert!(sat.active);
        assert_eq!(sat.action, BandwidthScheduleAction::PauseQueue);
        assert_eq!(sat.window_key, "rule:weekend:d6:full");

        let mon = evaluate_schedule(&cfg, 1, 12 * 60);
        assert!(!mon.active);
    }

    #[test]
    fn test_manual_override_clears_on_next_window_boundary() {
        let mut inner = InnerState {
            config: BandwidthScheduleConfig {
                enabled: true,
                default_limit_kbps: 0,
                rules: vec![rule(
                    "work",
                    vec![1],
                    9 * 60,
                    17 * 60,
                    BandwidthScheduleAction::Limit,
                    Some(200),
                )],
            },
            manual_override: Some(ManualOverride {
                window_key: "rule:work:d1:540".to_string(),
                limit_kbps: 800,
            }),
            ..Default::default()
        };

        // Inside the same window: override stays active
        let d1 = resolve_inner(&mut inner, 1, 10 * 60);
        assert!(d1.status.manual_override);
        assert_eq!(d1.status.limit_kbps, 800);
        assert_eq!(d1.apply_limit_bytes, Some(800 * 1024));

        // After window ends: override is automatically cleared
        let d2 = resolve_inner(&mut inner, 1, 17 * 60);
        assert!(!d2.status.manual_override);
        assert!(inner.manual_override.is_none());
        assert_eq!(d2.status.limit_kbps, 0);
    }

    #[test]
    fn test_scheduler_paused_gids_excludes_user_paused_tasks() {
        let state = BandwidthSchedulerState::default();
        // Suppose user paused "user-gid-1" earlier; scheduler only records active GIDs it paused.
        record_paused_gids(
            &state,
            vec!["sched-gid-1".to_string(), "sched-gid-2".to_string()],
        );
        let to_unpause: HashSet<String> = snapshot_paused_gids(&state).into_iter().collect();
        assert!(to_unpause.contains("sched-gid-1"));
        assert!(to_unpause.contains("sched-gid-2"));
        assert!(!to_unpause.contains("user-gid-1"));
        remove_paused_gids(
            &state,
            &["sched-gid-1".to_string(), "sched-gid-2".to_string()],
        );
        assert!(snapshot_paused_gids(&state).is_empty());
    }

    #[test]
    fn test_chunked_huge_length_does_not_overflow() {
        let huge = b"ffffffffffffffff\r\nabc\r\n0\r\n\r\n";
        let err = decode_chunked_body(huge).unwrap_err();
        assert!(err.contains("Truncated"));
    }

    #[test]
    fn test_override_during_pause_queue_does_not_unpause_on_next_tick() {
        let mut inner = InnerState {
            config: BandwidthScheduleConfig {
                enabled: true,
                default_limit_kbps: 0,
                rules: vec![rule(
                    "pause",
                    vec![1],
                    9 * 60,
                    17 * 60,
                    BandwidthScheduleAction::PauseQueue,
                    None,
                )],
            },
            in_pause_window: true,
            manual_override: Some(ManualOverride {
                window_key: "rule:pause:d1:540".to_string(),
                limit_kbps: 500,
            }),
            ..Default::default()
        };

        // Next tick inside the same pause_queue window must NOT trigger unpause of tracked GIDs.
        let decision = resolve_inner(&mut inner, 1, 10 * 60);
        assert!(!decision.should_unpause_tracked);
        assert!(inner.in_pause_window);
        assert_eq!(decision.apply_limit_bytes, Some(500 * 1024));

        // Once the window actually ends, tracked GIDs ARE unpaused.
        let after = resolve_inner(&mut inner, 1, 17 * 60);
        assert!(after.should_unpause_tracked);
        assert!(!inner.in_pause_window);
    }

    #[test]
    fn test_failed_unpause_retains_gid_for_retry() {
        let state = BandwidthSchedulerState::default();
        record_paused_gids(
            &state,
            vec![
                "transient-err".to_string(),
                "stale-gid".to_string(),
                "ok-gid".to_string(),
            ],
        );

        unpause_tracked_with(&state, |gid| match gid {
            "transient-err" => {
                Err("Failed to connect to aria2 RPC: connection refused".to_string())
            }
            "stale-gid" => Err("aria2 RPC error: GID stale-gid is not found".to_string()),
            _ => Ok(()),
        });

        let remaining = snapshot_paused_gids(&state);
        assert_eq!(remaining, vec!["transient-err".to_string()]);

        // On the next tick outside pause_queue (even though in_pause_window is now false),
        // resolve_inner must still request unpause because scheduler_paused_gids is non-empty.
        let retry_decision = {
            let mut inner = state.inner.lock().unwrap();
            inner.config = BandwidthScheduleConfig {
                enabled: true,
                default_limit_kbps: 0,
                rules: Vec::new(),
            };
            inner.in_pause_window = false;
            resolve_inner(&mut inner, 1, 18 * 60)
        };
        assert!(retry_decision.should_unpause_tracked);

        unpause_tracked_with(&state, |_gid| Ok(()));
        assert!(snapshot_paused_gids(&state).is_empty());
    }

    #[test]
    fn test_jsonrpc_request_and_response_parsing_with_redaction() {
        let body = build_jsonrpc_body(
            "aria2.changeGlobalOption",
            "super-secret-token",
            vec![json!({ "max-overall-download-limit": "1024" })],
        );
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["method"], "aria2.changeGlobalOption");
        assert_eq!(parsed["params"][0], "token:super-secret-token");

        let ok_http = b"HTTP/1.1 200 OK\r\nContent-Length: 43\r\n\r\n{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":\"OK\"}\n  ";
        let res = parse_http_response(ok_http, "super-secret-token").unwrap();
        assert_eq!(res, Value::String("OK".to_string()));

        let err_http = b"HTTP/1.1 400 Bad Request\r\nContent-Length: 35\r\n\r\nBad token token:super-secret-token!";
        let err = parse_http_response(err_http, "super-secret-token").unwrap_err();
        assert!(!err.contains("super-secret-token"));
        assert!(err.contains("[REDACTED]"));
    }

    #[test]
    fn test_chunked_response_parsing() {
        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n23\r\n{\"jsonrpc\":\"2.0\",\"result\":[\"g1\"]}\r\n0\r\n\r\n";
        let res = parse_http_response(chunked, "s").unwrap();
        assert_eq!(res, json!(["g1"]));
    }

    #[test]
    fn test_scheduler_log_dedupes_unchanged_effective_state() {
        let mut inner = InnerState::default();
        let initial = SchedulerStatus {
            active: false,
            rule_id: None,
            label: None,
            action: BandwidthScheduleAction::Unlimited,
            limit_kbps: 0,
            manual_override: false,
            window_key: "disabled".to_string(),
        };

        // First observation emits.
        assert_eq!(
            take_state_change_log_message(&mut inner, false, &initial).as_deref(),
            Some("Schedule state updated (active=false, action=Unlimited, limit_kbps=0)")
        );
        // Consecutive identical effective state does not emit.
        assert!(take_state_change_log_message(&mut inner, false, &initial).is_none());

        // Non-effective field change (window_key) still does not emit.
        let same_effective = SchedulerStatus {
            window_key: "other".to_string(),
            ..initial.clone()
        };
        assert!(take_state_change_log_message(&mut inner, false, &same_effective).is_none());

        // Changing enabled state emits.
        assert!(take_state_change_log_message(&mut inner, true, &same_effective).is_some());
        assert!(take_state_change_log_message(&mut inner, true, &same_effective).is_none());

        // Changing active/action/limit_kbps emits.
        let limited = SchedulerStatus {
            active: true,
            action: BandwidthScheduleAction::Limit,
            limit_kbps: 512,
            ..same_effective
        };
        assert_eq!(
            take_state_change_log_message(&mut inner, true, &limited).as_deref(),
            Some("Schedule state updated (active=true, action=Limit, limit_kbps=512)")
        );
        assert!(take_state_change_log_message(&mut inner, true, &limited).is_none());
    }

    #[test]
    fn test_record_paused_gids_enforces_cap() {
        let state = BandwidthSchedulerState::default();
        let gids: Vec<String> = (0..(MAX_SCHEDULER_PAUSED_GIDS + 25))
            .map(|i| format!("gid-{}", i))
            .collect();
        record_paused_gids(&state, gids);
        let tracked = snapshot_paused_gids(&state);
        assert_eq!(tracked.len(), MAX_SCHEDULER_PAUSED_GIDS);

        // Re-recording already-tracked GIDs is a no-op and does not panic or exceed cap.
        record_paused_gids(&state, vec!["gid-0".to_string(), "gid-extra".to_string()]);
        assert_eq!(
            snapshot_paused_gids(&state).len(),
            MAX_SCHEDULER_PAUSED_GIDS
        );
    }

    #[test]
    fn test_scheduler_condvar_wake_on_config_change_and_shutdown() {
        let state = BandwidthSchedulerState::default();
        let mut gen = state.current_wake_generation();

        // Disabled scheduler wakes immediately on config change
        let state_cfg = state.clone();
        let handle = std::thread::spawn(move || {
            state_cfg.wait_for_next_wake(&mut gen, Duration::from_secs(60), || false)
        });
        std::thread::sleep(Duration::from_millis(20));
        let start = std::time::Instant::now();
        state.set_config_and_notify(
            BandwidthScheduleConfig {
                enabled: true,
                ..Default::default()
            },
            true,
        );
        let event = handle.join().expect("scheduler wake thread panicked");
        assert_eq!(event, SchedulerWakeEvent::ConfigChanged);
        assert!(start.elapsed() < Duration::from_millis(500));

        // Enabled scheduler wakes on tick timeout
        let mut gen_tick = state.current_wake_generation();
        let tick_start = std::time::Instant::now();
        let tick_event =
            state.wait_for_next_wake(&mut gen_tick, Duration::from_millis(40), || false);
        assert_eq!(tick_event, SchedulerWakeEvent::Tick);
        assert!(tick_start.elapsed() < Duration::from_millis(500));

        // Disabled scheduler wakes immediately on shutdown
        state.set_config_and_notify(
            BandwidthScheduleConfig {
                enabled: false,
                ..Default::default()
            },
            true,
        );
        let mut gen_shut = state.current_wake_generation();
        let state_shut = state.clone();
        let shut_handle = std::thread::spawn(move || {
            state_shut.wait_for_next_wake(&mut gen_shut, Duration::from_secs(60), || false)
        });
        std::thread::sleep(Duration::from_millis(20));
        let shut_start = std::time::Instant::now();
        state.notify_shutdown();
        let shut_event = shut_handle.join().expect("scheduler shutdown thread panicked");
        assert_eq!(shut_event, SchedulerWakeEvent::Shutdown);
        assert!(shut_start.elapsed() < Duration::from_millis(500));

        // Startup wait also unblocks immediately after shutdown
        let startup_start = std::time::Instant::now();
        assert!(!state.wait_for_startup(Duration::from_secs(10), || false));
        assert!(startup_start.elapsed() < Duration::from_millis(200));
    }

    #[test]
    fn test_scheduler_wake_enabled_matches_inner_config_under_concurrent_updates() {
        let state = BandwidthSchedulerState::default();
        let mut handles = Vec::new();
        for t in 0..4 {
            let s = state.clone();
            handles.push(std::thread::spawn(move || {
                for i in 0..100 {
                    let enabled = (t + i) % 2 == 0;
                    s.set_config_and_notify(
                        BandwidthScheduleConfig {
                            enabled,
                            ..Default::default()
                        },
                        true,
                    );
                }
            }));
        }
        for h in handles {
            h.join().expect("writer thread panicked");
        }
        let inner = state.inner.lock().unwrap();
        let wake = state.wake.0.lock().unwrap();
        assert_eq!(wake.enabled, inner.config.enabled);
    }
}
