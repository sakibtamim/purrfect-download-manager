# Purrfect Download Manager — Roadmap 🗺️

This document outlines the strategic milestones, architectural evolutions, and delivery horizons for Purrfect Download Manager (PDM).

---

## Milestone 1: Core Architecture & Native Sidecars (Completed ✅)

Established the foundational desktop engine, decoupled sidecar architecture, and initial end-to-end download workflows.

### Delivered Capabilities
- **Tauri v2 + Next.js App Router Core**: Bootstrapped robust hybrid desktop foundation running React 19 and Rust.
- **Decoupled Sidecar Processes**: Integrated `pdm-aria2c` for high-throughput segmented chunk transfers, `pdm-yt-dlp` for media extraction, and `pdm-ffmpeg` for high-fidelity 4K stream muxing.
- **Queue Persistence**: Implemented JSON-backed atomic disk synchronization saving active queues every 10 seconds.
- **Smart Disk Operations**: Collision-safe physical file renaming (`(1)`, `(2)`), deep disk deletion, and native folder opening.
- **Web Tools & Interception**: Site grabber engine bypassing CORS, video resolution extraction, and initial Chromium extension bridge via WebSocket port hopping.
- **Security & Desktop Baseline**: Google Safe Browsing URL evaluation, system tray lifecycle handling, and autostart on boot.

---

## Milestone 2: Compact Responsive UI/UX Overhaul & Extension Modernization (Completed ✅ — PR #25)

Refined user experience for compact desktop viewports, modernized browser extension support, and introduced deep OS desktop integrations.

### Delivered Capabilities
- **Compact Viewport Density**: Standardized on a `700×450` minimum viewport (`920×560` default) with zero horizontal scroll across all tabs and components.
- **Dual Layout Modes**: High-density tabular view with compact headers and responsive columns, paired with an alternate rich card view.
- **Slide-Over Inspector Drawer**: Replaced cumbersome bottom inspection panel with a fluid, full-height slide-over drawer for chunk progress, headers, and metadata.
- **Dual-Engine Browser Extension (MV3)**: Upgraded extension architecture supporting Chromium (`downloads.onDeterminingFilename`) and Firefox Gecko (`downloads.onCreated`), with resilient port-hopping and full payload extraction (cookies, headers, referrer).
- **Desktop Taskbar & Dynamic Tray**: Live OS taskbar/dock progress bar indicator, real-time transfer stats in system tray context menu, and bidirectional autostart sync between UI and desktop preferences.
- **View Transitions Theme Engine**: Instant, eye-friendly light/dark/system theme switching powered by the native View Transitions API.
- **Wayland Desktop Reliability**: Window decoration surface hitbox recovery mechanism resolving Wayland resize grip drops.
- **Verification Baseline**: 252+ Vitest tests and 63+ Rust tests (updated from the Milestone 2 baseline of 70 unit tests), clean lint, typecheck, and Turbopack build.

### Audit Hardening Remediation (`fix/audit-hardening`)
- **Extension Bridge Hardening**: Loopback `Host` validation, extension `Origin`/ID enforcement (`chrome-extension://`, `moz-extension://`, `safari-web-extension://`), and pairing token (`X-PDM-Token`) authentication.
- **SSRF & Sidecar Hygiene**: DNS-resolving SSRF checks blocking private/loopback/link-local targets on outbound fetches, plus dead-asset removal, root config cleanup, and Agyis rule harmonization.

---

## Milestone 3: Queue Recovery, Media Engine v2, Scheduler/Proxy & Power UX (Completed ✅ — `feat/milestone-3-phased`)

Delivered across **32 atomic, independently reviewed commits** with **zero new dependencies** (`Cargo.toml`, `Cargo.lock`, `package.json`, and `pnpm-lock.yaml` untouched).

### Delivered Capabilities

- **Phase 3A — Power-User Queue & Expired-Link Recovery**:
  - `7651dc7` **Refresh Download Address**: Paused/waiting tasks clear old headers (`{ header: '' }`) *before* `changeUri`; error/removed tasks re-add with `continue: 'true'` preserving `.aria2` chunks; cross-origin credential stripping.
  - `07f196f` **Per-Download Speed Limit & Priority Reordering**: `max-download-limit` synced to `CachedMeta` across all views plus `changePosition` queue ordering controls.
  - `dfd53cc` **Multi-URL Paste & Queue Import/Export**: Dialog-inside-Rust `import_queue_file`/`export_queue_file` (`.txt`/`.json`, 2 MB cap, canonicalized parent + Unix `O_NOFOLLOW`, blocks all 3 app dirs) reusing `BatchDownloadModal`.
  - `1ff4723` **Post-Queue Actions**: `notify`, `quit`, `sleep`, and `shutdown` with a 20s safety countdown, automatic error skip for power actions, and async `spawn_blocking` OS commands.
- **Phase 3B — Media Engine v2**:
  - `249c034` **Native HLS/DASH Engine**: `.m3u8`/`.mpd` routing fix, tokenized `SidecarProcessRegistry` with cancel/exit cleanup, 120s idle stall watchdog, `ytdlp:*` GID lifecycle, and scoped fragment cleanup.
  - `9467cbe` **Subtitles & Metadata Embedding**: Manual-over-auto subtitle discovery, sidecar `.srt`/`.vtt` download, and subtitle/metadata embedding (`mov_text`/`webvtt`/`srt` in `ffmpeg_mux`, `-protocol_whitelist file` preserved).
  - `7e5b5bd` **Opt-In Playlist / Channel Queue Picker**: `--flat-playlist` extraction (cap `1..=200`), quality presets (`best`/`1080p`/`720p`/`audio`), and bounded concurrency (`2`).
- **Phase 3C — Bandwidth Scheduler & Outbound Proxy Routing**:
  - `1aed5c2` **Rust Time-of-Day Bandwidth Scheduler**: OS local wall-clock (`libc::localtime_r` / Windows `GetLocalTime`), midnight wrap-around, `aria2-restarted` re-apply hook, scheduler-owned pause tracking, and manual overrides.
  - `b3dd092` **HTTP/HTTPS Proxy Core & Credential Store**: Ordered domain rules, `0600` credential file store (`proxy-credentials.json`), authenticated loopback HTTP proxy forwarder for `aria2c`, `TempProxyConfigFile` (`0600`) for `yt-dlp`, rev-aware `range_proxy` cache, `net_security` integration, and SSRF target-vs-proxy separation.
- **Phase 3D — Auto-Categories, Diagnostics, Managed `yt-dlp` Updater & Shortcuts**:
  - `1e0158f` **Per-Category Auto-Routing & `fs_ops` Whitelist**: Extension/domain/category rules, `fs_ops` root extraction, nested ancestor `is_root_dir` deletion guard, and cross-platform app-dir blocking.
  - `b96584d` **Smart Filename Templates & Duplicate Detection**: 6 allowlisted tokens with traversal/control-char sanitization, plus non-blocking duplicate warning banner (Rename / Replace List Entry / Reveal).
  - `f156a1d` **Diagnostics Panel & Managed `yt-dlp` Updater**: Internal backend 200-entry redacted ring buffer (local timestamps, no `Z`), 2s subprocess probes, read-only PDM release check, and pure-Rust FIPS 180-4 SHA-256 managed `yt-dlp` updater (host-pinned GitHub HTTPS + `release-assets.githubusercontent.com` + release-download prefix check, `0700`/`0600` atomic swap, parent-dir symlink & writable-bit guards).
  - `054d8d2` **Keyboard Shortcuts & Command Palette**: `Ctrl/Cmd+K/N/F`, `Space`, `Delete`, layered `Escape`, and globally mounted `DeleteDownloadDialog`.
- **Post-Phase Polish & Hardening**:
  - **Settings Sub-Tabs & Pinned Header**: 5 hash-routed Settings tabs (`General`, `Downloads`, `Network`, `Extension`, `Advanced`) in a pinned flex-column header.
  - **Customizable Keyboard Shortcuts**: Keycap recorder with conflict checks and per-shortcut/global reset.
  - **Friendly Advanced Tab & Add Download Cleanup**: Collapsed to 2 scannable cards with raw ports/paths behind technical toggles (removed on-screen log viewer, `Copy report`, and manual `Refresh` buttons; local timestamps without `Z`), plus removed manual checksum input from the Add Download modal.
  - **Security & Race Hardening**: Proxy bounds (`MAX_PROXIES = 64`, `MAX_RULES = 256`, `MAX_CREDENTIALS_BYTES = 128 KiB`), stale-revision forwarder TOCTOU fix (`insert_forwarder_checked`), fail-closed `TempProxyConfigFile`, bounded yt-dlp maps, mux/sidecar race closures, and `formatInvokeError` surfacing across UI actions.

### Verification Baseline (Milestone 3)
- **Automated Tests**: 518 Vitest tests (50/50 files) and 157 Rust unit tests (`0` failed, `0` ignored).
- **Static Quality & Build**: `pnpm lint`, `pnpm typecheck`, `pnpm build` (`14/14` static pages), and `cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings` clean.

### Deferred & Dependency-Gated Scope
- **BitTorrent / Magnet Support**: Deferred to a later milestone (sequential pieces, seed-ratio controls, tracker dashboard).
- **Opt-In Clipboard Monitor (PR 3A-5)**: Gated on dependency approval **G1** (`tauri-plugin-clipboard-manager` / `arboard`).
- **OS Keychain Proxy Credentials**: Gated on **G2** (`keyring`; currently uses `0600` file store fallback).
- **SOCKS5 Upstream Proxy & Pool Failover**: Gated on **G3** (`tauri-plugin-http` `socks-proxy` feature).
- **Binary PDM Self-Updater**: Deferred per **G5** (`tauri-plugin-updater`; currently provides a read-only GitHub release check).

---

## Milestone 3.5: Stabilization, De-Slop, UX/Copy Polish & Modularization (In Progress — Branch `feat/milestone-3-5-stabilization`)

Hardening, cleanup, UX/copy standardization, docs/CI sync, and targeted modularization ahead of Milestone 4.

- **Phase 3.5-A (`1bb2e19`, `7209c67`) — Reliability & Runtime Hardening**: Sidecar watchdog hardening, proxy shutdown safety, platform guards, `aria2` lifecycle event handling, poll recovery, and iframe message race fix.
- **Phase 3.5-B (`7b569ff`, `e7baa10`) — De-Slop & Dependency Hygiene**: Removed unused Tauri JS plugins and `shell:allow-open` capability, dead code, debug logs, orphan scripts, and duplicate helpers.
- **Phase 3.5-C (`20e939b`, `7d2ca5d`) — UX & Copy Polish**: Decluttered header, fixed table overflow, improved trap toggle and settings disclosures, standardized terminology, and removed leaked engineering jargon.
- **Phase 3.5-D (`b5b0d23`) — Docs, CI Workflows & Rules Sync**: Removed phantom README claims (`Site Asset Grabber`, `Google Safe Browsing`) and stale `Save Origins` instructions (`README.md`, `site/docs/index.html`, `site/extension/index.html`), synced `.agents/rules/security-standards.md` and cleanroom specs (`protocol: 2`, `running`, `download_batch.urls`, GID `1..=64` hex), added `pnpm package:extension` to `ci.yml`, and hardened `pages.yml` version regex replacement.
- **Phase 3.5-E (`5cbeda4`, `ec625f9`) — Final Verification & Modularization**: Modularized Rust (`diagnostics`, `sidecars`, `range_proxy`) and split TypeScript `ytdlpClient` pure parsers/types from IPC client, passing full-branch verification.
- **PR #38 Review Fixes (`f0b1407` + Option A)**: Raised header stacking to `z-40`, added menu keyboard navigation & focus restoration, surfaced proxy creation when `defaultMode !== "direct"`, fixed Chromium MV3 SPA stale streams via `chrome.tabs.get` / `tabs.onUpdated`, and standardized remaining `"Show in Folder"` labels.
- **PR #39 (`bcb2ea0`, `fix/hidden-bugs-hardening`)**: Resolved hidden runtime bugs across extension hydration races, fragment handling, socket directory hardening, and UI polish.

### Verification Baseline (Milestone 3.5 / PR #39)
- **Automated Tests**: `528` Vitest tests across `53` files, `162` Rust unit tests (`cargo test --manifest-path src-tauri/Cargo.toml`).
- **Static Quality**: Zero `cargo clippy` warnings.

---

## Milestone 3.6: Security Hardening — Safe Browsing, SSRF & Execution Defense (Completed — S1–S4 Merged; S5 Deferred — Spec: `docs/specs/security-hardening-plan.md`)

Zero-new-dependency hardening across extension, sidecars, desktop bridge, and egress proxy:

- **Phase S1 (`sec/extension-safety`, Merged — PR #40 `1e0cea8`)**: Safe Browsing `danger` guard + `finalUrl`/`incognito`/`mutedHosts` checks; strict cookie scoping (`storeId`/`partitionKey`, `SameSite=Strict`/`Lax` filtering, `{ url }` batch queries, `https:` → `http:` downgrade skip); `isTrusted` + same-origin `HASH_FOUND` + per-origin hash cache cap + `file:` parent-path scoping; top-frame `content-checksums.js` with `redirect: "error"`, `credentials: "omit"`, and `Content-Type` allowlist; hidden trap link filtering & risky executable/double-extension tagging; Shadow DOM tamper observer; Unicode BiDi/C0/C1/reserved filename sanitization; frame/origin media stream isolation; `strict-origin-when-cross-origin` referrer stripping; narrowed MV3 manifest permissions/CSP & `sender.tab` guards on `OPEN_PDM`/`GET_CONNECTION_STATUS` (`55/55` Vitest, `546` tests, AFF `80.0/100`).
- **Phase S2 (`sec/sidecar-ssrf-motw`, Merged — PR #41 `2d879f4`)**: `aria2c` `--follow-torrent=false`/`--follow-metalink=false`; OS Quarantine/MOTW tagging (`src-tauri/src/quarantine.rs`, `:Zone.Identifier`, `com.apple.quarantine`, `user.xdg.origin.url` with URL secret redaction + `mark_download_quarantine` wired for `yt-dlp`, `ffmpeg_mux`, and `aria2c` completions); `yt-dlp` `--ignore-config` first + `--no-exec` on all 3 builders plus `--windows-filenames`/`--no-overwrites` on download; `net_security.rs` `https:` → `http:` redirect downgrade blocking, cross-origin auth header stripping (`Authorization`/`Proxy-Authorization`/`Cookie`/`X-Api-Key`/`X-Auth-Token`), and proxied DNS validation; authenticated loopback forwarder in `proxy.rs` (ephemeral CSPRNG `Proxy-Authorization`, constant-time check, `407` rejection, upstream header strip, and target DNS guard when `!allow_local_proxy`).
- **Phase S3 (`sec/desktop-gateway-ux`, Merged — PR #42 `87ea78f`)**: Guarded Rust `add_download_guarded` gateway (URL syntax/DNS/redirect pre-resolution, cross-origin auth stripping, `validate_download_folder`, mandatory sanitized `out`, `session.txt` auth header scrubbing on startup); canonical Rust/TS filename sanitizer (Cc/Cf/BiDi/reserved stems/200-char cap with matching adversarial vectors); risky-file/double-extension/punycode warning banners & confirmation checkboxes in `ConfirmDownloadModal`/`BatchDownloadModal` (consuming S1 `risky`/`riskReasons`, propagating per-item `checksum`); expanded `BLOCKED_OPEN_EXTENSIONS` + `open_file` magic-byte sniffing (`\x7fELF`/`#!`/`MZ`/`[Desktop Entry]`); token-bucket IPC rate limiting (`5/s`, burst `15`), bounded worker pool (`4` threads, `500ms` timeout), `stagedQueue` cap (`25`, duplicate coalescing), `raise_window`/notification debounce, `yt-dlp` extract concurrency cap (`3`), non-allowlisted `grab_media` cookie confirmation gate, `load_nmh_config` `O_NOFOLLOW`/64 KB/`MAX_EXTRA_ORIGINS=32`, shared `validate_appimage_path`, and `O_NONBLOCK` in `quarantine.rs`. Split remaining >800L test files (`ytdlpClient.audio-playlist.test.ts`, `downloadSlice.refresh.test.ts`), achieving **AFF `100.0/100`** (`59/59` Vitest, `553` tests, `182` Rust unit tests).
- **Phase S4 (`sec/egress-proxy`, Merged — PR #43 `14ec9d2`)**: Extended `proxy.rs` forwarder with direct egress mode (`upstream: None`) and single-resolution DNS pinning (`resolve_and_pin_public_addrs`, rejecting empty/mixed/non-public/obfuscated IP literals and dialing the exact pinned `SocketAddr` with pluggable resolver/dialer for TOCTOU testing); strict HTTP request-line/target/`Host` canonicalization, hop-by-hop header stripping, `Content-Length`/`Transfer-Encoding` framing checks, pipelining smuggling rejection, and relay timeout clearing for long downloads; enforced target DNS check before dialing upstream proxies when `!allow_local_proxy` and stripped client `Proxy-Authorization` strictly; split `shutdown_upstream_forwarders()` from `shutdown_all_forwarders()` so `direct_egress` survives config/credential updates; routed all public `aria2c` downloads (`start_aria2_daemon` global `0600` conf, `add_download_guarded`, `resolve_aria2_proxy_options`, `--no-proxy=`, cleared host proxy env, `range_proxy` `all-proxy=""` override, and `session.txt` proxy/auth scrubbing) and all 3 `yt-dlp` builders (`extract`, `playlist`, `download`) via child-process env vars (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` + lowercase, `NO_PROXY`/`no_proxy` cleared; ephemeral token kept out of OS `argv`). Known zero-new-deps limitation: `yt-dlp` connects directly to `ProxyProtocol::Https` upstreams via `TempProxyConfigFile` (host proxy/`NO_PROXY` env cleared + upstream DNS validated, no per-segment local egress filtering).
- **Phase S5 (Cloud URL / Hash Reputation — Explicitly Deferred / Out of Scope)**: Offline/privacy-first posture retained; no cloud Safe Browsing or VirusTotal API lookups planned.
- **PR #44 (`fix/batch-pop-and-session-perms`, Merged — `ef59c60`)**: Auto-raise and notify on `stageBatch` with shared `alwaysOnTop` lifecycle (`src/lib/windowAttention.ts`), kept `BatchDownloadModal` list visible with initial focus on dialog title, and enforced owner-only `0o700` app data directory (`O_NOFOLLOW | O_DIRECTORY` + fd `fchmod`) and `0o600` `session.txt` (`O_NOFOLLOW | O_NONBLOCK` + fd `fchmod`) on scrub, exit, and shutdown.

### Verification Baseline (Post-PR #44)
- **Automated Tests**: `557` Vitest unit tests (`59` files) and `193` Rust backend tests.
- **Architectural Fitness**: `100.0/100` AFF.

---

## Milestone 3.7: Size, Resource Efficiency & Slim Linux Packaging (Completed ✅ — PRs #48–#53)

Focused optimization pass reducing bundle/package footprint, idle CPU wakeups, thread count, and frontend churn with **zero new dependencies**.

### Delivered Capabilities
- **Phase 3.7-A (`PR #48`, `b00fb47`) — Release Profile, Assets & Extension Hygiene**: `[profile.release]` (`opt-level = "s"`, `lto = "thin"`, `codegen-units = 1`, `strip = true`, `panic = "abort"`), `crate-type = ["rlib"]`, `#[cfg(debug_assertions)]` log plugin init, `bundle.category: "Utility"` + `src-tauri/linux/desktop.hbs` (`Categories=Network;FileTransfer;`, `StartupWMClass`), extension ZIP test exclusion, PNG optimization (`out/` `1,425,431 B` → `21,579 B`, `-98.5%`) + `src/app/icon.png` dedup, legacy `bridge-config.json` startup cleanup, and `setup-sidecars.js` hardlink/symlink fallback.
- **Phase 3.7-B (`PR #49`, `a93e28a`) — Rust Wakeups, Threads & Sidecar Overhead**: `proxy.rs` blocking `accept()` (`49.8` → `0.0 VCS/s`), `scheduler.rs` `Condvar` park under `inner` lock (fixing TOCTOU race in `8d510d9`, `1.0` → `0.0 VCS/s`), `range_proxy/` reusing `tauri::async_runtime::handle()` (`32x` → `16x` Tokio workers), `single_instance.rs` `MAX_IPC_WORKERS` `4` → `1`, `OnceLock` loopback/direct `reqwest::Client` reuse + `--save-session-interval=30`, `yt-dlp --no-cache-dir` + `10 Hz` `ProgressEmitThrottle`, and `MAX_PROGRESS_WINDOWS` `16` → `4`.
- **Phase 3.7-C (`PR #50`, `5a1d041`) — Frontend & Extension CPU Optimization**: Visibility-aware polling (`1s`/`3s` visible → `5s`/`15s` hidden) + diffed taskbar/tray IPCs, structural-sharing `reconcileDownloadItem`, `useShallow` in Settings, zero-alloc details selector, single-owner `250ms` mux throttle with `pct >= 99` bypass (`021090c`), bounded `download-meta` cache (`MAX_META_CACHE_ENTRIES = 2000`) with generation guard, lifted/memoized `DownloadCard` dialogs with stale-target hardening, lighter `.glass` `blur(4px)`, extension rAF-throttled `pointerover`, deduped `hydrateTabBuckets()`, and `100,000`-char `TreeWalker` hash scan.
- **Phase 3.7-D (`PR #51`, `d5e7b3b`) — Sidecar Resolution & Slim Linux Packaging**: `Aria2BinaryChoice::Missing`, system `yt-dlp` preference when `>=` managed copy (`YYYY.MM.DD[.N]`), absent-sidecar handling across `aria2`/`yt-dlp`/`ffmpeg`/Diagnostics, `src-tauri/tauri.slim.conf.json` (`externalBin: []`, `deb.recommends: ["aria2","yt-dlp","ffmpeg"]`), `.github/workflows/build.yml` slim Linux build + pinned `fpm 1.18.0` (`--url`, `--license Apache-2.0`, `--category`, `-d aria2 -d yt-dlp -d ffmpeg`, `LICENSE`), cleaned `packaging/archlinux/purrfect-download-manager.desktop` + `PKGBUILD` SHA-256, and minimal `README.md` cache/slim-package note.
- **Phase 3.7-F (`PR #53`, `68ba701`) — Idle-Safe Tray WebView Unload & `range_proxy` Test Fix**: Fixed parallel hang in `range_proxy::tests::test_coalesced_initial_retry_serializes_concurrent_connections` (`1e4f68d`, `Connection: close` avoiding `tiny_http 0.12.0` `TaskPool` starvation); added opt-in `freeMemoryInTray` (default `false`) in Settings → General with `TrayLifecycleState`, idle-only `computeTrayUnloadBusy` guard (keeping pure `aria2c` downloads active), `ExitRequested` `prevent_exit()`, and `ensure_main_window` recreation (`3cba9ea`); explicitly closed `tauri::Webview` on tray unload and resolved IPC/startup/tray action races (`e710256`); added Linux `webkit2gtk = { version = "2.0.2", features = ["v2_34"] }` (already locked in `Cargo.lock`) to call `terminate_web_process()` before `wv.close()` (`749d980`).

### Empirical Before → After (`v0.1.2-rc4` → Milestone 3.7 Slim `.deb`)
| Metric | Before (`v0.1.2-rc4`) | After (M3.7 slim `.deb`) | Delta |
| --- | --- | --- | --- |
| `.deb` download size | `81.11 MiB` (`85,051,416 B`) | `5.61 MiB` (`5,882,996 B`) | `-93.1%` |
| Installed package size | `151.90 MiB` | `12.49 MiB` (`Installed-Size: 12785`) | `-91.8%` |
| Extension ZIPs (Chrome / Firefox) | `108,466` / `108,195 B` | `91,836` / `91,565 B` (`0` test files; `91,477` / `91,206 B` post-3.7-A) | `-15.3%` / `-15.4%` |
| `out/` PNG assets | `1,425,431 B` | `21,579 B` | `-98.5%` |
| Idle threads (Main PID / App tree) | `75` (`32x` Tokio, `4x` IPC) / `125` | `61` (`16x` Tokio, `1x` IPC) / `117` | `-14` / `-8` |
| `pdm-proxy-fwd-e` / scheduler wakeups | `49.8` / `1.0 VCS/s` | `0.0` / `0.0 VCS/s` | `-100%` |
| Total Main PID idle wakeups | `94.4 VCS/s` | `20.1 VCS/s` | `-78.7%` |
| Idle RAM (PSS / RSS / Private) | `322.17` / `548.56` / `276.54 MiB` | `303.06` / `543.64` / `258.48 MiB` | Rust `97.77` → `90.19 MiB PSS`; `aria2c` `8.75`; WebKit2GTK `197.32` (`65%`) |
| Idle CPU / Disk R/W | `0.30%` (1-core) / `0/0 B/s` | `0.30%` (1-core, `0.02%` total) / `0/0 B/s` | unchanged |

- **Tray WebView Unload (Phase 3.7-F, 3-cycle KDE Wayland real UI, `freeMemoryInTray: true`)**: Open `306.51 MiB PSS / 533.16 MiB RSS` (`1` `WebKitWebProcess` at `177.53 MiB PSS`) → Tray `140.59–144.38 MiB PSS / 262.63–266.42 MiB RSS` (`-165.9 MiB PSS` / `-270.5 MiB RSS`, `-54.1%` on close #1; `WebKitWebProcess = 0` on every close, recreated as `1` on reopen; `aria2c` PID `127581` preserved continuously). Observed `~2 MiB`/cycle host PSS increase (`96.94 → 98.70 → 101.04 MiB`, typical GTK/WebKit allocator retention across widget rebuilds).
- **Slim ELF Hardening (`readelf`)**: PIE (`DYN`), Full RELRO (`GNU_RELRO` + `BIND_NOW`), NX stack (`RW`), stack canary (`__stack_chk_fail`), zero `.symtab`/`.strtab`/`.debug_*`.
- **Verification Baseline (through PR #53)**: `570` Vitest tests (`60` files) and `204` Rust tests (`0` ignored).

### Remaining / Optional Follow-Ups
- Pre-existing `cargo::unused_dependencies` warning on `tauri-plugin-log` in `src-tauri/Cargo.toml`.

---

## Milestone 4: Multi-Device Sync & Cross-Platform Mobile Companions (Vision 🔭 — Low Resolution)

Long-range vision exploring distributed queue management and mobile companion integration.

### Strategic Vectors
- **PDM Remote Mesh (Knot Integration)**:
  - Secure end-to-end encrypted remote queue control from external devices.
  - Headless daemon mode for local NAS, home server, and Raspberry Pi deployments.
- **Mobile Companion Apps**:
  - Lightweight companion apps (Android / iOS) for sending links directly to desktop queues and monitoring active progress.
- **Cloud Storage Relay**:
  - Optional post-download push pipelines to private S3, WebDAV, or Nextcloud storage targets.
