use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

pub const MAX_LOG_ENTRIES: usize = 200;
const MAX_LOG_MESSAGE_BYTES: usize = 1024;

// ============================================================================
// Bounded Redacted Ring-Buffer Log
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticLogEntry {
    pub timestamp: String,
    pub level: String,
    pub target: String,
    pub message: String,
}

#[derive(Clone, Default)]
pub struct DiagnosticsLogBuffer {
    entries: Arc<Mutex<VecDeque<DiagnosticLogEntry>>>,
}

pub(super) fn current_home_dir() -> Option<String> {
    #[cfg(windows)]
    {
        std::env::var("USERPROFILE").ok().filter(|s| !s.is_empty())
    }
    #[cfg(not(windows))]
    {
        std::env::var("HOME").ok().filter(|s| !s.is_empty())
    }
}

/// Formats Unix seconds as `YYYY-MM-DD HH:MM:SS` using Howard Hinnant's
/// civil-from-days algorithm (zero external crates; fallback when OS localtime fails).
#[cfg(any(not(windows), test))]
pub(super) fn format_timestamp(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let day_secs = secs % 86_400;
    let hour = day_secs / 3600;
    let minute = (day_secs % 3600) / 60;
    let second = day_secs % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        year, m, d, hour, minute, second
    )
}

/// Returns the current OS local timestamp formatted as `YYYY-MM-DD HH:MM:SS` (no trailing `Z`).
pub(super) fn now_local_timestamp() -> String {
    #[cfg(unix)]
    {
        unsafe {
            let now = libc::time(std::ptr::null_mut());
            let mut tm = std::mem::MaybeUninit::<libc::tm>::zeroed();
            if !libc::localtime_r(&now, tm.as_mut_ptr()).is_null() {
                let tm = tm.assume_init();
                return format!(
                    "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
                    tm.tm_year + 1900,
                    tm.tm_mon + 1,
                    tm.tm_mday,
                    tm.tm_hour,
                    tm.tm_min,
                    tm.tm_sec
                );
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
            return format!(
                "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
                st.w_year, st.w_month, st.w_day, st.w_hour, st.w_minute, st.w_second
            );
        }
    }

    #[cfg(not(windows))]
    {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        format_timestamp(secs)
    }
}

pub(super) fn truncate_utf8(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...", &input[..end])
}

fn is_url_delim(b: u8) -> bool {
    matches!(
        b,
        b' ' | b'\t' | b'\r' | b'\n' | b'"' | b'\'' | b')' | b']' | b'}' | b'>'
    )
}

fn redact_urls(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut remaining = input;

    while let Some(scheme_pos) = remaining.find("://") {
        let prefix_end = scheme_pos + 3;
        out.push_str(&remaining[..prefix_end]);
        let after_scheme = &remaining[prefix_end..];

        let url_end = after_scheme
            .bytes()
            .position(is_url_delim)
            .unwrap_or(after_scheme.len());
        let url_body = &after_scheme[..url_end];

        // Redact authority userinfo (user:pass@ -> <redacted>@)
        let auth_end = url_body.find(['/', '?', '#']).unwrap_or(url_body.len());
        let authority = &url_body[..auth_end];
        if let Some(at_pos) = authority.rfind('@') {
            out.push_str("<redacted>@");
            out.push_str(&authority[at_pos + 1..]);
        } else {
            out.push_str(authority);
        }

        // Redact query string (?foo=bar -> ?<redacted>), keeping path and fragment delimiter
        let path_and_rest = &url_body[auth_end..];
        if let Some(q_pos) = path_and_rest.find('?') {
            out.push_str(&path_and_rest[..q_pos + 1]);
            out.push_str("<redacted>");
            if let Some(h_rel) = path_and_rest[q_pos + 1..].find('#') {
                out.push_str(&path_and_rest[q_pos + 1 + h_rel..]);
            }
        } else {
            out.push_str(path_and_rest);
        }

        remaining = &after_scheme[url_end..];
    }

    out.push_str(remaining);
    out
}

fn redact_header_values(input: &str) -> String {
    const HEADERS: &[&str] = &[
        "proxy-authorization:",
        "authorization:",
        "set-cookie:",
        "cookie:",
    ];
    const AUTH_SCHEMES: &[&str] = &["bearer", "basic", "digest", "token"];
    let lower = input.to_ascii_lowercase();
    let bytes = input.as_bytes();
    let lower_bytes = lower.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        let mut matched: Option<&str> = None;
        for h in HEADERS {
            let hb = h.as_bytes();
            if lower_bytes[i..].starts_with(hb) {
                let prev_ok = i == 0
                    || matches!(
                        bytes[i - 1],
                        b' ' | b'\t'
                            | b'\r'
                            | b'\n'
                            | b','
                            | b';'
                            | b'{'
                            | b'['
                            | b'('
                            | b'"'
                            | b'\''
                    );
                if prev_ok {
                    matched = Some(h);
                    break;
                }
            }
        }

        if let Some(h) = matched {
            let end_hdr = i + h.len();
            out.push_str(&input[i..end_hdr]);
            let mut j = end_hdr;
            while j < bytes.len() && (bytes[j] == b' ' || bytes[j] == b'\t') {
                out.push(bytes[j] as char);
                j += 1;
            }
            if *h == *"authorization:" || *h == *"proxy-authorization:" {
                // Preserve optional scheme word (e.g. Bearer/Basic/Digest) and redact remainder.
                let tok_start = j;
                while j < bytes.len()
                    && !matches!(
                        bytes[j],
                        b' ' | b'\t' | b'\r' | b'\n' | b';' | b',' | b'"' | b'}'
                    )
                {
                    j += 1;
                }
                let first_tok = lower[tok_start..j].to_string();
                if AUTH_SCHEMES.contains(&first_tok.as_str()) {
                    out.push_str(&input[tok_start..j]);
                    while j < bytes.len() && (bytes[j] == b' ' || bytes[j] == b'\t') {
                        out.push(bytes[j] as char);
                        j += 1;
                    }
                } else {
                    j = tok_start;
                }
                out.push_str("<redacted>");
                if first_tok == "digest" {
                    // Digest headers contain quoted comma-separated fields (realm, nonce, response).
                    while j < bytes.len() && !matches!(bytes[j], b'\r' | b'\n') {
                        j += 1;
                    }
                } else {
                    while j < bytes.len() && !matches!(bytes[j], b'\r' | b'\n' | b';' | b'"' | b'}')
                    {
                        j += 1;
                    }
                }
            } else {
                // Cookie / Set-Cookie: redact until line/header terminator
                out.push_str("<redacted>");
                while j < bytes.len() && !matches!(bytes[j], b'\r' | b'\n' | b'"' | b'}') {
                    j += 1;
                }
            }
            i = j;
        } else {
            let Some(ch) = input[i..].chars().next() else {
                break;
            };
            out.push(ch);
            i += ch.len_utf8();
        }
    }

    out
}

fn redact_bearer_tokens(input: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let bytes = input.as_bytes();
    let lower_bytes = lower.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if lower_bytes[i..].starts_with(b"bearer ") {
            let prev_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            if prev_ok {
                out.push_str(&input[i..i + 7]);
                out.push_str("<redacted>");
                let mut j = i + 7;
                while j < bytes.len() && !is_url_delim(bytes[j]) {
                    j += 1;
                }
                i = j;
                continue;
            }
        }
        let Some(ch) = input[i..].chars().next() else {
            break;
        };
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn redact_secret_kv(input: &str) -> String {
    const KEYS: &[&str] = &[
        "all-proxy-passwd",
        "proxy-password",
        "access-token",
        "access_token",
        "refresh-token",
        "refresh_token",
        "rpc-secret",
        "rpc_secret",
        "x-api-key",
        "api-key",
        "api_key",
        "password",
        "secret",
        "token",
    ];
    const FLAG_KEYS: &[&str] = &[
        "--all-proxy-passwd",
        "--proxy-password",
        "--rpc-secret",
        "--password",
    ];
    let lower = input.to_ascii_lowercase();
    let bytes = input.as_bytes();
    let lower_bytes = lower.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        // Space-separated CLI flags (e.g. `--rpc-secret s3cr3t`)
        let mut matched_flag_len: Option<usize> = None;
        for flag in FLAG_KEYS {
            let fb = flag.as_bytes();
            if lower_bytes[i..].starts_with(fb) {
                let prev_ok = i == 0
                    || matches!(
                        bytes[i - 1],
                        b' ' | b'\t' | b'\r' | b'\n' | b'"' | b'\'' | b'(' | b'['
                    );
                let after = i + fb.len();
                if prev_ok && after < bytes.len() && (bytes[after] == b' ' || bytes[after] == b'\t')
                {
                    matched_flag_len = Some(fb.len());
                    break;
                }
            }
        }
        if let Some(flag_len) = matched_flag_len {
            let flag_end = i + flag_len;
            out.push_str(&input[i..flag_end]);
            let mut j = flag_end;
            while j < bytes.len() && (bytes[j] == b' ' || bytes[j] == b'\t') {
                out.push(bytes[j] as char);
                j += 1;
            }
            let quote = if j < bytes.len() && matches!(bytes[j], b'"' | b'\'') {
                let q = bytes[j];
                out.push(q as char);
                j += 1;
                Some(q)
            } else {
                None
            };
            if input[j..].starts_with("<redacted>") {
                out.push_str("<redacted>");
                j += "<redacted>".len();
            } else {
                out.push_str("<redacted>");
                while j < bytes.len() {
                    let b = bytes[j];
                    if let Some(q) = quote {
                        if b == q {
                            break;
                        }
                    } else if matches!(
                        b,
                        b' ' | b'\t'
                            | b'\r'
                            | b'\n'
                            | b';'
                            | b','
                            | b')'
                            | b']'
                            | b'}'
                            | b'"'
                            | b'\''
                    ) {
                        break;
                    }
                    j += 1;
                }
            }
            if let Some(q) = quote {
                if j < bytes.len() && bytes[j] == q {
                    out.push(q as char);
                    j += 1;
                }
            }
            i = j;
            continue;
        }

        let mut matched_len: Option<usize> = None;
        for key in KEYS {
            let kb = key.as_bytes();
            if lower_bytes[i..].starts_with(kb) {
                let prev_ok = i == 0
                    || !matches!(bytes[i - 1], b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_');
                let after = i + kb.len();
                if prev_ok && after < bytes.len() {
                    // Handle optional closing quote before ':' or '=' for JSON keys
                    let mut sep_pos = after;
                    if bytes[sep_pos] == b'"' || bytes[sep_pos] == b'\'' {
                        sep_pos += 1;
                    }
                    while sep_pos < bytes.len() && bytes[sep_pos] == b' ' {
                        sep_pos += 1;
                    }
                    if sep_pos < bytes.len() && matches!(bytes[sep_pos], b'=' | b':') {
                        matched_len = Some(sep_pos + 1 - i);
                        break;
                    }
                }
            }
        }

        if let Some(prefix_len) = matched_len {
            let sep_end = i + prefix_len;
            out.push_str(&input[i..sep_end]);
            let mut j = sep_end;
            while j < bytes.len() && bytes[j] == b' ' {
                out.push(' ');
                j += 1;
            }
            let quote = if j < bytes.len() && matches!(bytes[j], b'"' | b'\'') {
                let q = bytes[j];
                out.push(q as char);
                j += 1;
                Some(q)
            } else {
                None
            };
            // Avoid double-redacting already redacted tokens
            if input[j..].starts_with("<redacted>") {
                out.push_str("<redacted>");
                j += "<redacted>".len();
            } else {
                out.push_str("<redacted>");
                while j < bytes.len() {
                    let b = bytes[j];
                    if let Some(q) = quote {
                        if b == q {
                            break;
                        }
                    } else if matches!(
                        b,
                        b' ' | b'\t'
                            | b'\r'
                            | b'\n'
                            | b','
                            | b';'
                            | b'&'
                            | b')'
                            | b']'
                            | b'}'
                            | b'"'
                            | b'\''
                    ) {
                        break;
                    }
                    j += 1;
                }
            }
            if let Some(q) = quote {
                if j < bytes.len() && bytes[j] == q {
                    out.push(q as char);
                    j += 1;
                }
            }
            i = j;
            continue;
        }

        let Some(ch) = input[i..].chars().next() else {
            break;
        };
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn redact_home_prefix(input: &str, home_dir: Option<&str>) -> String {
    let Some(raw_home) = home_dir else {
        return input.to_string();
    };
    let home = raw_home.trim_end_matches(['/', '\\']);
    if home.is_empty() || home == "/" {
        return input.to_string();
    }

    let mut out = String::with_capacity(input.len());
    let mut remaining = input;
    while let Some(pos) = remaining.find(home) {
        let after_pos = pos + home.len();
        let prev_ok = pos == 0
            || !matches!(
                remaining.as_bytes()[pos - 1],
                b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'-'
            );
        let next_ok = after_pos >= remaining.len()
            || matches!(
                remaining.as_bytes()[after_pos],
                b'/' | b'\\'
                    | b' '
                    | b'\t'
                    | b'\r'
                    | b'\n'
                    | b'"'
                    | b'\''
                    | b')'
                    | b']'
                    | b'}'
                    | b','
                    | b';'
                    | b':'
            );
        if prev_ok && next_ok {
            out.push_str(&remaining[..pos]);
            out.push('~');
            remaining = &remaining[after_pos..];
        } else {
            out.push_str(&remaining[..after_pos]);
            remaining = &remaining[after_pos..];
        }
    }
    out.push_str(remaining);
    out
}

/// Strips secrets, auth/cookie headers, bearer tokens, URL query strings,
/// URL userinfo credentials, control characters, and `$HOME` prefixes.
pub fn redact_log_line(line: &str, home_dir: Option<&str>) -> String {
    let cleaned: String = line
        .chars()
        .map(|c| match c {
            '\n' | '\r' => c,
            c if c.is_control() => ' ',
            c => c,
        })
        .collect();
    let step1 = redact_urls(&cleaned);
    let step2 = redact_header_values(&step1);
    let step3 = redact_bearer_tokens(&step2);
    let step4 = redact_secret_kv(&step3);
    let step5 = redact_home_prefix(&step4, home_dir);
    let single_line: String = step5
        .chars()
        .map(|c| if c == '\r' || c == '\n' { ' ' } else { c })
        .collect();
    truncate_utf8(single_line.trim(), MAX_LOG_MESSAGE_BYTES)
}

impl DiagnosticsLogBuffer {
    pub fn push(&self, level: &str, target: &str, message: &str) {
        let home = current_home_dir();
        self.push_with_home(level, target, message, home.as_deref());
    }

    pub fn push_with_home(&self, level: &str, target: &str, message: &str, home_dir: Option<&str>) {
        let entry = DiagnosticLogEntry {
            timestamp: now_local_timestamp(),
            level: level.to_ascii_lowercase(),
            target: target.to_string(),
            message: redact_log_line(message, home_dir),
        };
        let mut guard = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        while guard.len() >= MAX_LOG_ENTRIES {
            guard.pop_front();
        }
        guard.push_back(entry);
    }

    pub fn entries(&self) -> Vec<DiagnosticLogEntry> {
        let guard = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        guard.iter().cloned().collect()
    }
}

