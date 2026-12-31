# Security Policy

## Supported Versions

We actively provide security updates and patches for the following versions:

| Version | Supported | Notes |
| :--- | :--- | :--- |
| `0.1.x` (current prereleases) | :white_check_mark: | Active release candidate series |
| `develop` branch | :white_check_mark: | Active integration branch |
| `< 0.1.0` | :x: | Legacy prototype builds |

## Reporting a Vulnerability

The Purrfect Download Manager (PDM) team takes the security of our desktop runtime, browser extensions, and user downloads seriously. If you discover a potential vulnerability, please report it responsibly:

### 1. Primary Channel: GitHub Private Vulnerability Reporting
Please submit findings via **[GitHub Private Vulnerability Reporting](https://github.com/sakibtamim/purrfect-download-manager/security/advisories/new)**. This creates a confidential advisory workspace where maintainers and researchers can collaborate on triage and patches before public disclosure.

### 2. Secondary Channel: Security Email
If you are unable to use GitHub advisories, you may report findings via email:
* **Security Contact**: `sakib.tamim@gmail.com`
* **Subject**: `[PDM Security] Vulnerability Report: <Brief Description>`

### What to Include
To help us triage and reproduce the issue rapidly, please include:
* Component affected (`src-tauri` backend, Next.js frontend, Native Messaging host/relay, or browser extension).
* Type of vulnerability (e.g., path traversal, IPC boundary bypass, command injection, CORS misconfiguration).
* Clear step-by-step reproduction instructions or a minimal proof of concept (PoC).
* Impact assessment and suggested mitigations if known.

## Response Commitment & SLA

* **Initial Acknowledgement**: Within 48 hours of report receipt.
* **Triage Assessment**: Within 7 business days.
* **Remediation & Coordinated Disclosure**: Once a patch is validated and built across supported targets, a security update will be tagged and released alongside credited advisory attribution.

## Local Security Architecture & Defensive Invariants

Purrfect Download Manager adheres to defense-in-depth principles:
* **Native Messaging Only Extension Bridge**: The browser extension communicates exclusively via Native Messaging (`com.purrfectsoftwareltd.pdm`) into a single-instance owner-only (`0600`) Unix domain socket, constrained by browser `allowed_origins` / `allowed_extensions` manifests. There is zero localhost extension TCP port and zero pairing token copy-paste. (`aria2c` JSON-RPC still binds locally on `127.0.0.1:6800–6820` behind an ephemeral per-session `--rpc-secret`.)
* **DNS-Resolving SSRF Checks & Target-vs-Proxy Separation**: Outbound range-proxy and fetch requests resolve target hostnames via DNS and reject loopback, private, and link-local IPv4/IPv6 ranges before connecting. User-configured HTTP/HTTPS proxies require explicit opt-in (`allowLocalProxy`) for local/private proxy endpoints while rejecting obfuscated IP literals, enforcing DNS checks on proxy hosts when disallowed, and preserving target URL syntax and redirect checks on every request.
* **Proxy Credential Isolation, Bounds & `0600` Storage**: Upstream proxy configuration enforces bounded limits (`MAX_PROXIES = 64`, `MAX_RULES = 256`, `MAX_CREDENTIALS_BYTES = 128 KiB`), stores passwords write-only in `proxy-credentials.json` (`0600`, symlink-rejected reads with Unix `O_NOFOLLOW`) rather than `settings.json` or OS keychain (OS keychain `keyring` integration is pending approval). `aria2c` never receives `all-proxy-passwd` — authenticated HTTP requests route through a Rust loopback forwarder that blocks browser `Origin`/`Sec-Fetch-*` headers, injects credentials in memory, and guards registration with `insert_forwarder_checked` to eliminate stale-revision TOCTOU races (shutting down stale/duplicate forwarders outside the map lock). `yt-dlp` receives proxy settings via a fail-closed `0600` RAII temp `--config-location` file (`TempProxyConfigFile`, refusing to fall back when `app_local_data_dir` is unavailable).
* **Cross-Origin Credential Stripping**: Refreshing a download address or queuing sidecar/embedded subtitles strips inherited `Cookie`, `Authorization`, and `Proxy-Authorization` headers whenever the target origin changes, and clears live `aria2c` headers (`{ header: '' }`) *before* calling `changeUri`.
* **Hardened Queue Import/Export & Scoped `fs_ops` Whitelist**: Queue import/export dialogs open inside Rust (zero raw path IPC) with `.txt`/`.json` filtering, 2 MB caps, canonicalized parent checks, Unix `O_NOFOLLOW`, and blocking across `app_local_data_dir`, `app_config_dir`, and `app_data_dir`. Category/rule download roots are validated through `push_unique_allowed_root` and protected against ancestor recursive deletion via `allowed_roots.iter().any(|r| r.starts_with(target))`. Filename templates sanitize allowlisted tokens against traversal, separators, leading `-`, and control characters.
* **Single-Instance Advisory Locking**: Desktop processes acquire an advisory `flock` on a private per-user Unix domain socket under `$XDG_RUNTIME_DIR` to prevent local IPC hijacking or socket race conditions.
* **Strict Sidecar Argument, Lifecycle & Path Sanitization**: Companion binaries (`aria2c`, `yt-dlp`, `ffmpeg`) are invoked with hermetic parameters, tokenized `SidecarProcessRegistry` cancel/exit cleanup, idle stall watchdogs, `-protocol_whitelist file` on `ffmpeg_mux`, and bound filesystem targets.
* **Managed `yt-dlp` Updater & Internal Redacted Log Buffer**: Optional user-managed `yt-dlp` overrides live in `app_local_data_dir()/bin/` (`0700`, parent-dir symlink and group/world-writable checks) without mutating system binaries, fetched over host-pinned GitHub HTTPS (`api.github.com`, `github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`) with release-download URL prefix pinning, streaming byte caps, pure-Rust FIPS 180-4 `SHA2-256SUMS` verification (fail-closed), 2s `--version` probe, and atomic swap. Internal backend diagnostics maintain a bounded 200-entry redacted ring buffer (using local timestamps without `Z`) stripping secrets, auth/cookie headers, query strings, userinfo, and `$HOME` paths; the on-screen log viewer and `Copy report` button were removed from the UI.
