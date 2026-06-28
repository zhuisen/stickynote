# Changelog

All notable changes to stickynote are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/); versions follow SemVer (`X.Y.Z`).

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
