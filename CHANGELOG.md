# Changelog

All notable changes to stickynote are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/); versions follow SemVer (`X.Y.Z`).

## [0.4.0] — 2026-07-06

### Changed
- **Sync protocol hardening** (audit `docs/AUDIT_20260704.md` §5 P1 family, cross-reviewed) — one coherent mechanism replaces an unbounded, non-durable relay log:
  - **Snapshot compaction** — a client publishes a full-state encrypted snapshot every ~150 edits (and a deferred one after each open/reconnect); it supersedes the relay's whole frame log, so the log and the replay cost stay bounded instead of growing forever (B6/B21). A `LOG_HARD_CAP` backstop bounds memory even for a misbehaving client (never dropping the base snapshot).
  - **Reconnect self-heal** — on every reconnect a device re-seeds its full state, so an edit lost into a half-dead socket (a `send()` that "succeeded" into a zombie connection) is recovered (B4). The re-seed is **deferred past a grace window** so it merges the relay's replay first and can't compact away a peer's concurrent edits (cross-review P1).
  - **Durable relay** — rooms (compacted logs) + blobs persist to disk (`RELAY_DATA_DIR`, atomic writes) and reload on boot, with a final flush on `SIGTERM`/`SIGINT`; a relay restart no longer starts empty and lose history (B22).
  - **Relay hardening** — `maxPayload` cap (B23); the token is sent as an auth message, not in the URL query where reverse-proxy logs would capture it, with a constant-time compare and a pre-auth connection timeout (B24); `error` listeners on the WS server, each socket, and the HTTP server so a malformed frame can't crash the process (B5); graceful close terminates live sockets.
  - **Client robustness** — a decryptable-but-malformed update is skipped, not fatal (B19); `getBlob` uses per-waiter timeouts (B18); reconnect uses exponential backoff + jitter (B33); the local `pending` buffer is bounded by snapshotting (B20).
  - **Deploy note**: the relay must be redeployed to 0.4.0 **before** clients update — the token moved off the URL, and an old relay with a token set would reject a new (URL-tokenless) client. New relays still accept the old URL-token for a smooth transition.

### New
- **Cross-device sync is turnkey** — the default relay points at the hosted `wss://sync.doushutangmu.com` endpoint (E2EE; the relay only ever sees ciphertext), and the sync panel gained a relay-token field so one device fills the relay + token once and the「生成匹配码」pairing code carries them (relay URL + token + workspace key) to the other device. No token is baked into the app.
- **Windows parity batch** (audit `docs/AUDIT_20260704.md` §4):
  - Per-window opacity on Windows (`WS_EX_LAYERED` + `SetLayeredWindowAttributes`) — global fade `Alt+H`/`Alt+S`, 半透明 toggle, 透明度 levels and per-note restore now work.
  - Windows global shortcut for new note is now **`Alt+N`** (was Ctrl+Shift+N, which clashed with Chrome/Edge incognito).
  - No menu bar on Windows (a Win32 menu strip would cover every borderless sticky); the menu accelerators are mirrored as in-app `Ctrl+…` shortcuts (new/delete/copy-plain/font size/link/checklist/float/translucent) and tooltips show `Ctrl+…`.
  - Right-click menu gains 浮动在最前面 / 半透明 / 透明度 (5 levels) / 删除便签 — mouse-only fallback for the window ops (both platforms).
- **Single-instance guard** (`tauri-plugin-single-instance`) — a second launch focuses the existing manager instead of spawning a twin process that could corrupt the manifest and let blob GC wipe images (audit B1/P0). Temp-file names now carry the pid and only stale temps are swept.

### Fixed
- **Data-loss / crash batch** (audit `docs/AUDIT_20260704.md` P1, cross-reviewed):
  - Image copy/paste no longer leaks the AEAD key: `blobKey`/`nonce` are never written to the OS clipboard (a review-caught regression from the first B2 attempt — the general clipboard is world-readable and Universal-Clipboard-synced while the ciphertext blob is readable on disk). Same-window copy/paste keeps the image via ProseMirror's internal slice; `blobId`/`mime`/`alt` still round-trip. (B2)
  - Blob GC skips blobs younger than 120s, so a just-inserted image whose note-save is still inside its 400ms debounce is no longer deleted (`list_blobs` now returns each blob's age). (B3)
  - Relay survives malformed input: added `error` listeners on the WebSocket server, each connection, and the HTTP server — a single malformed frame used to throw an uncaughtException and kill the whole relay (regression test added). (B5)
  - Tray-quit flush handshake waits for in-flight disk writes to drain (up to 10s, was a blind 3s cap) so a slow multi-MB save isn't cut off mid-rename; repeat quit clicks are ignored; **macOS ⌘Q now routes through the same handshake** instead of Tauri's default quit (was bypassing the flush entirely). (B7)
- Sticky windows set `maximizable: false` (+ capability deny): on Windows, double-clicking the drag bar used to trigger the built-in maximize before folding (B10).
- Geometry reports read the DPI scale factor fresh each time — mixed-DPI Windows setups no longer persist wrong note positions (parity Step 5).
- Global-fade state flag resyncs when a note opens, so the next fade shortcut fades everything instead of running one press out of phase (B14).
- Folded strip can be width-resized again — the left-edge hit zone had zero height on the 20px strip (B26).
- Global-shortcut handling routes on the parsed key code instead of Debug-format strings (B35); per-fire stderr logging removed and the leftover `dbg` debug command deleted (B36).
- Slim overlay scrollbars — WebView2's wide default bar ate the 260px paper (parity Step 7).
- CI: dropped the retired `macos-13` Intel runner (jobs queued 24h and cancelled every release run); macOS now ships one **universal** .dmg built on `macos-latest`.

## [0.3.0] — 2026-06-28

### New
- **Global fade shortcut** — macOS `⌥⌘0` / Windows `Alt+H` to fade all notes to near-invisible; press again (macOS) or `Alt+S` (Windows) to restore. Registered in Rust — immune to JS HMR.
- **Adjustable transparency** — per-note opacity submenu (不透明 / 85% / 70% / 55% / 40%) under 窗口 → 透明度.
- **Better resize** — all four corners + wider edge hit-zones (12–22px) so the borderless window is easy to grab from any direction; two top corners added (NW/NE).

### Improved
- Global shortcuts (`⌥⌘0`, `⌘⇧N`) moved from JS `register()` to **Rust-side** `global_shortcut().register()` — no longer silently lost on Vite HMR or when a stale release instance steals the registration.
- Removed ⌘H/⌘S menu items (replaced by the global fade shortcut which works from any app).

### Fixed
- Stale release `.app` instance could steal global shortcuts from `tauri dev`, leaving the dev build unresponsive to hotkeys.

## [0.2.0] — 2026-06-23 (sync — testing / pre-release)

### New
- **Cross-device sync** — self-built end-to-end-encrypted sync over a dumb, zero-knowledge relay (per-note content + a shared CRDT index for the note list). Each note's updates are sealed with a per-doc XChaCha20-Poly1305 key; the relay only ever sees ciphertext.
- **One-tap pairing** — one device taps「生成匹配码」(generates a strong random workspace key, copied to clipboard); the other pastes the code →同步. No manual key typing.
- **Cross-device images** — encrypted image blobs upload to the relay and resolve (cache → local disk → relay) with content-address verification at every layer.
- Sync status dot + settings panel in the manager; sync is fully **additive** (off = the app is byte-for-byte unchanged).

### Notes
- Pre-release for cross-device testing. The relay must be reachable from both devices (a shared LAN IP or a public wss endpoint); the bundled default points at a local relay.
- Cross-model reviewed (codex + Claude); data-integrity blockers (note resurrection, offline-tombstone propagation, workspace-partition) fixed — see `docs/REVIEW_SYNC_M3_20260623.md`.

## [0.1.0] — 2026-06-22

First alpha. Local-first, macOS + Windows rich-text sticky-note app (Tauri 2 + Tiptap + Yjs).

### New
- **Floating notes** — one borderless, always-on-top window per note; 8 bright Apple-style colors that auto-cycle on each new note; cascade placement near screen center.
- **Rich text** — bold / italic / underline / strikethrough / highlight / inline code; headings 1–3; bullet, numbered, and checklist (Apple-style checkbox); blockquote, code block, horizontal rule; per-selection text color; links (⌘K, with auto-linking of typed/pasted URLs); inline images (encrypted at rest).
- **Font size** — per-note ⌘= / ⌘− (Apple Stickies 调大/调小).
- **Fold** — double-click to collapse a note to a single 20 px strip; folded state, geometry, color, font, and float/translucent flags all persist across restarts.
- **Window ops** (Apple-Stickies parity) — float on top ⌥⌘F, translucent ⌥⌘T, collapse/expand all, bring all to front, hide all ⌘H / show all ⌘S.
- **Menus & shortcuts** — native macOS menu bar (文件 / 编辑 / 格式 / 颜色 / 窗口) plus a native Chinese right-click formatting menu; tray icon (new / list / quit); new note ⌘N and global ⌘⇧N; delete ⌘W.
- **Storage** — per-note Yjs CRDT doc + JSON manifest with atomic writes; content-addressed, E2EE-enveloped image blobs (XChaCha20-Poly1305 + BLAKE2b-256); durable delete with orphan-blob garbage collection.

### Improved
- `Enter` carries the active formatting; `Shift+Enter` resets to default.
- Copy / "copy as plain text" use single-newline serialization (no blank line inserted between paragraphs).
- Native OS dialogs (Tauri dialog plugin) for delete confirmation and errors, replacing unreliable `window.confirm`/`alert`.

### Fixed
- 12 bugs from the bug-hunt + two-party review (quit/flush handshake, close-event ordering, fold re-entrancy, strict write propagation, orphan/TOCTOU guards, blob GC, temp-file cleanup) — see [`docs/BUGHUNT_20260620.md`](docs/BUGHUNT_20260620.md).
- Menu/right-click actions target only the focused note (no cross-window broadcast).
- Folded title persists and shows immediately on reopen; the close × is clickable on the folded strip.
