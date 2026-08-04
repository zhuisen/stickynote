# stickynote

Local-first, cross-platform (macOS + Windows) rich-text sticky-note app — Apple-Stickies-style floating desktop notes, built on Tauri 2 + Tiptap + Yjs. Notes live as CRDT documents on disk; images are encrypted at rest. Each note is its own borderless, always-on-top desktop window.

> Status: **0.6.0** — macOS + Windows installers via CI (see [Building installers](#building-installers)). Cross-device end-to-end-encrypted sync is built in (see [Sync](#sync)).

## Features

**Editing (Tiptap / ProseMirror)**
- Bold ⌘B · Italic ⌘I · Underline ⌘U · Strikethrough ⌘⇧X · Highlight ⌘⇧H · Inline code ⌘E
- Headings 1/2/3 ⌥⌘1·2·3 · Bullet ⌘⇧8 · Numbered ⌘⇧7 · Checklist ⌘⇧L (Apple-style checkbox)
- Blockquote · Code block ⌥⌘C · Horizontal rule ⌥⌘− · Text color (7 colors) · Link ⌘K (auto-links typed/pasted URLs)
- Font size ⌘= / ⌘− (per note) · Inline images (encrypted at rest)
- `Enter` carries the active formatting; `Shift+Enter` resets to default
- Native right-click formatting menu (Chinese) · Copy as plain text ⌘⇧C (single-newline serialization)

**Notes & windows (Apple-Stickies parity)**
- One borderless always-on-top window per note · 8 bright Apple-style colors (auto-cycle on new note)
- Fold to a single strip (persisted) · resize from edges/corners · cascade placement near screen center
- Fold ⌥⌘. · Float on top ⌥⌘F · Translucent ⌥⌘T · Adjustable opacity (5 levels) · Collapse/Expand all · Bring all to front
- **Global fade**: macOS `⌥⌘0` / Windows `Alt+H` to fade all notes; press again / `Alt+S` to restore (works from any app)
- New note ⌘N (also global ⌘⇧N; Windows global `Alt+N`) · Delete ⌘W (empty = instant, has content = confirm)
- **Tags**: right-click a note → 标签… (comma-separated). The manager's filter bar and each list row show them as colored pills (a stable hue per tag name, tuned for light/dark) — click a chip to filter, click again to clear; search matches tags too. Tags sync across devices.
- **Richer note list**: each row shows a kind icon (📷/☑/📝), title, a dimmed body preview, relative edit time, and colored tag pills, with the note's color as a slim band down the left.
- Tray icon → a card popover panel (new · hide/show all · fold/expand all · bring to front · list · ⚙ settings · quit) on either click · native macOS menu bar (文件 / 编辑 / 格式 / 颜色 / 窗口)
- **Launch at login**: toggle in the popover's ⚙ settings card — macOS via a LaunchAgent, Windows via the registry Run key (`tauri-plugin-autostart`)
- **Windows parity**: window opacity via layered windows; no menu bar — the ⌘ accelerators are mirrored as
  Ctrl+… in-app shortcuts, and the right-click menu carries the window ops (float / translucent / opacity / delete).
  Note: `Alt+H`/`Alt+S`/`Alt+N` are registered system-wide while stickynote runs (they shadow e.g. Outlook's Alt+S).

**Storage**
- Local-first: per-note Yjs doc + JSON manifest, atomic writes (temp + fsync + rename)
- Content-addressed, E2EE-enveloped image blobs (XChaCha20-Poly1305) · durable delete + orphan-blob GC

**Sync**
- Off by default; open ⚙ → 同步设置. One device fills the relay URL (defaults to `wss://sync.doushutangmu.com`) + token, taps「生成匹配码」to copy a pairing code (relay + token + workspace key); the other device pastes it →同步.
- End-to-end encrypted: each note's updates are sealed with a per-doc XChaCha20-Poly1305 key derived from the workspace key; the relay is a dumb, zero-knowledge broadcast + blob stash that only ever sees ciphertext. It compacts per-doc logs via client snapshots, persists to disk, and re-seeds on reconnect.
- Self-hosting the relay: `pnpm --filter @stickynote/relay bundle` → run `dist/relay.cjs` with `PORT`, `RELAY_TOKEN`, and `RELAY_DATA_DIR` set (put it behind TLS for `wss://`). The full deploy / update / host-migration runbook — including the verification chain and the ordering rules that avoid a Let's Encrypt rate-limit stall — is in [`docs/DEPLOY.md`](docs/DEPLOY.md).

## Architecture

Four global decisions (see [`docs/00-decisions.md`](docs/00-decisions.md)):

- **D1** — All CRDT logic lives in the webview (Yjs); Rust persists opaque bytes only.
- **D2** — One Yjs doc per note + a manifest of list metadata (lazy-load friendly).
- **D3** — Image blobs use a random-key envelope (XChaCha20-Poly1305 + BLAKE2b-256 `blobId`); the key rides inside the E2EE note doc.
- **D4** — At-rest layered keys.

The full 14-chapter design lives in [`docs/BUILD_PLAN.md`](docs/BUILD_PLAN.md) and [`docs/sections/`](docs/sections/) (design history). The implemented feature gap-analysis vs mainstream apps is in [`docs/FEATURE_SURVEY_20260621.md`](docs/FEATURE_SURVEY_20260621.md).

## Repository layout

```
stickynote/
├── apps/
│   ├── desktop/        # Tauri 2 app (Rust backend + Tiptap/Yjs webview)  ← the product
│   │   ├── src/        #   TS: app.ts (manager) · sticky.ts (note window) · popover.ts (tray popover) · store.ts · types.ts
│   │   └── src-tauri/  #   Rust: persistence, tray + popover, native macOS menu bar, window ops, autostart
│   ├── relay/          # @stickynote/relay — zero-knowledge WebSocket sync relay (tested; deployed separately, see docs/DEPLOY.md)
│   └── demo/           # browser-only preview (no persistence)
├── packages/
│   └── core/           # @stickynote/core — Yjs note doc, ids, blob crypto, sync provider (tested)
└── docs/               # design plan, decisions, reviews, feature survey
```

## Development

Requirements: Node ≥ 18, pnpm, Rust (stable) + the Tauri prerequisites for your OS.

```bash
pnpm install
STICKYNOTE_DEV_DATA=1 pnpm --filter @stickynote/desktop app   # tauri dev (Vite on :5181 + native window)
```

> **Always set `STICKYNOTE_DEV_DATA=1` for dev runs.** Without it the dev build reads and writes the
> *installed* app's real data directory, so iterating on dev can move or clobber your actual notes.
> The variable switches the backend to a separate `stickynote-dev/` data dir; release builds always
> use the stable `stickynote/` one.

Other useful commands:

```bash
pnpm --filter @stickynote/core test                 # vitest (core CRDT/crypto)
pnpm --filter @stickynote/relay test                # vitest (relay E2E over a real WebSocket)
pnpm --filter @stickynote/desktop exec tsc --noEmit  # typecheck
( cd apps/desktop/src-tauri && cargo check )         # Rust check
pnpm --filter @stickynote/demo dev                   # browser preview
```

## Building installers

Bundling is enabled in [`apps/desktop/src-tauri/tauri.conf.json`](apps/desktop/src-tauri/tauri.conf.json).

```bash
pnpm --filter @stickynote/desktop app:build          # tauri build → installer for the host OS
```

- **macOS** → `.dmg` + `.app` under `apps/desktop/src-tauri/target/release/bundle/`.
- **Windows** → `.exe` (NSIS) / `.msi` — built on a Windows runner via GitHub Actions (`.github/workflows/release.yml`). Cross-compiling a Windows installer from macOS is unreliable; CI is the supported path.

Tag a release (`vX.Y.Z`) to trigger the CI build; installers are attached to the GitHub Release.

## Data location

- macOS: `~/Library/Application Support/com.stickynote.desktop/stickynote/`
  - `index.bin` (manifest, JSON) · `notes/<id>.bin` (Yjs state) · `blobs/<hash>` (encrypted image bytes)
- Windows: `%APPDATA%\com.stickynote.desktop\stickynote\`

## License

Proprietary / private. Not yet licensed for redistribution.
