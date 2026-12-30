use std::collections::VecDeque;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri_plugin_http::reqwest;

use crate::aria2::{Aria2BinaryChoice, Aria2Config, Aria2ErrorState};
use crate::bridge::generate_ephemeral_token;
use crate::native_messaging;
use crate::net_security::{validate_public_url_syntax, PublicIpOnlyResolver};
use crate::sidecars::{self, YtdlpBinarySource};

pub const MAX_LOG_ENTRIES: usize = 200;
const MAX_LOG_MESSAGE_BYTES: usize = 1024;
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_PROBE_OUTPUT_BYTES: usize = 4096;

const ALLOWED_GITHUB_HOSTS: &[&str] = &[
    "api.github.com",
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];
const ALLOWED_GITHUB_API_HOSTS: &[&str] = &["api.github.com"];
const MAX_GITHUB_JSON_BYTES: usize = 1024 * 1024; // 1 MiB
const MAX_YTDLP_BINARY_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB
const GITHUB_API_TIMEOUT: Duration = Duration::from_secs(10);
const YTDLP_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);
const YTDLP_LATEST_RELEASE_URL: &str = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest";
const YTDLP_RELEASE_DOWNLOAD_PREFIX: &str = "https://github.com/yt-dlp/yt-dlp/releases/download/";
const PDM_LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/sakibtamim/purrfect-download-manager/releases/latest";
const PDM_RELEASE_URL_PREFIX: &str = "https://github.com/sakibtamim/purrfect-download-manager/";
const YTDLP_WRITE_FLUSH_BYTES: usize = 256 * 1024;

static YTDLP_OP_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

struct YtdlpOpGuard;

impl YtdlpOpGuard {
    fn try_acquire() -> Result<Self, String> {
        if YTDLP_OP_IN_PROGRESS
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            Ok(Self)
        } else {
            Err("yt-dlp update already in progress".to_string())
        }
    }
}

impl Drop for YtdlpOpGuard {
    fn drop(&mut self) {
        YTDLP_OP_IN_PROGRESS.store(false, Ordering::Release);
    }
}

// ============================================================================
// Pure-Rust FIPS 180-4 SHA-256
// ============================================================================

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const SHA256_H0: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

#[derive(Clone)]
pub struct Sha256 {
    state: [u32; 8],
    buffer: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Default for Sha256 {
    fn default() -> Self {
        Self::new()
    }
}

impl Sha256 {
    pub fn new() -> Self {
        Self {
            state: SHA256_H0,
            buffer: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    pub fn update(&mut self, data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        let mut offset = 0;

        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buffer[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            offset += take;
            if self.buf_len == 64 {
                let block = self.buffer;
                Self::compress(&mut self.state, &block);
                self.buf_len = 0;
            }
        }

        while offset + 64 <= data.len() {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[offset..offset + 64]);
            Self::compress(&mut self.state, &block);
            offset += 64;
        }

        let rem = data.len() - offset;
        if rem > 0 {
            self.buffer[..rem].copy_from_slice(&data[offset..]);
            self.buf_len = rem;
        }
    }

    pub fn finalize(mut self) -> [u8; 32] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buffer[self.buf_len] = 0x80;
        self.buf_len += 1;

        if self.buf_len > 56 {
            self.buffer[self.buf_len..64].fill(0);
            let block = self.buffer;
            Self::compress(&mut self.state, &block);
            self.buf_len = 0;
        }

        self.buffer[self.buf_len..56].fill(0);
        self.buffer[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buffer;
        Self::compress(&mut self.state, &block);

        let mut digest = [0u8; 32];
        for (i, word) in self.state.iter().enumerate() {
            digest[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
        }
        digest
    }

    pub fn finalize_hex(self) -> String {
        let digest = self.finalize();
        let mut out = String::with_capacity(64);
        for b in digest {
            out.push_str(&format!("{:02x}", b));
        }
        out
    }

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for (i, word) in w.iter_mut().take(16).enumerate() {
            *word = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;

        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }
}

#[cfg(test)]
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.finalize_hex()
}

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

fn current_home_dir() -> Option<String> {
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
fn format_timestamp(secs: u64) -> String {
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
fn now_local_timestamp() -> String {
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

fn truncate_utf8(input: &str, max_bytes: usize) -> String {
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

// ============================================================================
// GitHub Host Allowlist & Client Builder
// ============================================================================

pub fn is_allowed_host(host: &str, allowlist: &[&str]) -> bool {
    let normalized = host.trim().trim_end_matches('.').to_ascii_lowercase();
    allowlist.iter().any(|allowed| normalized == *allowed)
}

#[cfg(test)]
pub fn is_allowed_github_host(host: &str) -> bool {
    is_allowed_host(host, ALLOWED_GITHUB_HOSTS)
}

fn validate_allowed_https_url(raw_url: &str, allowlist: &[&str]) -> Result<reqwest::Url, String> {
    let parsed = validate_public_url_syntax(raw_url)?;
    if parsed.scheme() != "https" {
        return Err(format!(
            "Disallowed URL scheme '{}' (HTTPS required)",
            parsed.scheme()
        ));
    }
    if let Some(port) = parsed.port() {
        if port != 443 {
            return Err(format!("Disallowed non-default port {} for HTTPS", port));
        }
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "URL is missing host".to_string())?;
    if !is_allowed_host(host, allowlist) {
        return Err(format!("Blocked request to disallowed host '{}'", host));
    }
    Ok(parsed)
}

fn build_github_client(
    timeout: Duration,
    max_redirects: usize,
    allowlist: &'static [&'static str],
) -> Result<reqwest::Client, String> {
    let redirect_policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= max_redirects {
            return attempt.stop();
        }
        if validate_allowed_https_url(attempt.url().as_str(), allowlist).is_ok() {
            attempt.follow()
        } else {
            attempt.error("Blocked redirect outside allowed GitHub host list")
        }
    });

    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(timeout)
        .no_proxy()
        .dns_resolver(Arc::new(PublicIpOnlyResolver))
        .redirect(redirect_policy)
        .user_agent(format!(
            "purrfect-download-manager/{}",
            env!("CARGO_PKG_VERSION")
        ))
        .build()
        .map_err(|e| format!("Failed to build HTTPS client: {}", e))
}

async fn read_response_bytes_bounded(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if let Some(len) = resp.content_length() {
        if len > max_bytes as u64 {
            return Err(format!(
                "Response exceeded maximum allowed size ({} bytes)",
                max_bytes
            ));
        }
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Failed reading response body: {}", e))?
    {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!(
                "Response exceeded maximum allowed size ({} bytes)",
                max_bytes
            ));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

// ============================================================================
// SHA2-256SUMS Parsing & Asset Selection
// ============================================================================

pub fn parse_sha256_sums_for_asset(sums_content: &str, asset_name: &str) -> Result<String, String> {
    if asset_name.is_empty()
        || asset_name.contains(['/', '\\', '\0'])
        || asset_name == "."
        || asset_name == ".."
        || asset_name.contains("..")
    {
        return Err(format!("Invalid asset name '{}'", asset_name));
    }

    let mut matched: Option<String> = None;

    for raw_line in sums_content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.splitn(2, |c: char| c.is_ascii_whitespace());
        let Some(hash_raw) = parts.next() else {
            continue;
        };
        let Some(rest) = parts.next() else {
            continue;
        };
        let filename_raw = rest.trim_start().trim_start_matches('*');
        if filename_raw.is_empty() {
            continue;
        }
        if filename_raw == asset_name {
            // Reject any path traversal or path separators even if somehow matching
            if filename_raw.contains(['/', '\\', '\0']) || filename_raw.contains("..") {
                return Err("Checksum file contains unsafe path entry".to_string());
            }
            if hash_raw.len() != 64 || !hash_raw.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(format!(
                    "Malformed SHA-256 digest for asset '{}'",
                    asset_name
                ));
            }
            let normalized = hash_raw.to_ascii_lowercase();
            if let Some(ref existing) = matched {
                if existing != &normalized {
                    return Err(format!(
                        "Conflicting duplicate SHA-256 entries for asset '{}'",
                        asset_name
                    ));
                }
            } else {
                matched = Some(normalized);
            }
        }
    }

    matched.ok_or_else(|| format!("SHA2-256SUMS missing digest for asset '{}'", asset_name))
}

pub fn select_ytdlp_asset_name(os: &str, arch: &str) -> Result<&'static str, String> {
    match (os, arch) {
        ("linux", "x86_64") => Ok("yt-dlp_linux"),
        ("linux", "aarch64") => Ok("yt-dlp_linux_aarch64"),
        ("macos", _) => Ok("yt-dlp_macos"),
        ("windows", _) => Ok("yt-dlp.exe"),
        _ => Err(format!(
            "Unsupported platform for managed yt-dlp updates: {}/{}",
            os, arch
        )),
    }
}

// ============================================================================
// Semver Comparison (Read-Only PDM Release Check)
// ============================================================================

#[derive(Debug, PartialEq, Eq)]
struct ParsedSemver {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: Option<String>,
}

fn parse_semver(raw: &str) -> Option<ParsedSemver> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let no_build = stripped.split('+').next()?;
    let (core, pre) = match no_build.split_once('-') {
        Some((c, p)) if !p.is_empty() => (c, Some(p.to_string())),
        Some(_) => return None,
        None => (no_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(ParsedSemver {
        major,
        minor,
        patch,
        prerelease: pre,
    })
}

fn compare_prerelease(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let mut ia = a.split('.');
    let mut ib = b.split('.');
    loop {
        match (ia.next(), ib.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(pa), Some(pb)) => {
                if pa == pb {
                    continue;
                }
                let na = pa.parse::<u64>();
                let nb = pb.parse::<u64>();
                let ord = match (na, nb) {
                    (Ok(x), Ok(y)) => x.cmp(&y),
                    (Ok(_), Err(_)) => Ordering::Less,
                    (Err(_), Ok(_)) => Ordering::Greater,
                    (Err(_), Err(_)) => pa.cmp(pb),
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
        }
    }
}

pub fn is_newer_semver(current: &str, latest: &str) -> bool {
    use std::cmp::Ordering;
    let (Some(cur), Some(lat)) = (parse_semver(current), parse_semver(latest)) else {
        return false;
    };
    match (lat.major, lat.minor, lat.patch).cmp(&(cur.major, cur.minor, cur.patch)) {
        Ordering::Greater => true,
        Ordering::Less => false,
        Ordering::Equal => match (&cur.prerelease, &lat.prerelease) {
            (Some(_), None) => true,
            (None, Some(_)) => false,
            (None, None) => false,
            (Some(cp), Some(lp)) => compare_prerelease(lp, cp) == Ordering::Greater,
        },
    }
}

// ============================================================================
// Subprocess Version Probing (2s Strict Timeout)
// ============================================================================

pub(crate) fn run_probe_with_timeout(
    program: &Path,
    args: &[&str],
    timeout: Duration,
) -> Option<String> {
    let mut cmd = std::process::Command::new(program);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let mut child = cmd.spawn().ok()?;
    let stdout_pipe = child.stdout.take()?;
    let stderr_pipe = child.stderr.take();

    let (tx_out, rx_out) = std::sync::mpsc::sync_channel::<Vec<u8>>(1);
    std::thread::spawn(move || {
        let mut reader = stdout_pipe;
        let mut buf = Vec::new();
        let _ = (&mut reader)
            .take(MAX_PROBE_OUTPUT_BYTES as u64)
            .read_to_end(&mut buf);
        let _ = tx_out.send(buf);
        let mut sink = [0u8; 1024];
        while let Ok(n) = reader.read(&mut sink) {
            if n == 0 {
                break;
            }
        }
    });

    let rx_err = stderr_pipe.map(|pipe| {
        let (tx_err, rx_err) = std::sync::mpsc::sync_channel::<Vec<u8>>(1);
        std::thread::spawn(move || {
            let mut reader = pipe;
            let mut buf = Vec::new();
            let _ = (&mut reader)
                .take(MAX_PROBE_OUTPUT_BYTES as u64)
                .read_to_end(&mut buf);
            let _ = tx_err.send(buf);
            let mut sink = [0u8; 1024];
            while let Ok(n) = reader.read(&mut sink) {
                if n == 0 {
                    break;
                }
            }
        });
        rx_err
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait().ok()? {
            Some(st) => break st,
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            None => std::thread::sleep(Duration::from_millis(20)),
        }
    };

    if !status.success() {
        return None;
    }

    let remaining = deadline.saturating_duration_since(Instant::now());
    let stdout_buf = rx_out.recv_timeout(remaining).ok().unwrap_or_default();
    let stdout = String::from_utf8_lossy(&stdout_buf).trim().to_string();
    if !stdout.is_empty() {
        return Some(stdout);
    }
    if let Some(rx) = rx_err {
        let rem2 = deadline.saturating_duration_since(Instant::now());
        if let Ok(err_buf) = rx.recv_timeout(rem2) {
            let stderr = String::from_utf8_lossy(&err_buf).trim().to_string();
            if !stderr.is_empty() {
                return Some(stderr);
            }
        }
    }
    None
}

pub fn parse_aria2_version_string(output: &str) -> Option<String> {
    crate::aria2::parse_aria2_version(output)
        .map(|(maj, min, pat)| format!("{}.{}.{}", maj, min, pat))
}

pub fn parse_ytdlp_version_string(output: &str) -> Option<String> {
    output
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|s| truncate_utf8(s, 64))
}

pub fn parse_ffmpeg_version_string(output: &str) -> Option<String> {
    for line in output.lines() {
        let trimmed = line.trim();
        let lower = trimmed.to_ascii_lowercase();
        if let Some(idx) = lower.find("ffmpeg version ") {
            let rest = trimmed[idx + "ffmpeg version ".len()..].trim();
            if let Some(token) = rest.split_whitespace().next() {
                return Some(truncate_utf8(token, 64));
            }
        }
    }
    None
}

pub fn parse_node_version_string(output: &str) -> Option<String> {
    output
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|s| {
            let stripped = s.strip_prefix('v').unwrap_or(s);
            truncate_utf8(stripped, 64)
        })
}

pub fn parse_deno_version_string(output: &str) -> Option<String> {
    for line in output.lines() {
        let trimmed = line.trim();
        let lower = trimmed.to_ascii_lowercase();
        if let Some(idx) = lower.find("deno ") {
            let rest = trimmed[idx + "deno ".len()..].trim();
            if let Some(token) = rest.split_whitespace().next() {
                return Some(truncate_utf8(token, 64));
            }
        }
    }
    None
}

fn find_executable_on_path(names: &[&str]) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for name in names {
            let candidate = dir.join(name);
            if sidecars::is_usable_sidecar_binary(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

// ============================================================================
// Serializable Report / Result Types
// ============================================================================

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BinarySource {
    Managed,
    Bundled,
    System,
    Missing,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryDiagnostic {
    pub name: String,
    pub source: BinarySource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeMessagingSummary {
    pub registered: bool,
    pub host_name: String,
    pub manifest_count: usize,
    pub extra_origin_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtdlpManagedOverrideStatus {
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsReport {
    pub app_version: String,
    pub platform: String,
    pub arch: String,
    pub aria2_port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aria2_error: Option<String>,
    pub binaries: Vec<BinaryDiagnostic>,
    pub native_messaging: NativeMessagingSummary,
    pub ytdlp_managed_override: YtdlpManagedOverrideStatus,
    pub logs: Vec<DiagnosticLogEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YtdlpUpdateResult {
    pub version: String,
    pub path: String,
    pub sha256: String,
    pub source: BinarySource,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PdmReleaseCheck {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub release_url: String,
}

// ============================================================================
// Probe Helpers
// ============================================================================

fn probe_aria2_diagnostic() -> BinaryDiagnostic {
    let choice = crate::aria2::select_aria2_binary();
    let (source, path) = match choice {
        Aria2BinaryChoice::System(p) => (BinarySource::System, Some(p)),
        Aria2BinaryChoice::Sidecar => {
            if let Some(side) = sidecars::resolve_sidecar_binary_path("pdm-aria2c")
                .filter(|p| sidecars::is_usable_sidecar_binary(p))
            {
                (BinarySource::Bundled, Some(side))
            } else {
                #[cfg(windows)]
                let names = &["aria2c.exe", "aria2c"];
                #[cfg(not(windows))]
                let names = &["aria2c"];
                if let Some(sys) = find_executable_on_path(names) {
                    (BinarySource::System, Some(sys))
                } else {
                    (BinarySource::Missing, None)
                }
            }
        }
    };
    let version = path
        .as_deref()
        .and_then(|p| run_probe_with_timeout(p, &["--version"], PROBE_TIMEOUT))
        .and_then(|out| parse_aria2_version_string(&out));
    BinaryDiagnostic {
        name: "aria2c".to_string(),
        source,
        path: path.map(|p| sidecars::path_for_cli(&p)),
        version,
    }
}

fn probe_ytdlp_diagnostic(
    managed_path: Option<&Path>,
) -> (BinaryDiagnostic, YtdlpManagedOverrideStatus) {
    let bundled_path = sidecars::resolve_sidecar_binary_path("pdm-yt-dlp");
    #[cfg(windows)]
    let sys_names = &["yt-dlp.exe", "yt-dlp"];
    #[cfg(not(windows))]
    let sys_names = &["yt-dlp"];
    let system_path = find_executable_on_path(sys_names);

    let selection = sidecars::resolve_ytdlp_binary_order(
        managed_path,
        bundled_path.as_deref(),
        system_path.as_deref(),
    );

    let (source, path) = match selection {
        YtdlpBinarySource::Managed(p) => (BinarySource::Managed, Some(p)),
        YtdlpBinarySource::Bundled(p) => (BinarySource::Bundled, Some(p)),
        YtdlpBinarySource::System(p) => (BinarySource::System, Some(p)),
        YtdlpBinarySource::Missing => (BinarySource::Missing, None),
    };

    let version = path
        .as_deref()
        .and_then(|p| run_probe_with_timeout(p, &["--version"], PROBE_TIMEOUT))
        .and_then(|out| parse_ytdlp_version_string(&out));

    let managed_status = if source == BinarySource::Managed {
        YtdlpManagedOverrideStatus {
            active: true,
            path: path.as_ref().map(|p| sidecars::path_for_cli(p)),
            version: version.clone(),
        }
    } else {
        YtdlpManagedOverrideStatus {
            active: false,
            path: None,
            version: None,
        }
    };

    let diag = BinaryDiagnostic {
        name: "yt-dlp".to_string(),
        source,
        path: path.map(|p| sidecars::path_for_cli(&p)),
        version,
    };
    (diag, managed_status)
}

fn probe_ffmpeg_diagnostic() -> BinaryDiagnostic {
    let (source, path) = if let Some(side) = sidecars::resolve_sidecar_binary_path("pdm-ffmpeg")
        .filter(|p| sidecars::is_usable_sidecar_binary(p))
    {
        (BinarySource::Bundled, Some(side))
    } else {
        #[cfg(windows)]
        let names = &["ffmpeg.exe", "ffmpeg"];
        #[cfg(not(windows))]
        let names = &["ffmpeg"];
        if let Some(sys) = find_executable_on_path(names) {
            (BinarySource::System, Some(sys))
        } else {
            (BinarySource::Missing, None)
        }
    };
    let version = path
        .as_deref()
        .and_then(|p| run_probe_with_timeout(p, &["-version"], PROBE_TIMEOUT))
        .and_then(|out| parse_ffmpeg_version_string(&out));
    BinaryDiagnostic {
        name: "ffmpeg".to_string(),
        source,
        path: path.as_deref().map(sidecars::path_for_cli),
        version,
    }
}

fn probe_node_diagnostic() -> BinaryDiagnostic {
    #[cfg(windows)]
    let names = &["node.exe", "node.cmd", "node"];
    #[cfg(not(windows))]
    let names = &["node"];
    let path = find_executable_on_path(names);
    let source = if path.is_some() {
        BinarySource::System
    } else {
        BinarySource::Missing
    };
    let version = path
        .as_deref()
        .and_then(|p| run_probe_with_timeout(p, &["--version"], PROBE_TIMEOUT))
        .and_then(|out| parse_node_version_string(&out));
    BinaryDiagnostic {
        name: "node".to_string(),
        source,
        path: path.as_deref().map(sidecars::path_for_cli),
        version,
    }
}

fn probe_deno_diagnostic() -> Option<BinaryDiagnostic> {
    #[cfg(windows)]
    let names = &["deno.exe", "deno"];
    #[cfg(not(windows))]
    let names = &["deno"];
    let path = find_executable_on_path(names)?;
    let version = run_probe_with_timeout(&path, &["--version"], PROBE_TIMEOUT)
        .and_then(|out| parse_deno_version_string(&out));
    Some(BinaryDiagnostic {
        name: "deno".to_string(),
        source: BinarySource::System,
        path: Some(sidecars::path_for_cli(&path)),
        version,
    })
}

// ============================================================================
// Managed Temp File Cleanup Guard
// ============================================================================

struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

// ============================================================================
// Tauri IPC Commands
// ============================================================================

#[tauri::command]
pub async fn get_diagnostics_report(
    app: tauri::AppHandle,
    aria2_cfg: tauri::State<'_, Aria2Config>,
    aria2_error: tauri::State<'_, Aria2ErrorState>,
    log_buf: tauri::State<'_, DiagnosticsLogBuffer>,
) -> Result<DiagnosticsReport, String> {
    let aria2_port = aria2_cfg.port;
    let home = current_home_dir();
    let redacted_error = aria2_error
        .0
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
        .map(|msg| redact_log_line(&msg, home.as_deref()));

    let nm_summary = match native_messaging::get_native_messaging_status(app.clone()) {
        Ok(status) => NativeMessagingSummary {
            registered: status.registered,
            host_name: status.host_name,
            manifest_count: status.manifest_paths.len(),
            extra_origin_count: status.extra_origins.len(),
        },
        Err(err) => {
            log_buf.push(
                "warn",
                "diagnostics",
                &format!("Native messaging probe failed: {}", err),
            );
            NativeMessagingSummary {
                registered: false,
                host_name: String::new(),
                manifest_count: 0,
                extra_origin_count: 0,
            }
        }
    };

    let managed_ytdlp_candidate = sidecars::managed_ytdlp_path(&app);
    let (binaries, ytdlp_managed_override) = tauri::async_runtime::spawn_blocking(move || {
        let aria2_diag = probe_aria2_diagnostic();
        let (ytdlp_diag, ytdlp_override) =
            probe_ytdlp_diagnostic(managed_ytdlp_candidate.as_deref());
        let ffmpeg_diag = probe_ffmpeg_diagnostic();
        let node_diag = probe_node_diagnostic();
        let mut bins = vec![aria2_diag, ytdlp_diag, ffmpeg_diag, node_diag];
        if let Some(deno_diag) = probe_deno_diagnostic() {
            bins.push(deno_diag);
        }
        (bins, ytdlp_override)
    })
    .await
    .map_err(|e| format!("Diagnostics probe task failed: {}", e))?;

    Ok(DiagnosticsReport {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        aria2_port,
        aria2_error: redacted_error,
        binaries,
        native_messaging: nm_summary,
        ytdlp_managed_override,
        logs: log_buf.entries(),
    })
}

#[derive(Deserialize)]
struct GitHubRelease {
    tag_name: Option<String>,
    html_url: Option<String>,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

#[derive(Deserialize)]
struct GitHubAsset {
    name: String,
    browser_download_url: String,
}

fn validate_ytdlp_release_download_url(raw_url: &str) -> Result<reqwest::Url, String> {
    let parsed = validate_allowed_https_url(raw_url, ALLOWED_GITHUB_HOSTS)?;
    if !parsed.as_str().starts_with(YTDLP_RELEASE_DOWNLOAD_PREFIX) {
        return Err(
            "yt-dlp release download URL failed expected repository prefix validation".to_string(),
        );
    }
    Ok(parsed)
}

fn ensure_parent_dir_not_symlink(target_path: &Path) -> Result<bool, String> {
    let Some(parent) = target_path.parent() else {
        return Err("Managed yt-dlp path missing parent directory".to_string());
    };
    match fs::symlink_metadata(parent) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(
                    "Refusing to access managed yt-dlp inside symlinked or non-directory parent"
                        .to_string(),
                );
            }
            Ok(true)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(format!(
            "Failed to inspect managed yt-dlp parent directory: {}",
            err
        )),
    }
}

fn remove_managed_ytdlp_at(target_path: &Path) -> Result<bool, String> {
    if !ensure_parent_dir_not_symlink(target_path)? {
        return Ok(false);
    }
    let meta = match fs::symlink_metadata(target_path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(format!("Failed to inspect managed yt-dlp path: {}", err)),
    };
    if !meta.file_type().is_file() {
        return Err("Refusing to remove symlinked or non-regular managed yt-dlp path".to_string());
    }
    fs::remove_file(target_path)
        .map_err(|e| format!("Failed to remove managed yt-dlp override: {}", e))?;
    Ok(true)
}

#[tauri::command]
pub async fn update_ytdlp_managed(
    app: tauri::AppHandle,
    log_buf: tauri::State<'_, DiagnosticsLogBuffer>,
) -> Result<YtdlpUpdateResult, String> {
    let _op_guard = YtdlpOpGuard::try_acquire()?;
    let asset_name = select_ytdlp_asset_name(std::env::consts::OS, std::env::consts::ARCH)?;
    let target_path = sidecars::managed_ytdlp_path(&app)
        .ok_or_else(|| "Failed to resolve app_local_data_dir for managed yt-dlp".to_string())?;
    let bin_dir = target_path
        .parent()
        .ok_or_else(|| "Managed yt-dlp path missing parent directory".to_string())?
        .to_path_buf();

    let api_client = build_github_client(GITHUB_API_TIMEOUT, 3, ALLOWED_GITHUB_API_HOSTS)?;
    let dl_client = build_github_client(YTDLP_DOWNLOAD_TIMEOUT, 5, ALLOWED_GITHUB_HOSTS)?;

    let release_url =
        validate_allowed_https_url(YTDLP_LATEST_RELEASE_URL, ALLOWED_GITHUB_API_HOSTS)?;
    let release_resp = api_client
        .get(release_url)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch yt-dlp release metadata: {}", e))?;
    if !release_resp.status().is_success() {
        return Err(format!(
            "GitHub API returned status {} for yt-dlp release",
            release_resp.status()
        ));
    }
    let release_bytes = read_response_bytes_bounded(release_resp, MAX_GITHUB_JSON_BYTES).await?;
    let release: GitHubRelease = serde_json::from_slice(&release_bytes)
        .map_err(|e| format!("Failed to parse yt-dlp release metadata: {}", e))?;

    let asset = release
        .assets
        .iter()
        .find(|a| a.name == asset_name)
        .ok_or_else(|| format!("Release does not contain expected asset '{}'", asset_name))?;
    let sums_asset = release
        .assets
        .iter()
        .find(|a| a.name == "SHA2-256SUMS")
        .ok_or_else(|| {
            "Release is missing SHA2-256SUMS; refusing unverified download".to_string()
        })?;

    let asset_url = validate_ytdlp_release_download_url(&asset.browser_download_url)?;
    let sums_url = validate_ytdlp_release_download_url(&sums_asset.browser_download_url)?;

    // Fetch and parse SHA2-256SUMS (fail closed)
    let sums_resp = dl_client
        .get(sums_url)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch SHA2-256SUMS: {}", e))?;
    if !sums_resp.status().is_success() {
        return Err(format!(
            "Failed to download SHA2-256SUMS (status {})",
            sums_resp.status()
        ));
    }
    let sums_bytes = read_response_bytes_bounded(sums_resp, MAX_GITHUB_JSON_BYTES).await?;
    let sums_text = String::from_utf8(sums_bytes)
        .map_err(|_| "SHA2-256SUMS was not valid UTF-8".to_string())?;
    let expected_sha256 = parse_sha256_sums_for_asset(&sums_text, asset_name)?;

    // Prepare 0700 bin/ directory and 0600 temp file inside spawn_blocking (refusing symlinks)
    let nonce = generate_ephemeral_token()?;
    let tmp_path = bin_dir.join(format!(".yt-dlp.{}.tmp", nonce));
    let bin_dir_for_setup = bin_dir.clone();
    let tmp_path_for_setup = tmp_path.clone();
    let tmp_file = tauri::async_runtime::spawn_blocking(move || -> Result<fs::File, String> {
        sidecars::ensure_managed_bin_dir(&bin_dir_for_setup)?;
        let mut open_opts = fs::OpenOptions::new();
        open_opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open_opts.mode(0o600);
        }
        open_opts
            .open(&tmp_path_for_setup)
            .map_err(|e| format!("Failed to create temp file for yt-dlp update: {}", e))
    })
    .await
    .map_err(|e| format!("yt-dlp temp setup task failed: {}", e))??;
    let mut tmp_guard = TempFileGuard::new(tmp_path.clone());

    // Stream binary in buffered chunks via spawn_blocking while computing SHA-256
    let mut bin_resp = dl_client
        .get(asset_url)
        .send()
        .await
        .map_err(|e| format!("Failed to download yt-dlp binary: {}", e))?;
    if !bin_resp.status().is_success() {
        return Err(format!(
            "Failed to download yt-dlp binary (status {})",
            bin_resp.status()
        ));
    }
    if let Some(len) = bin_resp.content_length() {
        if len > MAX_YTDLP_BINARY_BYTES {
            return Err(format!(
                "yt-dlp binary exceeds maximum allowed size ({} MiB)",
                MAX_YTDLP_BINARY_BYTES / (1024 * 1024)
            ));
        }
    }

    let mut file_slot = Some(tmp_file);
    let mut pending = Vec::with_capacity(YTDLP_WRITE_FLUSH_BYTES);
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;

    while let Some(chunk) = bin_resp
        .chunk()
        .await
        .map_err(|e| format!("Failed reading yt-dlp binary stream: {}", e))?
    {
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded > MAX_YTDLP_BINARY_BYTES {
            return Err(format!(
                "yt-dlp binary exceeds maximum allowed size ({} MiB)",
                MAX_YTDLP_BINARY_BYTES / (1024 * 1024)
            ));
        }
        hasher.update(&chunk);
        pending.extend_from_slice(&chunk);
        if pending.len() >= YTDLP_WRITE_FLUSH_BYTES {
            let mut file = file_slot
                .take()
                .ok_or_else(|| "Internal error: temp file handle missing".to_string())?;
            let buf = std::mem::take(&mut pending);
            file = tauri::async_runtime::spawn_blocking(move || -> Result<fs::File, String> {
                file.write_all(&buf)
                    .map_err(|e| format!("Failed writing yt-dlp temp file: {}", e))?;
                Ok(file)
            })
            .await
            .map_err(|e| format!("yt-dlp write task failed: {}", e))??;
            file_slot = Some(file);
        }
    }

    let actual_sha256 = hasher.finalize_hex();
    let remaining_buf = pending;
    let file_to_finish = file_slot
        .take()
        .ok_or_else(|| "Internal error: temp file handle missing".to_string())?;
    let expected_for_verify = expected_sha256.clone();
    let actual_for_verify = actual_sha256.clone();
    let tmp_path_for_finalize = tmp_path.clone();
    let target_path_for_finalize = target_path.clone();

    let finalize_res = tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let mut f = file_to_finish;
        if !remaining_buf.is_empty() {
            f.write_all(&remaining_buf)
                .map_err(|e| format!("Failed writing yt-dlp temp file: {}", e))?;
        }
        f.sync_all()
            .map_err(|e| format!("Failed syncing yt-dlp temp file: {}", e))?;
        drop(f);

        if actual_for_verify != expected_for_verify {
            return Err(format!(
                "SHA-256 verification failed for yt-dlp (expected {}, got {})",
                expected_for_verify, actual_for_verify
            ));
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp_path_for_finalize, fs::Permissions::from_mode(0o755))
                .map_err(|e| format!("Failed to mark yt-dlp executable: {}", e))?;
        }

        let probed_version =
            run_probe_with_timeout(&tmp_path_for_finalize, &["--version"], PROBE_TIMEOUT)
                .and_then(|out| parse_ytdlp_version_string(&out))
                .ok_or_else(|| {
                    "Downloaded yt-dlp binary failed '--version' verification probe".to_string()
                })?;

        if !ensure_parent_dir_not_symlink(&target_path_for_finalize)? {
            return Err("Managed yt-dlp parent directory disappeared before install".to_string());
        }
        if let Ok(meta) = fs::symlink_metadata(&target_path_for_finalize) {
            if !meta.file_type().is_file() {
                return Err(
                    "Refusing to overwrite symlinked or non-regular managed yt-dlp path"
                        .to_string(),
                );
            }
        }

        fs::rename(&tmp_path_for_finalize, &target_path_for_finalize)
            .map_err(|e| format!("Failed to install managed yt-dlp binary: {}", e))?;
        Ok(probed_version)
    })
    .await
    .map_err(|e| format!("yt-dlp verification/install task failed: {}", e))?;

    let probed_version = match finalize_res {
        Ok(v) => v,
        Err(err) => {
            if err.starts_with("SHA-256 verification failed") {
                log_buf.push("error", "ytdlp", &err);
            }
            return Err(err);
        }
    };
    tmp_guard.disarm();

    let path_str = sidecars::path_for_cli(&target_path);
    log_buf.push(
        "info",
        "ytdlp",
        &format!(
            "Installed managed yt-dlp {} (sha256:{}...)",
            probed_version,
            &actual_sha256[..12]
        ),
    );

    Ok(YtdlpUpdateResult {
        version: probed_version,
        path: path_str,
        sha256: actual_sha256,
        source: BinarySource::Managed,
    })
}

#[tauri::command]
pub async fn reset_ytdlp_managed(
    app: tauri::AppHandle,
    log_buf: tauri::State<'_, DiagnosticsLogBuffer>,
) -> Result<bool, String> {
    let _op_guard = YtdlpOpGuard::try_acquire()?;
    let target_path = sidecars::managed_ytdlp_path(&app)
        .ok_or_else(|| "Failed to resolve app_local_data_dir for managed yt-dlp".to_string())?;
    let removed =
        tauri::async_runtime::spawn_blocking(move || remove_managed_ytdlp_at(&target_path))
            .await
            .map_err(|e| format!("yt-dlp reset task failed: {}", e))??;
    if removed {
        log_buf.push(
            "info",
            "ytdlp",
            "Removed managed yt-dlp override; reverted to bundled/system",
        );
    }
    Ok(removed)
}

#[tauri::command]
pub async fn check_pdm_latest_release(
    log_buf: tauri::State<'_, DiagnosticsLogBuffer>,
) -> Result<PdmReleaseCheck, String> {
    let client = build_github_client(GITHUB_API_TIMEOUT, 3, ALLOWED_GITHUB_API_HOSTS)?;
    let url = validate_allowed_https_url(PDM_LATEST_RELEASE_URL, ALLOWED_GITHUB_API_HOSTS)?;
    let resp = client.get(url).send().await.map_err(|e| {
        let msg = format!("Failed to check latest PDM release: {}", e);
        log_buf.push("warn", "updater", &msg);
        msg
    })?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        let current_version = env!("CARGO_PKG_VERSION").to_string();
        log_buf.push(
            "info",
            "updater",
            "No GitHub release published yet (HTTP 404); treating current version as latest",
        );
        return Ok(PdmReleaseCheck {
            current_version: current_version.clone(),
            latest_version: current_version,
            update_available: false,
            release_url: "https://github.com/sakibtamim/purrfect-download-manager/releases"
                .to_string(),
        });
    }
    if !resp.status().is_success() {
        let msg = format!(
            "GitHub API returned status {} while checking PDM updates",
            resp.status()
        );
        log_buf.push("warn", "updater", &msg);
        return Err(msg);
    }
    let body = read_response_bytes_bounded(resp, MAX_GITHUB_JSON_BYTES).await?;
    let release: GitHubRelease = serde_json::from_slice(&body)
        .map_err(|e| format!("Failed to parse PDM release metadata: {}", e))?;

    let latest_version = release
        .tag_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "PDM release response missing tag_name".to_string())?
        .to_string();

    let release_url = release
        .html_url
        .as_deref()
        .map(str::trim)
        .filter(|s| s.starts_with(PDM_RELEASE_URL_PREFIX))
        .ok_or_else(|| "PDM release URL failed repository prefix validation".to_string())?;
    let validated_release_url = validate_public_url_syntax(release_url)?;
    let current_version = env!("CARGO_PKG_VERSION").to_string();
    let update_available = is_newer_semver(&current_version, &latest_version);

    Ok(PdmReleaseCheck {
        current_version,
        latest_version,
        update_available,
        release_url: validated_release_url.to_string(),
    })
}

// ============================================================================
// Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sha256_nist_vectors() {
        // Empty string
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        // "abc"
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        // Multi-block 448-bit padding boundary (56 bytes)
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        // Streaming / chunked update across block boundaries
        let mut h = Sha256::new();
        let data = b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
        for chunk in data.chunks(7) {
            h.update(chunk);
        }
        assert_eq!(
            h.finalize_hex(),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        // 1,000,000 'a' bytes (standard NIST FIPS 180-4 long vector)
        let mut big = Sha256::new();
        let chunk = [b'a'; 1024];
        let mut remaining = 1_000_000usize;
        while remaining > 0 {
            let n = remaining.min(chunk.len());
            big.update(&chunk[..n]);
            remaining -= n;
        }
        assert_eq!(
            big.finalize_hex(),
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
        );
    }

    #[test]
    fn test_parse_sha256_sums_for_asset() {
        let valid_hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let upper_hash = valid_hash.to_ascii_uppercase();
        let sums = format!(
            "# comment line\n\
             {}  yt-dlp_linux\n\
             {} *yt-dlp_macos\n\
             {}  ../yt-dlp_evil\n",
            valid_hash, upper_hash, valid_hash
        );

        assert_eq!(
            parse_sha256_sums_for_asset(&sums, "yt-dlp_linux").unwrap(),
            valid_hash
        );
        assert_eq!(
            parse_sha256_sums_for_asset(&sums, "yt-dlp_macos").unwrap(),
            valid_hash
        );
        assert!(parse_sha256_sums_for_asset(&sums, "yt-dlp.exe").is_err());
        assert!(parse_sha256_sums_for_asset(&sums, "../yt-dlp_evil").is_err());
        assert!(parse_sha256_sums_for_asset(&sums, "a/b").is_err());
        assert!(parse_sha256_sums_for_asset("notahash  yt-dlp_linux\n", "yt-dlp_linux").is_err());
        assert!(parse_sha256_sums_for_asset(
            &format!(
                "{}  yt-dlp_linux\n{}  yt-dlp_linux\n",
                valid_hash, "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
            ),
            "yt-dlp_linux"
        )
        .is_err());
    }

    #[test]
    fn test_redact_log_line() {
        let raw = "GET https://alice:s3cr3t@cdn.example.com/file.mp4?token=abc&sig=xyz\n\
                   Authorization: Bearer eyJhbGciOiJIUzI1NiJ9\n\
                   Proxy-Authorization: Basic YWJjOmRlZg==\n\
                   Cookie: session=supersecret; other=val2\n\
                   rpc-secret=myrpc123\n\
                   path=/home/sakib/Downloads/foo.bin";
        let redacted = redact_log_line(raw, Some("/home/sakib"));

        assert!(!redacted.contains("s3cr3t"), "got: {redacted}");
        assert!(!redacted.contains("token=abc"), "got: {redacted}");
        assert!(!redacted.contains("sig=xyz"), "got: {redacted}");
        assert!(
            !redacted.contains("eyJhbGciOiJIUzI1NiJ9"),
            "got: {redacted}"
        );
        assert!(!redacted.contains("YWJjOmRlZg=="), "got: {redacted}");
        assert!(!redacted.contains("supersecret"), "got: {redacted}");
        assert!(!redacted.contains("val2"), "got: {redacted}");
        assert!(!redacted.contains("myrpc123"), "got: {redacted}");
        assert!(!redacted.contains("/home/sakib"), "got: {redacted}");
        assert!(redacted.contains("<redacted>@cdn.example.com/file.mp4?<redacted>"));
        assert!(redacted.contains("Authorization: Bearer <redacted>"));
        assert!(redacted.contains("Proxy-Authorization: Basic <redacted>"));
        assert!(redacted.contains("Cookie: <redacted>"));
        assert!(redacted.contains("rpc-secret=<redacted>"));
        assert!(redacted.contains("~/Downloads/foo.bin"));

        // Must not corrupt sibling username prefix
        assert_eq!(
            redact_log_line("/home/sakib2/file", Some("/home/sakib")),
            "/home/sakib2/file"
        );

        // Digest header, comma-delimited signed URL query, hyphenated keys, CLI flags
        let extended = "GET https://cdn.example.com/v.mp4?sig=aaa,bbb;exp=123\n\
                        Authorization: Digest username=\"alice\", realm=\"app\", nonce=\"n999\", response=\"deadbeef\"\n\
                        x-api-key=superkey123 api-key: key456 access-token=acc789 refresh-token=ref000\n\
                        aria2c --rpc-secret s3cr3t --password pw123 --all-proxy-passwd px123";
        let ext_redacted = redact_log_line(extended, Some("/home/sakib"));
        for secret in [
            "aaa",
            "bbb",
            "exp=123",
            "alice",
            "n999",
            "deadbeef",
            "superkey123",
            "key456",
            "acc789",
            "ref000",
            "s3cr3t",
            "pw123",
            "px123",
        ] {
            assert!(
                !ext_redacted.contains(secret),
                "leaked {secret:?} in {ext_redacted}"
            );
        }
        assert!(ext_redacted.contains("v.mp4?<redacted>"));
        assert!(ext_redacted.contains("Authorization: Digest <redacted>"));
        assert!(ext_redacted.contains("--rpc-secret <redacted>"));
    }

    #[test]
    fn test_validate_ytdlp_release_download_url() {
        assert!(validate_ytdlp_release_download_url(
            "https://github.com/yt-dlp/yt-dlp/releases/download/2025.01.26/yt-dlp_linux"
        )
        .is_ok());
        assert!(validate_ytdlp_release_download_url(
            "https://github.com/yt-dlp/yt-dlp/releases/download/2025.01.26/SHA2-256SUMS"
        )
        .is_ok());
        // Reject wrong repository, wrong scheme, wrong host, or redirect-like userinfo
        assert!(validate_ytdlp_release_download_url(
            "https://github.com/evil/yt-dlp/releases/download/2025.01.26/yt-dlp_linux"
        )
        .is_err());
        assert!(validate_ytdlp_release_download_url(
            "http://github.com/yt-dlp/yt-dlp/releases/download/2025.01.26/yt-dlp_linux"
        )
        .is_err());
        assert!(validate_ytdlp_release_download_url(
            "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest"
        )
        .is_err());
    }

    #[cfg(unix)]
    #[test]
    fn test_remove_managed_ytdlp_rejects_symlinked_parent() {
        let unique = format!(
            "pdm-reset-symlink-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let dir = std::env::temp_dir().join(unique);
        let real_bin = dir.join("real-bin");
        fs::create_dir_all(&real_bin).unwrap();
        let victim = real_bin.join("yt-dlp");
        fs::write(&victim, b"do-not-delete").unwrap();
        let link_bin = dir.join("link-bin");
        std::os::unix::fs::symlink(&real_bin, &link_bin).unwrap();

        assert!(remove_managed_ytdlp_at(&link_bin.join("yt-dlp")).is_err());
        assert!(victim.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_diagnostics_log_buffer_ring_cap() {
        let buf = DiagnosticsLogBuffer::default();
        for i in 0..250 {
            buf.push_with_home("info", "test", &format!("entry {}", i), Some("/home/u"));
        }
        let entries = buf.entries();
        assert_eq!(entries.len(), MAX_LOG_ENTRIES);
        assert_eq!(entries.first().unwrap().message, "entry 50");
        assert_eq!(entries.last().unwrap().message, "entry 249");
    }

    #[test]
    fn test_is_newer_semver() {
        assert!(is_newer_semver("0.1.2", "0.1.3"));
        assert!(is_newer_semver("0.1.2", "v0.2.0"));
        assert!(is_newer_semver("v0.1.2", "1.0.0"));
        assert!(is_newer_semver("0.2.0-rc.1", "0.2.0"));
        assert!(is_newer_semver("0.2.0-alpha.2", "0.2.0-alpha.10"));
        assert!(!is_newer_semver("0.1.2", "0.1.2"));
        assert!(!is_newer_semver("0.2.0", "0.1.9"));
        assert!(!is_newer_semver("0.2.0", "0.2.0-rc.1"));
        assert!(!is_newer_semver("invalid", "1.0.0"));
    }

    #[test]
    fn test_is_allowed_github_host() {
        assert!(is_allowed_github_host("api.github.com"));
        assert!(is_allowed_github_host("API.GITHUB.COM."));
        assert!(is_allowed_github_host("github.com"));
        assert!(is_allowed_github_host("objects.githubusercontent.com"));
        assert!(is_allowed_github_host(
            "release-assets.githubusercontent.com"
        ));
        assert!(!is_allowed_github_host("api.github.com.evil.com"));
        assert!(!is_allowed_github_host(
            "release-assets.githubusercontent.com.evil.com"
        ));
        assert!(!is_allowed_github_host("evilgithub.com"));
        assert!(!is_allowed_github_host("127.0.0.1"));
        assert!(!is_allowed_github_host("localhost"));
    }

    #[test]
    fn test_version_parsers() {
        assert_eq!(
            parse_aria2_version_string("aria2 version 1.37.0\nCopyright"),
            Some("1.37.0".to_string())
        );
        assert_eq!(
            parse_ytdlp_version_string("2025.01.26\n"),
            Some("2025.01.26".to_string())
        );
        assert_eq!(
            parse_ffmpeg_version_string("ffmpeg version n7.1 Copyright (c) 2000-2024"),
            Some("n7.1".to_string())
        );
        assert_eq!(
            parse_node_version_string("v22.12.0\n"),
            Some("22.12.0".to_string())
        );
        assert_eq!(
            parse_deno_version_string("deno 2.1.4 (stable, release, x86_64)"),
            Some("2.1.4".to_string())
        );
    }

    #[test]
    fn test_format_timestamp_and_now_local_format() {
        assert_eq!(format_timestamp(0), "1970-01-01 00:00:00");
        assert_eq!(format_timestamp(1_700_000_000), "2023-11-14 22:13:20");

        let ts = now_local_timestamp();
        assert!(!ts.ends_with('Z'), "unexpected trailing Z in {ts:?}");
        assert!(!ts.contains('T'), "unexpected T separator in {ts:?}");
        let bytes = ts.as_bytes();
        assert_eq!(bytes.len(), 19, "expected YYYY-MM-DD HH:MM:SS, got {ts:?}");
        assert_eq!(bytes[4], b'-');
        assert_eq!(bytes[7], b'-');
        assert_eq!(bytes[10], b' ');
        assert_eq!(bytes[13], b':');
        assert_eq!(bytes[16], b':');
        for idx in [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18] {
            assert!(bytes[idx].is_ascii_digit(), "non-digit at {idx} in {ts:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn test_probe_timeout_kills_hung_subprocess() {
        let start = Instant::now();
        let res = run_probe_with_timeout(
            Path::new("/bin/sh"),
            &["-c", "sleep 10"],
            Duration::from_millis(200),
        );
        assert!(res.is_none());
        assert!(start.elapsed() < Duration::from_secs(3));
    }
}
