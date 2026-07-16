# Changelog

All notable changes to stickynote are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/); versions follow SemVer (`X.Y.Z`).

## [0.6.0] — 2026-07-14

### New
- **Launch at login** — the tray popover gained a ⚙ settings button that reveals a 开机自启 (launch-at-login) toggle. When on, stickynote starts automatically when you log in — macOS via a LaunchAgent, Windows via the registry Run key (official `tauri-plugin-autostart`).
- **Fold keyboard shortcut** — a single note folds/unfolds with `⌥⌘.` (macOS) / `Ctrl+Alt+.` (Windows), and a 折叠 item was added to the right-click menu. Previously folding one note was only possible by double-clicking its top bar.
- **Right-click shortcut hints** — every sticky-note context-menu item now shows its keyboard shortcut (⌘ on macOS / Ctrl on Windows), rendered right-aligned so the shortcuts are discoverable straight from the menu.

### Changed
- Version declarations aligned across `package.json` (root + desktop), `Cargo.toml`, `tauri.conf.json`, and the README to `0.6.0`.

## [0.5.0] — 2026-07-13

### New
- **Visualized colored tags** — every tag now renders as a colored pill (a stable hue derived from the tag name, so the same label is always the same color), with a matching dot, in the manager's filter bar and on each list row. Colors are tuned separately for light/dark and recolor live when the system appearance flips. The note's own color also shows as a slim band down the left of each row.
- **Tray popover panel** — left-clicking the menu-bar icon now opens a rounded, WPS-style card panel instead of the plain system menu: a status header (note count · sync state · most-recent note), side-by-side 隐藏所有 / 显示所有 buttons, a 新建 / 全部折叠 / 全部展开 / 前置全部窗口 / 退出 list, and a 最近便签 section (recent notes with their colored tags — click to open). It positions itself under the icon (flipping above it on a bottom taskbar), follows the monitor under the icon on multi-display / mixed-DPI setups, and dismisses on blur or Esc. Either mouse button opens the panel — there is no separate native tray menu. Cross-model reviewed (Fable): fixed a quit-handshake stall (the new window inflated the ack target without acking) and hardened multi-monitor / Windows vertical positioning.

### Changed
- Version declarations aligned across `package.json` (root + desktop), `Cargo.toml`, `tauri.conf.json`, and the README to `0.5.0`.

## [0.4.4] — 2026-07-13

### New
- **Richer note list** — each row in the manager now shows a kind icon (📷 image / ☑ checklist / 📝 text), the title, a dimmed one-line body preview, and a relative edit time, so notes are distinguishable at a glance. Preview/kind are derived per device from its own note content (not synced).
- **Tags** — notes can carry labels (right-click a note → 标签…, comma-separated). The manager shows a tag-filter chip bar above the list (click to filter, click again to clear), per-row tag chips, and the search box matches tags too. Tags sync across devices (shared metadata). Cross-model reviewed (Fable): fixed an attribute-injection (XSS) hole in the list render, an array-compare false negative, and a stale-tags-on-open lost-update.

## [0.4.3] — 2026-07-13

### New
- **Tray menu global actions** — the menu-bar (tray) icon's menu now carries quick全局 actions: 隐藏所有便签 / 显示所有便签 (hide/show every open note), 全部折叠 / 全部展开, and 前置全部窗口, alongside 新建便签 / 便签列表 / 退出. It shows on both left- and right-click.

### Fixed
- **Image insert cap corrected** — the max inserted-image size is now 5 MiB (was 6 MiB). A 6 MiB image's base64 landed at exactly the relay's 8 MiB payload cap and, with the JSON envelope + AEAD nonce/tag, was rejected — so a max-size image inserted locally but silently never synced (cross-model review, Fable).
- **"Recently edited" no longer drifts to "last received"** — only a LOCAL edit bumps a note's `updatedAt` now; a relayed remote merge no longer re-echoes an index update from every device that merely received the edit (cross-model review, Fable).

### Changed
- **Production error surface** — uncaught webview errors (`window.onerror` / `unhandledrejection`) and Rust panics are routed to the OS log (Console.app / `log show`), so a bundled app's silent failures are diagnosable after the fact.
- **CI quality gate** — a new `ci.yml` runs typecheck + the core/relay test suites + `cargo check` on every branch push and PR (installers stay on the `v*` tag in `release.yml`).
- Version declarations aligned across `package.json` (root + desktop), `Cargo.toml`, `tauri.conf.json`, and the README to `0.4.3`.

### Removed
- Dead `animate_height` command (~50 lines of unused `unsafe` objc2) and its `objc2-foundation` dependency.

## [0.4.2] — 2026-07-11

### Changed
- **No Dock icon** — stickynote runs as a menu-bar / tray app (macOS activation policy `Accessory`), so it no longer occupies a Dock slot or a ⌘Tab entry. The tray icon (新建 / 便签列表 / 退出) is the entry point; note windows are unaffected.

## [0.4.1] — 2026-07-11

### Fixed
- **Dev builds no longer touch installed-app data** — a dev/test launch (`STICKYNOTE_DEV_DATA=1`) uses a separate `stickynote-dev/` data dir, so rebuilding the app for testing can't move your notes, positions, or sync config. Real builds always use the stable `stickynote/` dir, so a version update never loses data.
- **Remaining audit bug batch** (`docs/AUDIT_20260704.md` P2/P3):
  - Note windows no longer resurrect on restart if you close them during the first second of load; the close/quit handlers register before the slow content load and gate the save until the note's bytes are applied (B8). Blob preloading is parallelized.
  - Folded notes persist their dragged position, and the tray-quit path flushes geometry (B9); folding a note shrunk to the 20px minimum no longer makes it un-expandable (B29).
  - Body-only edits now bump the "recently edited" timestamp so the manager order and synced index don't freeze (B15).
  - Copying text keeps `Shift+Enter` line breaks instead of concatenating the lines (B12).
  - Deleting a note can't be resurrected by a stale in-flight manifest save — all manifest writes are serialized (B13); a window-destroy race no longer aborts the delete (B17).
  - Cross-device rename/recolor mirrors the authoritative synced index instead of comparing skewed device wall-clocks, which could permanently ignore a peer's change (B16).
  - Inserting an image that fails to save, or is over ~6 MB, now shows an error instead of silently doing nothing (B28); a failed save-on-quit surfaces a message instead of being swallowed (B11).
  - 全部折叠/全部展开 no longer leaves a note in a mixed state if it was mid-fold (B27); concurrent sync-config changes are single-flighted (B30); pairing into a workspace drops the throwaway welcome note so it isn't duplicated (B31).
  - Durability: `atomic_write` fsyncs the parent directory so a save survives power loss (B25). Sync internals: a second subscriber to a room gets history (B32); persisted-but-unacked local changes are resumed on re-open instead of dropped (B34).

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
