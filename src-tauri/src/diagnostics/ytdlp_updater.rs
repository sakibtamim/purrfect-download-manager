use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use tauri_plugin_http::reqwest;

use crate::bridge::generate_ephemeral_token;
use crate::net_security::{validate_public_url_syntax, PublicIpOnlyResolver};
use crate::sidecars;

use super::log_buffer::DiagnosticsLogBuffer;
use super::probe::{parse_ytdlp_version_string, run_probe_with_timeout, PROBE_TIMEOUT};
use super::sha256::Sha256;
use super::{BinarySource, PdmReleaseCheck, YtdlpUpdateResult};

pub(super) const ALLOWED_GITHUB_HOSTS: &[&str] = &[
    "api.github.com",
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];
pub(super) const ALLOWED_GITHUB_API_HOSTS: &[&str] = &["api.github.com"];
const MAX_GITHUB_JSON_BYTES: usize = 1024 * 1024; // 1 MiB
const MAX_YTDLP_BINARY_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB
const GITHUB_API_TIMEOUT: Duration = Duration::from_secs(10);
const YTDLP_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);
const YTDLP_LATEST_RELEASE_URL: &str = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest";
pub(super) const YTDLP_RELEASE_DOWNLOAD_PREFIX: &str =
    "https://github.com/yt-dlp/yt-dlp/releases/download/";
const PDM_LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/sakibtamim/purrfect-download-manager/releases/latest";
pub(super) const PDM_RELEASE_URL_PREFIX: &str =
    "https://github.com/sakibtamim/purrfect-download-manager/";
const YTDLP_WRITE_FLUSH_BYTES: usize = 256 * 1024;

static YTDLP_OP_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

pub(super) struct YtdlpOpGuard;

impl YtdlpOpGuard {
    pub(super) fn try_acquire() -> Result<Self, String> {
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

pub(super) fn validate_allowed_https_url(
    raw_url: &str,
    allowlist: &[&str],
) -> Result<reqwest::Url, String> {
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

pub(super) async fn read_response_bytes_bounded(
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
// Managed Temp File Cleanup Guard
// ============================================================================

pub(super) struct TempFileGuard {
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

pub(super) fn validate_ytdlp_release_download_url(raw_url: &str) -> Result<reqwest::Url, String> {
    let parsed = validate_allowed_https_url(raw_url, ALLOWED_GITHUB_HOSTS)?;
    if !parsed.as_str().starts_with(YTDLP_RELEASE_DOWNLOAD_PREFIX) {
        return Err(
            "yt-dlp release download URL failed expected repository prefix validation".to_string(),
        );
    }
    Ok(parsed)
}

pub(super) fn ensure_parent_dir_not_symlink(target_path: &Path) -> Result<bool, String> {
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

pub(super) fn remove_managed_ytdlp_at(target_path: &Path) -> Result<bool, String> {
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

pub(super) async fn update_ytdlp_managed_impl(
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

pub(super) async fn reset_ytdlp_managed_impl(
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

pub(super) async fn check_pdm_latest_release_impl(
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
