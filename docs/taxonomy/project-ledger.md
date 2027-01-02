# Purrfect Download Manager — Project Ledger

## Milestone 2 Handoff & Architecture Decisions (2026-11-23)

### Architectural Decision Records
- **ADR-2026-001 (Compact Viewport Density)**:
  Standardized window boundaries to `700×450` minimum (`920×560` default). Replaced horizontal-scroll layouts with auto-collapsing table rows, responsive flex containers, and dual Table/Card view toggles.
- **ADR-2026-002 (Dual-Engine Browser Interception)**:
  Decoupled browser extension download listeners: Chromium uses `chrome.downloads.onDeterminingFilename` to cancel browser transfers and route to PDM; Firefox Gecko uses `browser.downloads.onCreated` with immediate `browser.downloads.cancel()` to bypass Gecko MV3 constraints.
- **ADR-2026-003 (Wayland Surface Hitbox Recovery via Resizable Toggle)**:
  Mitigated Wayland window decoration grip hitbox drops on un-minimize / restore by programmatically cycling Tauri window resizability state (`set_resizable(false)` -> `set_resizable(true)`) after visibility change events.

## Audit Hardening Remediation (`fix/audit-hardening`, 2026-12-28)
- **Extension Bridge Auth**: Enforcing `Host` validation, `Origin`/extension-ID allowlisting (`chrome-extension://`, `moz-extension://`, `safari-web-extension://`), and pairing token (`X-PDM-Token`) authentication.
- **SSRF Protection**: DNS-resolving outbound URL validation blocking loopback, private, and link-local IP ranges.
- **Repo & Rules Hygiene**: Removed 8 unreferenced `public/` assets, `test_server.js`, and unused `types/` declarations; scoped task-specific `.agents/rules/` to `trigger: manual`; aligned `tsconfig.json`/`eslint.config.mjs` ignores and synced docs.

### Empirical Quality Baseline (Milestone 2 / Audit Hardening)
- **Automated Tests**: 252+ Vitest tests (`pnpm test`) and 63+ Rust tests (`cargo test --manifest-path src-tauri/Cargo.toml`).
- **Static Quality**: `pnpm lint`, `pnpm typecheck`, and `cargo clippy --manifest-path src-tauri/Cargo.toml`.
- **Runtime Build**: Clean Next.js 16 / Turbopack bundle verification.

## Milestone 3 Phased Delivery (`feat/milestone-3-phased`, 2026-12-30)

Shipped **32 atomic, independently reviewed commits** (`develop..HEAD`) with **zero new dependencies**:
- **Phase 3A**: `7651dc7` (Refresh Download Address), `07f196f` (Per-download speed limit & priority reordering), `dfd53cc` (Multi-URL paste & hardened `.txt`/`.json` import/export), `1ff4723` (Post-queue actions & safety countdown).
- **Phase 3B**: `249c034` (Native HLS/DASH engine & tokenized `SidecarProcessRegistry`), `9467cbe` (Subtitle discovery, sidecar download & metadata embedding), `7e5b5bd` (Opt-in playlist & channel queue picker).
- **Phase 3C**: `1aed5c2` (Rust time-of-day bandwidth scheduler), `b3dd092` (HTTP/HTTPS proxy core, `0600` credential store & loopback forwarder).
- **Phase 3D**: `1e0158f` (Category auto-routing & `fs_ops` whitelist + ancestor root guard), `b96584d` (Filename templates & duplicate detection), `f156a1d` (Diagnostics panel & managed `yt-dlp` updater with pure-Rust FIPS 180-4 SHA-256), `054d8d2` (Keyboard shortcuts & Command Palette).

- **Post-`cd5427b` UI, UX & Hardening**: 5 pinned Settings sub-tabs (`General`, `Downloads`, `Network`, `Extension`, `Advanced`); customizable keyboard shortcuts with keycap recorder; manual checksum input removed from Add Download modal; friendly 2-card Advanced tab (on-screen log viewer, `Copy report`, and `Refresh` removed; raw ports/paths behind toggles; backend-only 200-entry redacted log buffer using local timestamps without `Z`); `release-assets.githubusercontent.com` allowlist; proxy bounds (`MAX_PROXIES = 64`, `MAX_RULES = 256`, `MAX_CREDENTIALS_BYTES = 128 KiB`), `insert_forwarder_checked` TOCTOU guard, fail-closed `TempProxyConfigFile`; mux/sidecar race closures and bounded yt-dlp maps; `formatInvokeError` error surfacing and doc/a11y polish.

### Deferred / Dependency-Gated
- BitTorrent / magnet support (deferred); PR 3A-5 clipboard monitor (**G1**), OS keychain via `keyring` (**G2**, using `0600` file fallback), SOCKS5 & pool failover (**G3**), and binary PDM self-updater (**G5**, read-only check shipped).

### Empirical Quality Baseline (Milestone 3)
- **Automated Tests**: 518 Vitest tests (50/50 files) and 157 Rust tests (`0` failed, `0` ignored).
- **Static Quality & Build**: `pnpm lint`, `pnpm typecheck`, `pnpm build` (`14/14` static pages), and `cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings` clean.

## Milestone 3.5: Stabilization, De-Slop, UX/Copy Polish & Modularization (`feat/milestone-3-5-stabilization`, In Progress)
- **3.5-A (`1bb2e19`, `7209c67`)**: Sidecar watchdog, proxy shutdown, platform safety, `aria2` lifecycle events, poll recovery, iframe race fix.
- **3.5-B (`7b569ff`, `e7baa10`)**: Removed unused Tauri JS plugins/`shell:allow-open`, dead code, debug logs, orphan scripts, and duplicate helpers.
- **3.5-C (`20e939b`, `7d2ca5d`)**: Header declutter, table overflow fix, trap toggle/settings disclosures, standardized terminology, jargon removal.
- **3.5-D (`b5b0d23`)**: Synced `README.md`, `site/` docs, `.agents/rules/security-standards.md`, and cleanroom specs (`protocol: 2`, `running`, `download_batch.urls`, GID `1..=64` hex); added `pnpm package:extension` to `ci.yml`; hardened `pages.yml` version regex replacement.
- **3.5-E (`5cbeda4`, `ec625f9`)**: Modularized Rust (`diagnostics`, `sidecars`, `range_proxy`), split `ytdlpClient` pure parsers/types from IPC client, and passed full-branch verification.
- **PR #38 Review Fixes (`f0b1407` + Option A)**: Raised header to `z-40` with menu keyboard nav/focus restore, kept Proxies + Add Proxy visible when `defaultMode !== "direct"`, fixed Chromium MV3 SPA stale streams (`chrome.tabs.get` + `tabs.onUpdated`), and standardized `"Show in Folder"` labels.
- **PR #39 (`bcb2ea0`, `fix/hidden-bugs-hardening`)**: Fixed extension hydration races, fragment handling, socket directory hardening, and UI polish.
- **Empirical Baseline (PR #39)**: `528` Vitest tests (`53` files), `162` Rust unit tests, zero `clippy` warnings.

## Security Hardening Milestone (`docs/specs/security-hardening-plan.md`, S1–S4 Merged; S5 Deferred)
- **Phase S1 (`sec/extension-safety`, PR #40 `1e0cea8`)**: Extension Safe Browsing `danger` refusal, strict cookie scoping (`storeId`/`partitionKey`/`SameSite`/downgrade/`{ url }`), `isTrusted` + same-origin `HASH_FOUND` + per-origin hash cache cap, top-frame `content-checksums.js` (`redirect: "error"`, `credentials: "omit"`, `Content-Type` allowlist), hidden link filtering + risky-file tagging, overlay tamper observer, BiDi/reserved filename sanitization, frame/origin media stream isolation, referrer stripping, narrowed MV3 manifest/CSP, and `sender.tab` guards on `OPEN_PDM`/`GET_CONNECTION_STATUS` (`55/55` Vitest, `546` tests, AFF `80.0/100`).
- **Phase S2 (`sec/sidecar-ssrf-motw`, PR #41 `2d879f4`)**: `aria2c` `--follow-torrent=false`/`--follow-metalink=false`; OS Quarantine/MOTW (`src-tauri/src/quarantine.rs`, `:Zone.Identifier`, `com.apple.quarantine`, `user.xdg.origin.url` with secret-redacted URLs, wired to `yt-dlp`, `ffmpeg_mux`, and `aria2c` completion via `mark_download_quarantine`); `yt-dlp` `--ignore-config` first + `--no-exec` on all 3 builders + `--windows-filenames`/`--no-overwrites` on download; `net_security.rs` `https:` → `http:` redirect downgrade blocking, cross-origin auth header stripping, and proxied DNS validation; `proxy.rs` ephemeral CSPRNG loopback forwarder auth (`Basic pdm:<token>`, constant-time check, `407`, upstream strip, target DNS validation when `!allow_local_proxy`).
- **Phase S3 (`sec/desktop-gateway-ux`, PR #42 `87ea78f`)**: Guarded Rust `add_download_guarded` gateway + `session.txt` auth scrubbing; canonical Rust/TS filename sanitizer; risky-file/double-extension/punycode warning banners & confirmation checkboxes + per-item `checksum` propagation; expanded `BLOCKED_OPEN_EXTENSIONS` + `open_file` magic-byte sniffing; IPC token-bucket rate limiter (`5/s`, burst `15`), 4-worker pool (`500ms` timeout), `stagedQueue` cap (`25`), `raise_window`/notify debounce, `yt-dlp` extract concurrency cap (`3`), `grab_media` cookie confirmation gate, `load_nmh_config` `O_NOFOLLOW`/64 KB/`MAX_EXTRA_ORIGINS=32`, shared `validate_appimage_path`, `O_NONBLOCK` in `quarantine.rs`; split >800L test files (`59/59` Vitest, `553` tests, `182` Rust tests, AFF **100.0/100**; Windows `SHOpenFolderAndSelectItems` deferred under zero-new-deps).
- **Phase S4 (`sec/egress-proxy`, PR #43 `14ec9d2`)**: Extended `proxy.rs` forwarder with direct egress mode (`upstream: None`) and single-resolution DNS pinning (`resolve_and_pin_public_addrs`, dialing exact pinned `SocketAddr`, pluggable resolver/dialer for TOCTOU tests), strict HTTP request-line/`Host`/hop-by-hop canonicalization, `Content-Length`/`Transfer-Encoding` framing & pipelining guards, and cleared relay read timeouts; split `shutdown_upstream_forwarders()` from `shutdown_all_forwarders()`; wired `aria2c` (`start_aria2_daemon` global `0600` conf, `add_download_guarded`, `resolve_aria2_proxy_options`, `--no-proxy=`, cleared host proxy env, `range_proxy` `all-proxy=""` override, `session.txt` proxy/auth scrub) and all 3 `yt-dlp` builders (`extract`, `playlist`, `download`) via child-process env vars (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` + lowercase, `NO_PROXY`/`no_proxy` cleared; ephemeral token kept out of OS `argv`). Known zero-new-deps limitation: `yt-dlp` `ProxyProtocol::Https` upstreams use `TempProxyConfigFile` directly (no per-segment local egress filtering; host proxy/`NO_PROXY` env vars still cleared and upstream DNS validated).
- **Phase S5 (Deferred / Out of Scope)**: Cloud URL/hash reputation explicitly deferred to preserve offline/privacy-first posture.
- **PR #44 (`fix/batch-pop-and-session-perms`, `ef59c60`)**: Auto-raise and notify on `stageBatch` with shared `alwaysOnTop` lifecycle (`src/lib/windowAttention.ts`), kept `BatchDownloadModal` list visible with initial focus on dialog title, and enforced owner-only `0o700` app data directory (`O_NOFOLLOW | O_DIRECTORY` + fd `fchmod`) and `0o600` `session.txt` (`O_NOFOLLOW | O_NONBLOCK` + fd `fchmod`) on scrub, exit, and shutdown.
- **Empirical Baseline (Post-PR #44)**: `557` Vitest unit tests (`59` files), `193` Rust backend tests, `100.0/100` AFF.
