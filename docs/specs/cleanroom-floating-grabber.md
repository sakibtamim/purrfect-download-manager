# Cleanroom Specification: Native Messaging Host & Floating Grabber

- **Status**: Draft (Cleanroom Behavioral Contract)
- **Compliance**: `PSL-RE-001` (zero proprietary binaries, code, icons, trademarks, or raw dumps; neutral engineering vocabulary) · `PSL-INV-002` · `PSL-INV-007`
- **Owner Surface**: `src-tauri/` (NMH binary + single-instance socket relay) · `extension/` (Manifest V3)

## 1. Native Messaging Host (NMH) Contract

### 1.1 Identity & Framing
- **Host name**: `com.purrfectsoftwareltd.pdm` (matches `src-tauri/tauri.conf.json` `identifier`).
- **Transport framing**: Standard browser Native Messaging stdio protocol — a 4-byte little-endian unsigned 32-bit length prefix (`u32` LE) followed by exact UTF-8 JSON bytes.
- **Bounds**: Maximum frame size `1,048,576` bytes (`1 MiB`). Frames with `length == 0`, `length > 1 MiB`, truncated EOF, or invalid UTF-8/JSON are rejected immediately with a structured error response (when possible) and clean connection termination.
- **Extension permission**: Requires `"nativeMessaging"` in `extension/manifest.json`.

### 1.2 Message Envelope & Schemas
Every request carries a string `type` discriminator and optional `requestId` echoed in the response.

| `type` | Request Fields | Purpose |
| :--- | :--- | :--- |
| `health` | *(none)* | Liveness probe returning app state, protocol version, and relay status. |
| `show` | *(none)* | Raises or focuses the `"main"` desktop window. |
| `download` | `url` (required `http:`/`https:`), `filename?`, `referrer?`, `userAgent?`, `cookies?`, `headers?`, `autoStart?` | Enqueues a single direct download. |
| `download_batch` | `urls`: non-empty array of `http:`/`https:` URL strings (bounded to fit `1 MiB` frame), optional `referrer?`, `userAgent?`, `cookies?`, `headers?` | Enqueues multiple page-grabbed links in one frame. |
| `grab_media` | `url` (required `http:`/`https:`), `pageUrl?`, `title?`, `referrer?`, `userAgent?`, `cookies?`, `mimeType?`, `isBlobFallback?` | Hands off a direct media URL or page URL (for `blob:`/MSE streams) to the media extraction engine (`yt-dlp`). |

**Response Envelope (`health`)**:
```json
{
  "ok": true,
  "app": "purrfect-download-manager",
  "protocol": 2,
  "running": true,
  "transport": "native"
}
```
Other successful responses return `{ "ok": true }` (with `"count": <n>` for `download_batch`). On failure: `{ "ok": false, "error": "<safe_summary>" }`.
Error codes: `INVALID_FRAME`, `FRAME_TOO_LARGE`, `INVALID_SCHEMA`, `UNSUPPORTED_SCHEME`, `RELAY_UNAVAILABLE`, `RATE_LIMITED`, `INTERNAL_ERROR`.

### 1.3 Single-Instance `0600` Unix Socket Relay
- When the browser spawns the NMH executable, the NMH acts as a thin, stateless relay into the running desktop app over the owner-only (`0600`) Unix domain socket in a validated runtime directory (`XDG_RUNTIME_DIR` preferred; fallback to owner/mode-checked temp dir with path length `<= 100` bytes for `sun_path` safety).
- Relay validates symlink-free directory ownership (`uid == euid` or `0`), rejects non-owner socket permissions, enforces bounded read/write timeouts, and never persists cookies or headers to disk.
- If the desktop app is not running, `health` returns `{ "ok": true, "app": "purrfect-download-manager", "protocol": 2, "running": false, "transport": "native" }`; mutating commands (`show`, `download`, `download_batch`, `grab_media`) either launch the desktop app with bounded wait or return an error so the extension can fall back cleanly.

### 1.4 Auto-Registered Browser Manifest Paths
Desktop setup/startup writes the NMH manifest JSON (`name`, `description`, `path`, `type: "stdio"`, plus `allowed_origins` for Chromium or `allowed_extensions: ["pdm-extension@purrfecthq.com"]` for Firefox) without clobbering unrelated manifests:

| Platform / Family | Target Directory |
| :--- | :--- |
| Linux Chromium / Chrome / Brave / Edge | `~/.config/{chromium,google-chrome,BraveSoftware/Brave-Browser,microsoft-edge}/NativeMessagingHosts/` |
| Linux Firefox | `~/.mozilla/native-messaging-hosts/` |
| macOS Chromium family | `~/Library/Application Support/{Chromium,Google/Chrome,BraveSoftware/Brave-Browser,Microsoft Edge}/NativeMessagingHosts/` |
| macOS Firefox | `~/Library/Application Support/Mozilla/NativeMessagingHosts/` |

Manifest `path` must resolve to an absolute, existing executable path with no shell metacharacters.

### 1.5 Native Messaging Only (No Legacy Loopback HTTP Bridge)
- The companion extension communicates exclusively via **Native Messaging (`com.purrfectsoftwareltd.pdm`)** over the single-instance `0600` Unix domain socket — zero localhost extension TCP port and zero pairing token copy-paste.
- Note: the internal `aria2c` JSON-RPC daemon still binds `127.0.0.1:6800–6820` with an ephemeral per-session `--rpc-secret`.
- Transport selection order: **NMH (`com.purrfectsoftwareltd.pdm`)** → **Offline indicator**.

### 1.6 Input Security Invariants
- Accept only `http:` and `https:` URLs for downloads/media handoffs; reject `file:`, `javascript:`, `data:`, `chrome:`, and `about:`.
- Sanitize `filename` (strip path separators and traversal segments) and strip CRLF from forwarded HTTP headers.

## 2. In-Page Floating Surfaces (Closed Shadow DOM)

### 2.1 Isolation Requirement
- Both in-page widgets mount inside dedicated host elements using `host.attachShadow({ mode: 'closed' })` with root reset (`all: initial`) and inline scoped CSS so host-page styles cannot break layout or spoof controls, and page scripts cannot query widget internals.
- Suppress rendering on browser-internal pages, muted origins, and fullscreen video views.

### 2.2 Selection Floating Chip
- **Trigger**: Non-collapsed user selection containing one or more downloadable `http:`/`https:` link targets (`N >= 1`).
- **Controls**:
  1. Primary action button: `"Download with PDM (N)"` (dispatches `download` for `N == 1`, `download_batch` for `N > 1`).
  2. Tooltip on hover/focus explaining target count and keyboard dismissal (`Esc`).
  3. `?` help control toggling a compact inline explanation (selection grabbing, privacy note, and how to re-enable muted sites).
  4. `×` dismiss control hiding the chip for the current selection/session with an option to mute the current site origin.
- **Positioning**: Anchored near selection bounds and clamped strictly within the visible viewport.

### 2.3 `<video>` / `<audio>` Hover Button
- **Trigger**: Pointer hover/focus over an active `<video>` or `<audio>` element meeting minimum visibility checks (non-zero rendered box, not muted-site).
- **Source Resolution**:
  - Direct `http:`/`https:` `currentSrc` / `src` → dispatch `grab_media` (with `url: src`, `pageUrl: location.href`, `mimeType`).
  - `blob:` or MSE-backed element (no direct HTTP(S) `src`) → hand off `grab_media` with `url: location.href`, `pageUrl: location.href`, `isBlobFallback: true` so the desktop backend routes extraction to `yt-dlp`.
- **Lifecycle**: Uses debounced hover enter/leave timers and cleans up observers/listeners on element removal or SPA route change.

## 3. Compact Extension Popup Layout (`~280px`)

Fixed nominal width **`280px`** with dense, single-screen vertical rhythm:

1. **Header (1 row)**: App title/icon + live connection status pill (`Connected · NMH` or `Offline`) + `⚙` settings button.
2. **Primary Action**: `Grab Page Links` (scans active tab links and invokes `download_batch` or opens the desktop grabber).
3. **Quick Toggles**:
   - `Auto-intercept` (global browser download interception)
   - `Floating chip` (selection chip & media hover button visibility)
   - `Mute this site` (adds/removes active tab origin from persisted mute list)
4. **Footer Action**: `Open PDM ↗` (dispatches `show` message).

All toggles persist in `chrome.storage.local` / `browser.storage.local` and broadcast live updates to active content scripts.

## 4. Four-Vector Cleanroom Verification (`PSL-RE-001`)

| Vector | Contract |
| :--- | :--- |
| **V1 · Static Schema** | Assert `u32` LE header width, `1 MiB` cap, JSON schema discriminators, error codes, and manifest field sets (`allowed_origins` / `allowed_extensions`). |
| **V2 · Golden Replay** | Hermetic fixture streams covering valid frames for all 5 message types, zero-length, `1 MiB + 1` oversize, truncated payload, and malformed JSON. |
| **V3 · Branch-Gate Audit** | Verify transport state handling (NMH → Offline), `0600` socket permission/symlink rejection, `blob:` → `pageUrl` handoff, per-site mute suppression, and closed Shadow DOM attachment. |
| **V4 · Automated E2E** | `pnpm test`, `pnpm package:extension`, `cargo test --manifest-path src-tauri/Cargo.toml`, and `agyis verify --spec` exit `0`. |

## 5. Residual Unknowns (`PSL-INV-002`)

- **Windows NMH transport**: Named-pipe relay and registry manifest registration (`HKCU\Software\...\NativeMessagingHosts\com.purrfectsoftwareltd.pdm`) are deferred to Windows packaging.
- **Production Chromium extension IDs**: Final `allowed_origins` entries require published store extension IDs; development builds use unpacked/configured IDs.
- **DRM / EME streams**: `blob:` media backed by encrypted media extensions cannot be extracted via `yt-dlp`; site-specific graceful error copy remains to be finalized.
- **macOS distribution paths**: Sandboxed or Flatpak/Snap Linux browser profiles store `NativeMessagingHosts/` under container paths requiring follow-up path discovery.
