use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::aria2::Aria2BinaryChoice;
use crate::sidecars::{self, YtdlpBinarySource};

use super::log_buffer::truncate_utf8;
use super::{BinaryDiagnostic, BinarySource, YtdlpManagedOverrideStatus};

pub(super) const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_PROBE_OUTPUT_BYTES: usize = 4096;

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
// Probe Helpers
// ============================================================================

pub(super) fn probe_aria2_diagnostic() -> BinaryDiagnostic {
    let choice = crate::aria2::select_aria2_binary();
    let (source, path) = match choice {
        Aria2BinaryChoice::System(p) => (BinarySource::System, Some(p)),
        Aria2BinaryChoice::Sidecar => {
            if let Some(side) = sidecars::resolve_sidecar_binary_path("pdm-aria2c")
                .filter(|p| sidecars::is_usable_sidecar_binary(p))
            {
                (BinarySource::Bundled, Some(side))
            } else {
                (BinarySource::Missing, None)
            }
        }
        Aria2BinaryChoice::Missing => (BinarySource::Missing, None),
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

pub(super) fn probe_ytdlp_diagnostic(
    managed_path: Option<&Path>,
) -> (BinaryDiagnostic, YtdlpManagedOverrideStatus) {
    let bundled_path = sidecars::resolve_sidecar_binary_path("pdm-yt-dlp");
    #[cfg(windows)]
    let sys_names = &["yt-dlp.exe", "yt-dlp"];
    #[cfg(not(windows))]
    let sys_names = &["yt-dlp"];
    let trusted_system_path = sidecars::resolve_trusted_system_ytdlp_path();

    let (source, path, version) =
        if let Some(m_path) = managed_path.filter(|p| sidecars::is_valid_managed_binary(p)) {
            let m_out = run_probe_with_timeout(m_path, &["--version"], PROBE_TIMEOUT);
            let m_segs = m_out.as_deref().and_then(sidecars::parse_ytdlp_version);
            let m_ver = m_out.as_deref().and_then(parse_ytdlp_version_string);

            if let Some(ref s_path) = trusted_system_path {
                let s_out = run_probe_with_timeout(s_path, &["--version"], PROBE_TIMEOUT);
                let s_segs = s_out.as_deref().and_then(sidecars::parse_ytdlp_version);
                let s_ver = s_out.as_deref().and_then(parse_ytdlp_version_string);
                if sidecars::should_prefer_system_ytdlp(m_segs.as_deref(), s_segs.as_deref()) {
                    (BinarySource::System, Some(s_path.clone()), s_ver)
                } else {
                    (BinarySource::Managed, Some(m_path.to_path_buf()), m_ver)
                }
            } else {
                (BinarySource::Managed, Some(m_path.to_path_buf()), m_ver)
            }
        } else {
            let system_path = trusted_system_path.or_else(|| find_executable_on_path(sys_names));
            let selection = sidecars::resolve_ytdlp_binary_order(
                None,
                bundled_path.as_deref(),
                system_path.as_deref(),
            );
            let (src, p) = match selection {
                YtdlpBinarySource::Managed(p) => (BinarySource::Managed, Some(p)),
                YtdlpBinarySource::Bundled(p) => (BinarySource::Bundled, Some(p)),
                YtdlpBinarySource::System(p) => (BinarySource::System, Some(p)),
                YtdlpBinarySource::Missing => (BinarySource::Missing, None),
            };
            let ver = p
                .as_deref()
                .and_then(|bin| run_probe_with_timeout(bin, &["--version"], PROBE_TIMEOUT))
                .and_then(|out| parse_ytdlp_version_string(&out));
            (src, p, ver)
        };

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

pub(super) fn probe_ffmpeg_diagnostic() -> BinaryDiagnostic {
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

pub(super) fn probe_node_diagnostic() -> BinaryDiagnostic {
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

pub(super) fn probe_deno_diagnostic() -> Option<BinaryDiagnostic> {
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
