# PDM Security Hardening Plan — Harmful Link, Safe Browsing & Execution Defense

> **Audit Verdict:** Right now, PDM's extension and desktop bridge **do NOT auto-download or auto-execute** files (`download` / `download_batch` open confirmation modals; `open_file` is unreachable from extensions; DOM XSS / `innerHTML` / `eval` / `postMessage` are clean). **However, PDM currently bypasses Browser Safe Browsing, Mark-of-the-Web/Quarantine, SSRF defenses on `aria2c`/`yt-dlp`, cookie scoping, and filename bidi/executable warnings — meaning harmful links *can* be silently intercepted and stripped of OS/browser protections.**
>
> **`/re-ops` Assessment:** Not needed (no third-party binaries involved; we own 100% of the JS/TS/Rust source). Managed under **`/cockpit-director` Workflow H → B/D**.

---

## Verified Execution & Routing Matrix

- **Prerequisite:** Merge **PR #39** (`881515a` → `bcb2ea0`) into `develop`, then branch each security PR off `develop`.
- **Governance:** Zero-Code-Thrash root cockpit; dedicated `builder` subagent per phase; independent `reviewer`/`auditor` (Author ≠ Verifier, `PSL-INV-006`) + full CI parity (`fmt --check`, `clippy --all-targets -- -D warnings`, `cargo test`, `typecheck`, `lint`, `test`, `build`, `package:extension`) on every PR.
- **Dependencies:** All Phases **S1–S4** require **zero new dependencies** (staying compatible with repo guardrails). Optional Phase **S5** (cloud URL reputation API) is explicitly deferred / out of scope.

---

## Phase S1 — Extension Safe Browsing, Anti-Poisoning & Least Privilege (`PR: sec/extension-safety`)

**Goal:** Ensure the extension **never** silently captures flagged malware/phishing downloads, **never** leaks cross-site cookies/referrers, **never** triggers blind SSRF fetches, and **never** silently bundles hidden executable trap links.

| Priority | Target | Exact Hardening |
| :--- | :--- | :--- |
| **Critical** | `extension/background.js` | Inspect `downloadItem.danger` in both Chromium `onDeterminingFilename` and Firefox `onCreated`. **Refuse interception** (let browser handle & warn) whenever `danger` is present and `!== "safe"`. Validate both `url` and `finalUrl` (prefer `finalUrl`); skip `incognito === true` and `mutedHosts`. Never call `chrome.downloads.erase()` on skipped/flagged items. |
| **Critical** | `extension/background.js`, `extension/bg-hash-cache.js` | Scope cookies strictly: pass `storeId` (`sender.tab?.cookieStoreId`) and `partitionKey` where supported; filter out `SameSite=Strict`/`Lax` cookies on cross-site requests; query `{ url: item.url }` (not `itemOrigin`) in `handleDownloadBatch`; skip cookies on `https:` → `http:` downgrades and mismatched `url`/`finalUrl` origins; never read default-store cookies for incognito tabs. |
| **High** | `extension/content.js`, `extension/background.js`, `extension/bg-hash-cache.js` | Require `event.isTrusted` on `click` hash extraction; validate `new URL(message.url).origin === senderOrigin` in `HASH_FOUND`; restrict `lookupHash` referrer fallback to same-origin; scope `file:` cache keys by origin + parent path; cap entries per origin so one page cannot evict all 200 entries. |
| **High** | `extension/content-checksums.js`, `extension/manifest.json` | Stop eager auto-fetching on every iframe: restrict `content-checksums.js` to top frame (`all_frames: false`); use `redirect: "error"` (blocks redirect-SSRF before request fires!), `credentials: "omit"`, and `Content-Type` allowlist (`text/plain` / `application/octet-stream`); skip CSS-hidden links (`checkVisibility()` / rect). |
| **High** | `extension/content-grabber.js` | Filter invisible/CSS-hidden links in `scanPageLinks()` and `extractUrlsFromSelection()`; tag/flag risky executable, script, shortcut, disk-image, and double-extension URLs (`.pdf.exe`, `.bat`, `.ps1`, `.scr`, `.lnk`, `.desktop`, `.iso`, etc.) so desktop `BatchDownloadModal` highlights and requires confirmation. |
| **Medium** | `extension/content-overlay.js`, `extension/content.js` | Require `event.isTrusted` on interaction listeners (`mouseup`/`keyup`/`click`); guard Shadow DOM host against hostile JS style tampering (`opacity`, `transform`, `clip-path`, `filter`) via `MutationObserver` that hides overlay on mutation. |
| **Medium** | `extension/bg-hash-cache.js`, `extension/bg-media-sniffer.js`, `extension/background.js` | Strip Unicode BiDi/Format (`Cf`) + C1 + zero-width chars, trim trailing dots/spaces, cap length (`<= 200`), guard Windows reserved names; restrict `MEDIA_STREAMS_UPDATED` / `GET_TAB_MEDIA_STREAMS` by frame/origin; apply `strict-origin-when-cross-origin` referrer stripping on cross-origin downloads. |
| **Low** | `extension/manifest.json`, `extension/background.js` | Narrow `host_permissions` & `content_scripts.matches` to `["http://*/*", "https://*/*"]`, drop `match_about_blank: true` and redundant `activeTab`, add explicit MV3 `content_security_policy.extension_pages`, reject `sender.tab` in `OPEN_PDM` and `GET_CONNECTION_STATUS`. |

**Verification Tests:** Unit tests in split extension test files (`<= 800` lines each) proving:
- `danger: "url" | "host" | "content" | "unwanted" | "uncommon" | "file"` is **never** intercepted or cancelled.
- Cross-site `DOWNLOAD_BATCH` does **not** attach `SameSite=Strict`/`Lax` cookies; `https:` → `http:` never attaches cookies.
- Synthetic `HASH_FOUND` / cross-origin `HASH_FOUND` is rejected.
- Hidden `<a style="display:none">` links are excluded from `scanPageLinks`.
- RLO `\u202E` filenames are stripped.

---

## Phase S2 — Sidecar Execution Safety, SSRF & OS Quarantine (`PR: sec/sidecar-ssrf-motw`)

**Goal:** Eliminate `aria2c`/`yt-dlp` SSRF & cookie leaks, block config-based `--exec` injection, and restore OS **Mark-of-the-Web / Quarantine** protections on every downloaded file.

| Priority | Target | Exact Hardening |
| :--- | :--- | :--- |
| **Critical** | `src-tauri/src/aria2.rs` | Immediately pass `--follow-torrent=false` and `--follow-metalink=false` to `aria2c`. |
| **Critical** | `src-tauri/src/aria2.rs`, `src-tauri/src/sidecars/mod.rs`, `src-tauri/src/fs_ops.rs` | **Post-download OS Quarantine / MOTW tagging** helper invoked on completion for `aria2c`, `yt-dlp`, and `ffmpeg_mux` outputs: **Windows** `:Zone.Identifier` (`ZoneId=3`, redacted `HostUrl`/`ReferrerUrl`); **macOS** `com.apple.quarantine` xattr; **Linux** `user.xdg.origin.url` (redacted query tokens if needed). |
| **High** | `src-tauri/src/sidecars/ytdlp.rs` | Always pass `--ignore-config` (first, before any `--config-location`) AND `--no-exec` on **all three** `yt-dlp` builders (`extract`, `playlist`, `download`). |
| **Medium** | `src-tauri/src/sidecars/ytdlp.rs` | Add `--windows-filenames` and `--no-overwrites` (or always resolve a unique sanitized filename in Rust before spawning `yt-dlp`). |
| **Medium** | `src-tauri/src/net_security.rs` | Reject `https://` → `http://` scheme downgrade redirects in `build_reqwest_client_with_proxy` and strip custom auth headers (`X-Api-Key`, `X-Auth-Token`) on cross-origin redirects; run `validate_public_url_dns` even when a remote proxy is configured (unless `allow_local_proxy`). |
| **Medium** | `src-tauri/src/proxy.rs` | Require a per-session ephemeral `Proxy-Authorization` token between `aria2c` and the local loopback forwarder (constant-time check, strip before forwarding upstream) and enforce target DNS validation when `!allow_local_proxy`. |

**Verification Tests:** Rust unit tests verifying `--follow-torrent=false`, `--follow-metalink=false`, `--ignore-config`, `--no-exec`, redirect downgrade rejection, forwarder auth rejection, and MOTW/xattr helper (Linux `user.xdg.origin.url` + Windows/macOS unit-tested formatting).

---

## Phase S3 — Desktop Gateway, Canonical Sanitizer, Dangerous-File UX & Rate Limits (`PR: sec/desktop-gateway-ux`)

**Goal:** Close `aria2c` direct RPC exposure from WebView, unify Bidi/ADS/reserved-name sanitization, warn clearly before downloading/opening risky files, and stop flooding/fork-bombs.

| Priority | Target | Exact Hardening |
| :--- | :--- | :--- |
| **Critical** | `src-tauri/src/aria2.rs`, `src-tauri/src/bridge.rs`, `src/store/slices/download/addDownloadAction.ts` | Move `aria2.addUri` behind a Rust Tauri command (`add_download_guarded`) that enforces: (a) `validate_public_url_syntax` + `validate_public_url_dns` + Rust redirect pre-resolution (stripping `Cookie`/`Authorization` on cross-origin or `https:` → `http:` hops!); (b) `validate_download_folder` on `dir`; (c) mandatory sanitized non-empty `out` filename (never letting `aria2c` name files from untrusted headers); (d) scoped cookie jar instead of persisting raw `header=Cookie:` in `session.txt` where feasible. |
| **High** | `src-tauri/src/bridge.rs`, `src-tauri/src/sidecars/mod.rs`, `src/lib/utils.ts`, `src/lib/filenameTemplate.ts` | Single canonical filename sanitizer rule in Rust & TS: strip Unicode `Cc` + `Cf` (BiDi/RLO/zero-width), `/ \ : * ? " < > \|`, leading `.`/`-`, trailing `.`/whitespace, and prefix/rename Windows reserved stems (`CON`/`PRN`/`AUX`/`NUL`/`COM1-9`/`LPT1-9`). |
| **High** | `src/components/confirm-download-modal.tsx`, `src/components/batch-download-modal.tsx`, `src-tauri/src/fs_ops.rs` | Add clear high-risk file-type, double-extension (`.pdf.exe`), and punycode (`xn--`) domain warning banners + explicit confirmation checkbox before downloading; propagate per-item `checksum` and `risky`/`riskReasons` in `BatchDownloadModal` (and accept optional risk metadata in `bridge.rs`); expand `BLOCKED_OPEN_EXTENSIONS` (`.iso`, `.img`, `.vhd`, `.url`, `.docm`, `.xlsm`, `.msix`, `.chm`, `.webloc`, `.applescript`, `.flatpakref`, etc.) and sniff leading magic bytes (`\x7fELF`, `#!`, `MZ`, `[Desktop Entry]`) in `open_file`. |
| **High** | `src-tauri/src/single_instance.rs`, `src-tauri/src/desktop.rs`, `src/store/slices/download/stagingAndFilenames.ts`, `src/components/app-initializer.tsx` | Add token-bucket IPC rate limiting (`5 events/sec`, burst `15`); cap `stagedQueue` at `25` items (coalescing duplicates); debounce `raise_window`/OS notifications; add Rust concurrency semaphore (`max 2-3`) on `ytdlp_extract_info` / `ytdlp_extract_playlist`. |
| **Medium** | `src/components/app-initializer.tsx` | Confirm non-allowlisted `grab_media` invocations before launching `yt-dlp` with user cookies + Node.js runtime. |
| **Low** | `src-tauri/src/native_messaging.rs`, `src-tauri/src/desktop.rs`, `src-tauri/src/fs_ops.rs`, `src-tauri/src/single_instance.rs` | Enforce `MAX_EXTRA_ORIGINS` + `O_NOFOLLOW` + 64 KB cap in `load_nmh_config`; reuse `validate_appimage_path` in `desktop.rs`; use bounded worker pool (4 threads, 500ms timeout) in `single_instance.rs`; replace Windows `explorer.exe /select,` with `SHOpenFolderAndSelectItems`. |

---

## Phase S4 — Full Egress Proxy for `yt-dlp` & `aria2c` (`PR: sec/egress-proxy`)

**Goal:** Close residual DNS-rebinding (TOCTOU) and HLS/DASH `.m3u8`/`.mpd` segment SSRF where `yt-dlp` or `aria2c` performs its own DNS lookups/redirects after Rust pre-flight checks.
- Spin up an authenticated internal loopback egress proxy (extending `range_proxy` / `proxy.rs` architecture) that applies `PublicIpOnlyResolver` on **every** DNS lookup, TCP connect, `CONNECT` tunnel, redirect hop, and HLS/DASH segment fetch, chaining to the user's configured upstream proxy only after policy checks pass.

---

## Optional Phase S5 — Cloud URL / Hash Reputation (Deferred / Out of Scope)
- **Explicitly deferred by operator (`"not needed for now"`):** do not implement cloud Safe Browsing or VirusTotal API lookups in this milestone. Keep PDM offline/privacy-first using local Safe Browsing `danger` respect, cookie/SSRF/MOTW hardening, and local file-type/spoofing warnings.

---

## Recommended Execution Order
1. **Phase S1 (`sec/extension-safety`)** off merged `develop` (`bcb2ea0`).
2. Follow sequentially with **Phase S2**, **Phase S3**, and **Phase S4**.
