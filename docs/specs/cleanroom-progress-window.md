# Cleanroom Specification: Standalone Download Progress Window

- **Status**: Draft (Cleanroom Behavioral Contract)
- **Compliance**: `PSL-RE-001` (zero proprietary binaries, code, icons, trademarks, or raw dumps; neutral engineering vocabulary) · `PSL-INV-002` · `PSL-INV-007`
- **Owner Surface**: `src/app/progress/` · `src/lib/aria2Client.ts` · `src-tauri/src/desktop.rs`

## 1. Standalone Window Contract (`/progress?gid=<hex>`)

### 1.1 Route & Window Identity
- **Route**: `/progress?gid=<hex>` where `gid` is a validated hexadecimal aria2 identifier (typically 16 hex characters, `/^[0-9a-fA-F]{1,64}$/`, excluding `ytdlp:*` media job IDs).
- **Window label**: `progress-<lowercase-gid>` (distinct from `"main"`).
- **Invalid/missing `gid`**: Render an explicit error banner with a safe `Close` button; never crash, hang, or fall back to another download.

### 1.2 Non-Intrusive Launch & Deduplication
- **Background-respecting start**: Opening `/progress?gid=<hex>` when a download begins keeps the `"main"` window quietly in its current background or tray state without showing, unminimizing, or focusing `"main"`.
- **Single-window-per-GID dedup**: If a webview window with label `progress-<gid>` already exists, focus/unminimize that window rather than creating a duplicate.
- **Cascade offset**: When spawning a new progress window while others are open, apply a bounded diagonal offset (e.g., `+28px, +28px` per active progress window, wrapping modulo screen work area bounds) so concurrent windows remain distinguishable.
- **Close isolation**: Closing a `/progress?gid=<hex>` window destroys only that window; it **never** exits the application, closes `"main"`, or cancels the active download unless the user explicitly clicks `Cancel`.

## 2. UI Layout & 3-Tab State Machine

### 2.1 Header Summary & Detail Disclosure
- Always visible above tabs: filename, sanitized destination path, status badge, progress bar, percentage, aggregate size (`completed / total` or `completed` if unknown), transfer rate, ETA, active connection count, and derived resume indicator (`Yes` / `No` / `Unknown`).
- Footer action bar: `Pause` / `Resume` toggle, `Cancel` button, `Show details >>` / `<< Hide details` disclosure button (collapsed by default), and `Close` button.
- **Collapsed view**: Compact summary card + active tab panel + footer bar.
- **Expanded view (`Show details >>`)**: Reveals the real-time connection table backed by `aria2.getServers(gid)` beneath the summary/progress bar.

### 2.2 Tabs

| Tab | Controls & Behavior |
| :--- | :--- |
| **`Download status`** *(default)* | Status line, host/URL (read-only truncated with copy), total/downloaded bytes, speed, ETA, active connections, resume capability (`Yes` / `No` / `Unknown`), and horizontal segmented progress bar. |
| **`Speed Limiter`** | Enable/disable checkbox + numeric limit input (`KiB/s` or `MiB/s`). Applying converts to integer bytes/sec string and calls `aria2.changeOption(gid, { "max-download-limit": "<bytesPerSec>" })` (`"0"` = unlimited). Reject negative/non-finite inputs inline. |
| **`Options on completion`** | Per-GID checkboxes: `Notify`, `Open file`, `Reveal in folder`. Persisted per GID in client state; disabled safely when the download is already `complete` or `removed`. |

### 2.3 Download Status State Machine
Observed backend states:
- `waiting` → queued; progress indeterminate or `0%`; `Pause` & `Cancel` available.
- `active` ⇄ `paused` → toggled via `aria2.pause(gid)` / `aria2.unpause(gid)`.
- `active` → `muxing` *(optional post-processing)* → aggregate progress displays mux state without fabricating segment counts.
- `active` | `waiting` | `paused` | `muxing` → `complete` | `error` | `removed`.
  - `error` displays sanitized `errorMessage` and allows retry/close.
  - `complete` enables `Open file` and `Reveal in folder` actions and disables `Pause` / `Cancel` / `Speed Limiter` edits.

## 3. RPC Contracts

All calls use authenticated JSON-RPC `2.0` via `aria2Client` (`token:<secret>` injected when configured):

- **`aria2.tellStatus(gid, keys)`**:
  ```json
  ["gid", "status", "totalLength", "completedLength", "downloadSpeed",
   "connections", "dir", "files", "bitfield", "numPieces", "pieceLength",
   "errorCode", "errorMessage"]
  ```
- **`aria2.getServers(gid)`**:
  Returns `Array<{ index: string; servers: Array<{ uri: string; currentUri: string; downloadSpeed: string }> }>`.
- **`aria2.changeOption(gid, options)`**:
  Accepts `{ "max-download-limit": "<non-negative-integer-bytes-per-sec>" }` and returns `"OK"`.

Polling runs only while the window is open and stops (or backs off) once status reaches `complete`, `error`, or `removed`, canceling pending timers on unmount.

## 4. Honest Telemetry Invariant (`PSL-INV-007`)

### 4.1 Segmented Progress Bar (`bitfield` Decoding)
- Decoded strictly from `aria2.tellStatus.bitfield` (hex string) and `numPieces`:
  - Each hex character encodes 4 pieces in **MSB-first** bit order (bit `0x8` is lowest piece index in the nibble, down to `0x1`).
  - Trailing padding bits beyond `numPieces` are ignored.
  - For wide bars (`numPieces > bucketCount`), each visual bucket displays completed fraction derived strictly from its mapped real piece indices.
- **Fallback**: When `bitfield` is absent, empty, malformed, or `numPieces <= 0` (e.g., unknown total length), render an honest solid aggregate bar (when `totalLength > 0`) or indeterminate bar (when `totalLength == 0`). Never fabricate fake segment stripes.

### 4.2 Connection Table (`aria2.getServers(gid)`)
- Rendered strictly when expanded (`Show details >>`).
- Exact columns: **`N.`** (1-based row index) | **`Server / URI`** (`currentUri || uri`) | **`Speed`** (`downloadSpeed` formatted, e.g. `1.2 MiB/s` or `0 B/s`) | **`Status`** (derived honestly from observed state: `Receiving` when `active && speed > 0`, `Connected` when `active && speed == 0`, `Paused` / `Waiting` / `Complete` / `Error` matching download status).
- **Zero fabricated telemetry**: Do **not** synthesize per-socket byte offsets, byte totals, range boundaries, or fake worker rows that `aria2` does not expose. When `getServers` returns empty (e.g., queued/paused/complete), display an honest empty-state row explaining no active server connections are reported.

## 5. Resume Capability Derivation

Displayed in `Download status` as one of three explicit states:

| Value | Condition |
| :--- | :--- |
| **`Yes`** | Partial progress exists (`completedLength > 0`) and range-resume support is positively verified (observed resume across pause/unpause without resetting to `0`, or persisted HTTP header metadata reports `Accept-Ranges: bytes`). |
| **`No`** | Backend probe/response explicitly reports non-resumable (`Accept-Ranges: none`, HTTP range request rejected, or progress reset to `0` on resume attempt). |
| **`Unknown`** | Insufficient evidence (queued, initializing, `totalLength == 0`, or no header probe/resume observation yet). |

## 6. Per-GID Completion Actions

- Actions: **`Notify`**, **`Open file`**, **`Reveal in folder`**.
- **Once-only edge trigger**: Track a bounded `firedCompleteGids` set (per session) plus previous observed status. Actions execute **at most once** per GID strictly on the transition `prevStatus !== 'complete' && nextStatus === 'complete'`.
- Opening `/progress?gid=<hex>` for an already-`complete` download initializes `prevStatus = 'complete'` and must **not** re-trigger completion actions.
- `Open file` and `Reveal in folder` invoke existing sanitized Tauri filesystem commands using the resolved download path; renderer never constructs shell commands.

## 7. Four-Vector Cleanroom Verification (`PSL-RE-001`)

| Vector | Contract |
| :--- | :--- |
| **V1 · Static Schema** | Validate `gid` regex, `tellStatus` key list, `getServers` row shape, `changeOption` payload, and `bitfield` MSB-first contract. |
| **V2 · Golden Replay** | Hermetic fixtures for `bitfield` hex decoding (all-zero, all-one, mixed nibbles, partial trailing byte, missing/malformed), `getServers` with zero/nonzero/empty rows, and speed-limit unit conversions. |
| **V3 · Branch-Gate Audit** | Verify single-window-per-GID dedup, non-intrusive `"main"` window behavior, close isolation, 3-tab state transitions, collapse/expand toggle, resume `Yes`/`No`/`Unknown` matrix, and once-only completion edge trigger. |
| **V4 · Automated E2E** | `pnpm test`, `pnpm typecheck`, `pnpm lint`, `cargo test --manifest-path src-tauri/Cargo.toml`, and `agyis verify --spec` exit `0`. |

## 8. Residual Unknowns (`PSL-INV-002`)

- **Wayland positioning**: Wayland compositors commonly restrict or ignore programmatic window coordinates; cascade offset is best-effort on Wayland and exact on X11/macOS/Windows.
- **Range header metadata coverage**: Full `Accept-Ranges` probing prior to first pause requires backend persistence of initial response headers; until recorded for a GID, `Unknown` is reported honestly.
- **Per-connection byte ranges**: `aria2.getServers` and `aria2.tellStatus` do not expose per-socket downloaded byte counts or byte-range offsets; richer per-socket accounting requires telemetry from a custom range engine.
- **Unified `muxing` GID mapping**: Surfacing `yt-dlp`/`ffmpeg` post-processing progress inside `/progress?gid=<hex>` requires consistent mapping between external media job IDs and aria2 GIDs.
