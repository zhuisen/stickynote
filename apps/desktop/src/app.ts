import * as Y from 'yjs'
import {
  newNoteId,
  createNoteDoc,
  appendParagraph,
  appendTaskItem,
  collectBlobRefs,
  deriveListInfo,
  createIndexDoc,
  upsertNoteMeta,
  tombstoneNote,
  listLiveNotes,
  readNoteMeta,
  type DocHandle,
} from '@stickynote/core'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'
import { listen, emit } from '@tauri-apps/api/event'
// global shortcuts (⌥⌘0, ⌘⇧N) are now registered in RUST — immune to JS HMR/reload
import { ask, message } from '@tauri-apps/plugin-dialog'
import { loadManifest, saveManifest, loadNoteStrict, saveNote, deleteNoteFile, listBlobs, deleteBlob, flushAck, installErrorHooks } from './store.js'
import { loadSyncIndex, saveSyncIndex, loadSyncConfig, saveSyncConfig, type SyncConfig } from './store.js'
import { PERSISTENT } from './store.js'
import {
  startSync,
  openSyncedDoc,
  syncIndexDocId,
  onSyncStatus,
  encodePairingCode,
  decodePairingCode,
  randomWorkspaceKey,
  isRandomWorkspaceKey,
  isValidRelayUrl,
  type SyncStatus,
} from './sync.js'
import { COLORS, COLLAPSED_H, DEFAULT_FONT, EV_META, EV_CLOSED, EV_DELETE, type NoteMeta, type MetaPatch } from './types.js'
import './style.css'

/**
 * Manager window — the small launcher that lists every sticky and opens each as its
 * own floating, borderless, always-on-top desktop window (macOS Stickies style).
 * It owns the manifest (list metadata); note CONTENT lives in each sticky window.
 * Stickies report title/color/geometry/close back over Tauri events.
 */

installErrorHooks('manager') // funnel uncaught errors to the OS log (Fable TOP5 #5)

const DEFAULT_W = 260
const DEFAULT_H = 260
const IS_MAC = navigator.userAgent.includes('Mac')
let manifest: NoteMeta[] = []
let query = ''
let tagFilter = '' // active tag chip in the manager; '' = show all
let allHidden = false // are all sticky windows currently faded (global ⌥⌘0 toggle)

// New notes appear in the CENTER region (easy to spot), but each is offset so they don't
// stack invisibly into one: a short diagonal cascade CENTERED on the screen, wrapping every
// WRAP notes. Earlier this anchored at the top-left corner — too easy to miss.
let cascade = 0
function nextCascadePos(): { x: number; y: number } {
  const sw = window.screen.availWidth || 1440
  const sh = window.screen.availHeight || 900
  const cx = Math.round(sw / 2 - DEFAULT_W / 2) // note top-left that centers it
  const cy = Math.round(sh / 2 - DEFAULT_H / 2)
  const STEP = 36
  const WRAP = 6
  const k = cascade % WRAP
  cascade++
  const span = (WRAP - 1) * STEP // cluster the diagonal symmetrically around center
  let x = cx - Math.round(span / 2) + k * STEP
  let y = cy - Math.round(span / 2) + k * STEP
  // never let a note leave the screen
  x = Math.max(24, Math.min(x, sw - DEFAULT_W - 24))
  y = Math.max(24, Math.min(y, sh - DEFAULT_H - 24))
  return { x, y }
}

const app = document.querySelector<HTMLDivElement>('#app')!
app.innerHTML = `
  <div class="mgr">
    <div class="mgr-head">
      <span class="logo">🗒️</span> 便签
      <span class="hgrow"></span>
      <span id="syncdot" class="syncdot" data-s="off" title="同步未开启"></span>
      <button id="settings" class="iconbtn" title="同步设置">⚙</button>
    </div>
    <input id="search" class="search" placeholder="搜索标题 / 正文 / 标签…" />
    <div id="tagfilter" class="mgr-tags"></div>
    <div class="mgr-list" id="list"></div>
    <button id="new" class="newbtn">＋ 新建桌面便签</button>
    <div class="mgr-foot" id="foot"></div>
    <div id="syncpanel" class="syncpanel" hidden>
      <div class="sp-title">同步设置 <button id="sp-close" class="sp-x" title="关闭">×</button></div>
      <input id="sp-url" class="sp-input" placeholder="relay 地址（wss://sync.doushutangmu.com）" />
      <input id="sp-token" class="sp-input" type="password" placeholder="relay 令牌（token，留空 = 无鉴权）" autocomplete="off" />
      <button id="sp-gen" class="sp-save">📋 生成匹配码（复制到剪贴板）</button>
      <div class="sp-or">—— 或 ——</div>
      <input id="sp-code" class="sp-input" placeholder="粘贴对方的匹配码（sn1:…）" />
      <button id="sp-paste" class="sp-save">粘贴并同步</button>
      <div class="sp-actions">
        <button id="sp-off" class="sp-cancel">关闭同步</button>
      </div>
      <div class="sp-hint" id="sp-hint">一台点「生成匹配码」复制，另一台粘贴进来即可同步。改动对已打开的便签需重开生效。</div>
    </div>
  </div>
`
const $ = <T extends HTMLElement>(s: string): T => app.querySelector<T>(s)!
$('#foot').textContent = PERSISTENT ? '💾 本地持久化 · 拖便签到桌面任意处' : '🌐 浏览器预览（无窗口/持久化）'

let saveTimer = 0
// Every manifest write goes through ONE serialized chain that always persists the CURRENT `manifest`.
// This stops a debounced persist() from interleaving with a structural delete and writing a stale
// array back to disk (which resurrected a just-deleted note as a file-less ghost — audit B13).
let manifestChain: Promise<unknown> = Promise.resolve()
function writeManifest(): Promise<boolean> {
  const p = manifestChain.then(async () => {
    try {
      await saveManifest(manifest)
      return true
    } catch (e: unknown) {
      console.error('[manifest]', e)
      return false
    }
  })
  manifestChain = p.catch(() => {})
  return p
}
function persist(): void {
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => void writeManifest(), 300)
}
function find(id: string): NoteMeta | undefined {
  return manifest.find((m) => m.id === id)
}
const MUTABLE: ReadonlySet<string> = new Set(['title', 'preview', 'kind', 'tags', 'color', 'x', 'y', 'w', 'h', 'open', 'collapsed', 'onTop', 'translucent', 'alpha', 'fontPx', 'updatedAt'])
const VISIBLE: ReadonlySet<string> = new Set(['title', 'preview', 'kind', 'tags', 'color', 'open'])
function mergeMeta(id: string, patch: Partial<NoteMeta>): void {
  const m = find(id)
  if (!m) return
  let changed = false
  let visibleChanged = false
  let sharedChanged = false
  const mr = m as unknown as Record<string, unknown>
  const pr = patch as unknown as Record<string, unknown>
  for (const k of Object.keys(patch)) {
    if (!MUTABLE.has(k)) continue // never let an event overwrite id/createdAt (P1-3)
    if (mr[k] === pr[k]) continue // unchanged → don't re-persist/re-push a value we already hold; this
    // kills the remote-echo index frame (a device that merely RECEIVED a title change re-publishing
    // it) and redundant geometry writes (cross-model review, Fable B3)
    mr[k] = pr[k]
    changed = true
    if (VISIBLE.has(k)) visibleChanged = true
    // title/color/updatedAt/tags are SHARED (synced index); preview/kind stay device-local (derived)
    if (k === 'title' || k === 'color' || k === 'updatedAt' || k === 'tags') sharedChanged = true
  }
  if (!changed) return
  persist()
  if (sharedChanged) pushToIndex(id, { title: m.title, color: m.color, updatedAt: m.updatedAt, tags: m.tags ?? [] })
  if (visibleChanged) renderList() // skip a full DOM rebuild for pure geometry updates (P2-2)
}

function esc(s: string): string {
  // escape ATTRIBUTE-safe too (" and '): tags + note ids can arrive from a synced peer, and they're
  // interpolated into data-* attributes — an unescaped " would break out and inject (Fable P1/XSS)
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
function kindIcon(k?: string): string {
  return k === 'image' ? '📷' : k === 'task' ? '☑' : '📝'
}
const prefersDark = (): boolean => window.matchMedia('(prefers-color-scheme: dark)').matches
/** stable hue 0–359 from a tag string, so the SAME tag always renders in the SAME color. */
function tagHue(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0
  return h % 360
}
/** soft-tinted pill bg/fg for a tag, tuned per light/dark so the text stays legible on both. */
function tagInlineStyle(t: string): string {
  const h = tagHue(t)
  return prefersDark()
    ? `background:hsl(${h} 45% 26%);color:hsl(${h} 85% 82%)`
    : `background:hsl(${h} 70% 93%);color:hsl(${h} 55% 34%)`
}
/** the little same-hue dot that leads each colored tag pill. */
function tagDot(t: string): string {
  return `<span class="tdot" style="background:hsl(${tagHue(t)} 70% 55%)"></span>`
}
/** short relative time for the list row (刚刚 / N 分钟前 / N 小时前 / 昨天 / M月D日). */
function relTime(ts: number): string {
  const d = Date.now() - ts
  if (d < 60_000) return '刚刚'
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时前`
  if (d < 172_800_000) return '昨天'
  const dt = new Date(ts)
  return `${dt.getMonth() + 1}月${dt.getDate()}日`
}
/** render the tag-filter chip bar (all distinct tags across notes; active one highlighted). */
function renderTagBar(): void {
  const all = new Set<string>()
  for (const m of manifest) for (const t of m.tags ?? []) all.add(t)
  if (tagFilter && !all.has(tagFilter)) tagFilter = '' // active tag vanished → clear, don't wedge the list (Fable P3)
  const el = $('#tagfilter')
  const list = [...all].sort()
  el.innerHTML = list.length
    ? list
        .map(
          (t) =>
            `<button class="tagchip${t === tagFilter ? ' on' : ''}" style="${tagInlineStyle(t)}" data-tag="${esc(t)}">${tagDot(t)}${esc(t)}</button>`,
        )
        .join('')
    : ''
}
function renderList(): void {
  renderTagBar()
  const q = query.toLowerCase()
  const items = manifest
    .filter(
      (m) =>
        (!tagFilter || (m.tags ?? []).includes(tagFilter)) &&
        (!q ||
          m.title.toLowerCase().includes(q) ||
          (m.preview ?? '').toLowerCase().includes(q) ||
          (m.tags ?? []).some((t) => t.toLowerCase().includes(q))),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
  $('#list').innerHTML =
    items
      .map((m) => {
        const c = COLORS.find((x) => x.key === m.color)?.hex ?? '#fff7d6'
        const dot = m.open ? '<span class="open-dot" title="已在桌面"></span>' : ''
        const title = esc(m.title || '新便签')
        const preview = esc(m.preview ?? '')
        const tags = (m.tags ?? [])
          .map((t) => `<span class="row-tag" style="${tagInlineStyle(t)}">${tagDot(t)}${esc(t)}</span>`)
          .join('')
        const id = esc(m.id) // ids can come from a synced peer — escape before the data-* attrs
        return `<div class="row" data-id="${id}">
          <button class="row-open" data-open="${id}">
            <span class="swatch" style="background:${c}"></span>
            <span class="row-main">
              <span class="row-line1"><span class="row-kind">${kindIcon(m.kind)}</span><span class="row-t">${title}</span>${dot}</span>
              <span class="row-sub"><span class="row-prev">${preview}</span><span class="row-time">${relTime(m.updatedAt)}</span></span>
              ${tags ? `<span class="row-tags">${tags}</span>` : ''}
            </span>
          </button>
          <button class="row-x" data-del="${id}" title="删除">×</button>
        </div>`
      })
      .join('') || `<div class="empty">${query ? '无匹配' : '还没有便签'}</div>`
}

const opening = new Set<string>()
async function openSticky(m: NoteMeta): Promise<void> {
  const label = `sticky-${m.id}`
  if (opening.has(label)) return
  opening.add(label) // set BEFORE any await to close the TOCTOU window (P1-F)
  let existing: WebviewWindow | null
  try {
    existing = await WebviewWindow.getByLabel(label)
  } catch (e: unknown) {
    opening.delete(label) // don't leak the in-flight lock if getByLabel rejects (P1-F edge)
    console.error('[openSticky] getByLabel failed:', e)
    return
  }
  if (existing) {
    opening.delete(label)
    await existing.setFocus()
    return
  }
  // a folded note reopens FOLDED (persisted): open at the strip height, pass the expanded
  // height (eh) so double-click can restore it, the title (t) so the strip shows it INSTANTLY
  // without waiting on editor init, and tell the sticky to boot collapsed.
  const folded = !!m.collapsed
  const foldParams = folded
    ? `&collapsed=1&eh=${m.h || DEFAULT_H}&t=${encodeURIComponent(m.title || '便签')}`
    : ''
  const top = m.onTop === false ? '0' : '1'
  const alpha = m.alpha ?? (m.translucent ? 0.78 : 1) // back-compat: legacy `translucent` -> 0.78
  const tagsParam = m.tags && m.tags.length ? `&tags=${encodeURIComponent(m.tags.join(','))}` : ''
  const url = `sticky.html?note=${m.id}&color=${m.color}&fp=${m.fontPx || DEFAULT_FONT}&top=${top}&al=${alpha}${foldParams}${tagsParam}`
  const opts = {
    url,
    width: m.w || DEFAULT_W,
    height: folded ? COLLAPSED_H : m.h || DEFAULT_H,
    minWidth: 180,
    minHeight: 20, // aggressive: notes can be dragged down to a 20px sliver
    decorations: false,
    maximizable: false, // dblclick on the drag bar must FOLD, never trigger the built-in maximize (B10)
    ...(IS_MAC ? {} : { shadow: false }), // Windows: the default shadow paints a 1px border on the borderless paper
    alwaysOnTop: m.onTop ?? true, // 浮动在最前面 (per-note, toggled via ⌥⌘F)
    resizable: true,
    title: m.title || '便签',
    focus: true,
    ...(m.x !== null && m.y !== null ? { x: m.x, y: m.y } : {}),
  }
  const w = new WebviewWindow(label, opts)
  // a freshly opened note is fully visible — resync the global-fade flag so the next
  // fade shortcut fades EVERYTHING instead of "restoring" out of phase (B14)
  allHidden = false
  const done = (): void => {
    opening.delete(label)
  }
  w.once('tauri://created', done)
  w.once('tauri://error', (e) => {
    done()
    // eslint-disable-next-line no-console
    console.error('[sticky window]', label, e)
  })
  window.setTimeout(done, 3000) // safety: never leak the in-flight lock
}

// deterministic id for the first-run welcome note: if two fresh installs each seed one and then
// pair, sharing the id lets the CRDT index merge them into a single entry instead of two (audit B31).
const WELCOME_ID = 'facade00-0000-7000-8000-000000000001'

async function createSticky(seed?: (doc: Y.Doc) => void, fixedId?: string): Promise<void> {
  const id = fixedId ?? newNoteId()
  if (seed) {
    const doc = createNoteDoc()
    seed(doc)
    try {
      await saveNote(id, Y.encodeStateAsUpdate(doc))
    } catch (e: unknown) {
      // P1-E: a failed note write must NOT leave an orphan manifest entry
      console.error('[createSticky] save failed:', e)
      await message('新建便签失败（写入磁盘出错）。', { title: '出错', kind: 'error' })
      return
    }
  }
  const pos = nextCascadePos() // place at a fresh cascaded spot, not screen center
  const m: NoteMeta = {
    id,
    title: '新便签',
    color: COLORS[manifest.length % COLORS.length]!.key, // cycle colors so each new note differs
    x: pos.x,
    y: pos.y,
    w: DEFAULT_W,
    h: DEFAULT_H,
    open: true,
    collapsed: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  manifest.push(m)
  pushToIndex(id, sharedMetaPatch(m)) // sync shared metadata (no-op when sync is off)
  persist()
  renderList()
  await openSticky(m)
}

/** Delete a note for good (manifest + file + orphan blobs). No confirm — callers decide. */
async function removeNote(id: string): Promise<void> {
  tombstoneInIndex(id) // soft-delete in the synced index so the delete propagates (no-op when off)
  const w = await WebviewWindow.getByLabel(`sticky-${id}`)
  // the sticky may be racing its own ⌘W destroy — a rejected destroy() must not abort the removal
  // and leave the note alive in the list (audit B17)
  if (w) await w.destroy().catch((e: unknown) => console.error('[removeNote] destroy race:', e))
  // reflect the removal in-memory IMMEDIATELY so a concurrent persist can't write the note back
  // (B13); the serialized writeManifest() then persists WITHOUT the note. Only unlink the file if
  // that write succeeded, else roll the in-memory removal back (P1-1: never lose the content file).
  const prev = manifest
  manifest = manifest.filter((m) => m.id !== id)
  window.clearTimeout(saveTimer)
  if (!(await writeManifest())) {
    console.error('[removeNote] manifest save failed — restoring the note')
    manifest = prev
    renderList()
    void writeManifest()
    return
  }
  await deleteNoteFile(id)
  renderList()
  void gcBlobs() // reclaim image blobs no longer referenced by any note
}

async function deleteSticky(id: string): Promise<void> {
  // native dialog (window.confirm is unreliable in the Tauri 2 webview — it silently returned
  // false, so the manager × never deleted anything)
  const ok = await ask('删除这条便签？删除后无法恢复。', {
    title: '删除便签',
    kind: 'warning',
    okLabel: '删除',
    cancelLabel: '取消',
  })
  if (!ok) return
  await removeNote(id)
}

/**
 * Mark-sweep blob GC. Blobs are content-addressed and can be shared by multiple notes,
 * so we must NOT delete per-note; instead collect every blobId referenced by ANY live
 * note, then delete blob files outside that set. (review deferred item, now implemented)
 */
async function gcBlobs(): Promise<void> {
  if (!PERSISTENT) return
  const referenced = new Set<string>()
  let listChanged = false
  let aborted = false // a load/parse failure leaves `referenced` PARTIAL → we must not sweep (P1-G)
  for (const m of manifest) {
    let bytes: Uint8Array | null
    try {
      bytes = await loadNoteStrict(m.id) // throws on a real IO error (P1-G)
    } catch (e: unknown) {
      console.error('[gc] note load failed — skipping the blob sweep:', e)
      aborted = true
      break
    }
    if (!bytes) continue // missing file = a brand-new empty note, no blobs
    const doc = createNoteDoc()
    try {
      Y.applyUpdate(doc, bytes)
    } catch {
      console.error('[gc] corrupt note — skipping the blob sweep:', m.id)
      aborted = true
      break
    }
    for (const ref of collectBlobRefs(doc)) referenced.add(ref.blobId)
    // piggyback on the same loaded doc: refresh the list row's preview + kind (device-local, derived
    // from content — each device fills these from its own synced copy; not pushed to the index)
    const { preview, kind } = deriveListInfo(doc)
    if (preview !== (m.preview ?? '')) {
      m.preview = preview
      listChanged = true
    }
    if (kind !== m.kind) {
      m.kind = kind
      listChanged = true
    }
  }
  if (listChanged) {
    persist()
    renderList()
  }
  if (aborted) return // partial ref set → never delete a possibly-still-referenced blob (P1-G)
  for (const b of await listBlobs()) {
    // never GC a freshly written blob (<120s): it may be referenced only by a note whose save is
    // still inside its 400ms debounce, so it looks unreferenced on disk right now (audit B3)
    if (b.ageSecs < 120) continue
    if (!referenced.has(b.id)) await deleteBlob(b.id)
  }
}

// ---------- sync (method A): a synced CRDT index doc bridged to the local manifest ----------
// SHARED metadata (title/color/createdAt/updatedAt/deleted) lives in a synced Yjs index doc;
// DEVICE-LOCAL view state (geometry/open/collapsed/onTop/translucent/fontPx) stays in the manifest.
// Sync is purely ADDITIVE — when off, indexDoc is null and the app behaves exactly as before.
let indexDoc: Y.Doc | null = null
let indexHandle: DocHandle | null = null
let indexUpdateListener: (() => void) | null = null
let reconciling = false
let reconcilePending = false
let syncIndexSaveTimer = 0
let syncGeneration = 0 // bumped per startIndexSync; a stale interleaved run aborts (audit B30)

// NB: never writes `deleted` — only tombstoneNote() ever sets it (so seeding can't resurrect a
// remotely-deleted note). Absent `deleted` defaults to live in indexDoc (cross-model review P0-1).
function sharedMetaPatch(m: NoteMeta): { title: string; color: string; createdAt: number; updatedAt: number; tags: string[] } {
  return { title: m.title, color: m.color, createdAt: m.createdAt, updatedAt: m.updatedAt, tags: m.tags ?? [] }
}
/** Push a note's SHARED metadata into the synced index (no-op when sync is off). */
function pushToIndex(id: string, patch: Partial<{ title: string; color: string; createdAt: number; updatedAt: number; tags: string[] }>): void {
  if (indexDoc) upsertNoteMeta(indexDoc, id, patch)
}
function tombstoneInIndex(id: string): void {
  if (indexDoc) tombstoneNote(indexDoc, id, Date.now())
}

function persistSyncIndex(): void {
  window.clearTimeout(syncIndexSaveTimer)
  syncIndexSaveTimer = window.setTimeout(() => {
    if (indexDoc) {
      void saveSyncIndex(syncIndexDocId(), Y.encodeStateAsUpdateV2(indexDoc)).catch((e: unknown) => console.error('[sync-index]', e))
    }
  }, 300)
}

/** index -> manifest reconciliation (idempotent; NEVER writes back to the index → no loop). */
async function reconcileFromIndex(): Promise<void> {
  if (!indexDoc) return
  if (reconciling) {
    reconcilePending = true
    return
  }
  reconciling = true
  try {
    do {
      reconcilePending = false
      await reconcileOnce()
    } while (reconcilePending)
  } finally {
    reconciling = false
  }
}
async function reconcileOnce(): Promise<void> {
  if (!indexDoc) return
  let changed = false
  // 1) remote tombstones -> remove locally (no index write-back)
  for (const m of [...manifest]) {
    if (readNoteMeta(indexDoc, m.id)?.deleted) {
      await removeNoteLocal(m.id)
      changed = true
    }
  }
  // 2) live notes -> create the ones seen on another device + refresh shared fields
  for (const { id, meta } of listLiveNotes(indexDoc)) {
    const m = find(id)
    if (!m) {
      const pos = nextCascadePos()
      manifest.push({
        id,
        title: meta.title || '新便签',
        color: meta.color || 'butter',
        tags: meta.tags ?? [],
        x: pos.x,
        y: pos.y,
        w: DEFAULT_W,
        h: DEFAULT_H,
        open: false, // appears in the list; not auto-popped as a window
        collapsed: false,
        createdAt: meta.createdAt || Date.now(),
        updatedAt: meta.updatedAt || Date.now(),
      })
      changed = true
    } else {
      // the index is the AUTHORITATIVE shared-metadata source, already CRDT-resolved across devices
      // (concurrent renames converge by Yjs clock, and every local edit is pushed up via mergeMeta),
      // so MIRROR it directly. The old wall-clock gate mis-fired on skewed device clocks: a fast-
      // clock device permanently ignored a peer's rename and re-seeded the stale value on restart
      // (audit B16). No write-back here → no loop.
      const nt = meta.title || m.title
      const nc = meta.color || m.color
      const nu = meta.updatedAt || m.updatedAt
      const ntags = meta.tags ?? []
      const tagsChanged = JSON.stringify(ntags) !== JSON.stringify(m.tags ?? []) // element-wise; join merged [ab] and [a,b] (Fable P2)
      if (nt !== m.title || nc !== m.color || nu !== m.updatedAt || tagsChanged) {
        m.title = nt
        m.color = nc
        m.updatedAt = nu
        m.tags = ntags
        changed = true
        // push fresh tags to an OPEN sticky so its next 标签… edit doesn't clobber this remote change
        // with the stale set it captured at open (Fable P2)
        if (tagsChanged) void emit('sticky:tags', { id, tags: ntags })
      }
    }
  }
  if (changed) {
    persist()
    renderList()
  }
}

/** Remove a note locally WITHOUT tombstoning the index (applying a remote tombstone). */
async function removeNoteLocal(id: string): Promise<void> {
  const w = await WebviewWindow.getByLabel(`sticky-${id}`)
  if (w) await w.destroy().catch((e: unknown) => console.error('[removeNoteLocal] destroy race:', e)) // B17
  const prev = manifest
  manifest = manifest.filter((m) => m.id !== id) // reflect removal immediately (B13)
  window.clearTimeout(saveTimer)
  if (!(await writeManifest())) {
    // P1-1: keep the content file if this write fails (reconcile retries); roll back in-memory
    console.error('[removeNoteLocal] manifest save failed — restoring the note')
    manifest = prev
    void writeManifest()
    return
  }
  await deleteNoteFile(id)
  void gcBlobs() // P2-1: reclaim the deleted note's orphan image blobs
}

/** Start (or restart) the synced index doc from the current config. */
async function startIndexSync(cfg: SyncConfig | null): Promise<void> {
  // singleflight: a rapid second applySyncConfig (double-click generate/paste) must not interleave
  // its teardown/seed with ours and seed into the wrong workspace's index or leak a listener (B30).
  const gen = ++syncGeneration
  if (indexDoc && indexUpdateListener) indexDoc.off('update', indexUpdateListener) // P1-6: no leaked listener
  indexUpdateListener = null
  await indexHandle?.close()
  indexHandle = null
  indexDoc = null
  if (!startSync(cfg)) return
  const name = syncIndexDocId()
  const persisted = await loadSyncIndex(name)
  if (gen !== syncGeneration) return // a newer startIndexSync superseded us
  const handle = await openSyncedDoc(name) // NO initialState — apply persisted below so it PUBLISHES
  if (gen !== syncGeneration) {
    await handle?.close() // superseded while opening — don't leak this handle/listener
    return
  }
  if (!handle) return
  indexHandle = handle
  const dx = indexHandle.ydoc
  indexDoc = dx
  // P0-2: apply the persisted index AFTER open so it's published to the relay — this flushes any
  // offline tombstones/edits that never reached the relay. (Constructor initialState applies
  // silently, before the publish hook exists, and would never sync.)
  if (persisted) {
    try {
      Y.applyUpdateV2(dx, persisted)
    } catch (e: unknown) {
      console.error('[sync-index load]', e)
    }
  }
  // seed shared metadata for local notes (publishes; CRDT merges with the relay's replayed log)
  for (const m of manifest) upsertNoteMeta(dx, m.id, sharedMetaPatch(m))
  // P1-5: attach the update listener AFTER seeding, so the seed writes don't race a partial reconcile
  indexUpdateListener = (): void => {
    persistSyncIndex()
    void reconcileFromIndex()
  }
  dx.on('update', indexUpdateListener)
  await reconcileFromIndex()
}

// Apple Stickies「窗口」global ops (the native menu routes these here via the backend).
function handleManagerWin(op: string): void {
  if (op === 'collapseall') void emit('sticky:setfold', { collapsed: true })
  else if (op === 'expandall') void emit('sticky:setfold', { collapsed: false })
  else if (op === 'fronts') void bringAllToFront()
}
async function bringAllToFront(): Promise<void> {
  for (const m of manifest.filter((x) => x.open)) {
    const w = await WebviewWindow.getByLabel(`sticky-${m.id}`)
    if (w) {
      await w.show()
      await w.setFocus()
    }
  }
}
/** Tray「隐藏所有便签」— hide every open note window (kept alive; restored by 显示所有便签). */
async function hideAll(): Promise<void> {
  for (const m of manifest.filter((x) => x.open)) {
    const w = await WebviewWindow.getByLabel(`sticky-${m.id}`)
    if (w) await w.hide().catch((e: unknown) => console.error('[hideAll]', e))
  }
}
/** Tray「显示所有便签」— show every open note again, re-creating any whose window was lost. */
async function showAll(): Promise<void> {
  for (const m of manifest.filter((x) => x.open)) {
    const w = await WebviewWindow.getByLabel(`sticky-${m.id}`)
    if (w) await w.show().catch((e: unknown) => console.error('[showAll]', e))
    else await openSticky(m)
  }
}
// ---------- events ----------
app.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest('button')
  if (!btn) return
  if (btn.id === 'new') {
    void createSticky()
    return
  }
  const tag = btn.getAttribute('data-tag')
  if (tag !== null) {
    tagFilter = tagFilter === tag ? '' : tag // click to filter by this tag, click again to clear
    renderList()
    return
  }
  const openId = btn.getAttribute('data-open')
  if (openId) {
    const m = find(openId)
    if (m) {
      if (!m.open) {
        m.open = true
        persist()
        renderList()
      }
      void openSticky(m)
    }
    return
  }
  const delId = btn.getAttribute('data-del')
  if (delId) void deleteSticky(delId)
})

$('#search').addEventListener('input', (e) => {
  query = (e.target as HTMLInputElement).value
  renderList()
})
// tag colors are computed per light/dark in JS (the manager follows the system theme), so re-render
// the list when the system flips appearance to recolor every pill.
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => renderList())

// Windows/Linux: no native menu bar → mirror the manager's ⌘N accelerator in JS
if (!IS_MAC) {
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'n') {
      e.preventDefault()
      void createSticky()
    }
  })
}

// ---------- sync settings UI + status dot ----------
const SYNC_TITLES: Record<SyncStatus, string> = {
  off: '同步未开启',
  connecting: '连接中…',
  online: '已同步',
  offline: '离线（重连中）',
}
onSyncStatus((s: SyncStatus) => {
  const dot = $('#syncdot')
  dot.dataset.s = s
  dot.title = SYNC_TITLES[s] ?? s
})
const DEFAULT_RELAY = 'wss://sync.doushutangmu.com'
function spHint(t: string): void {
  $('#sp-hint').textContent = t
}
async function applySyncConfig(cfg: SyncConfig): Promise<boolean> {
  if (cfg.enabled && !isValidRelayUrl(cfg.relayUrl)) {
    spHint('❌ relay 地址必须以 ws:// 或 wss:// 开头') // validate BEFORE persisting (review P1-c)
    return false
  }
  try {
    await saveSyncConfig(cfg)
  } catch (e: unknown) {
    console.error('[sync config save]', e)
    spHint('保存失败')
    return false
  }
  await startIndexSync(cfg.enabled ? cfg : null)
  return true
}
$('#settings').addEventListener('click', () => {
  const panel = $('#syncpanel')
  if (!panel.hidden) {
    panel.hidden = true
    return
  }
  void loadSyncConfig().then((cfg) => {
    ;($('#sp-url') as HTMLInputElement).value = cfg?.relayUrl || DEFAULT_RELAY
    ;($('#sp-token') as HTMLInputElement).value = cfg?.token ?? ''
    ;($('#sp-code') as HTMLInputElement).value = ''
    spHint(cfg?.enabled ? '同步已开启。点「生成匹配码」可复制给另一台。' : '填 relay 地址 + 令牌，点「生成匹配码」复制，另一台粘贴即可同步。')
    panel.hidden = false
  })
})
$('#sp-close').addEventListener('click', () => {
  $('#syncpanel').hidden = true
})
// device A: reuse the existing workspace key (or mint a strong random one), enable sync, copy the code
$('#sp-gen').addEventListener('click', () => {
  void (async () => {
    const relayUrl = ($('#sp-url') as HTMLInputElement).value.trim() || DEFAULT_RELAY
    const token = ($('#sp-token') as HTMLInputElement).value.trim() // the relay's shared token — rides inside the pairing code, not baked into the app
    const cur = await loadSyncConfig()
    // reuse the existing key ONLY if it's a random key — never re-propagate an old weak passphrase (P2-b)
    const workspaceKey = cur?.workspaceKey && isRandomWorkspaceKey(cur.workspaceKey) ? cur.workspaceKey : randomWorkspaceKey()
    if (!(await applySyncConfig({ enabled: true, relayUrl, token, workspaceKey }))) return
    const code = encodePairingCode({ r: relayUrl, t: token, k: workspaceKey })
    try {
      await navigator.clipboard.writeText(code)
      spHint('✅ 匹配码已复制 — 到另一台「粘贴并同步」')
    } catch {
      spHint(`匹配码（手动复制）：${code}`)
    }
  })()
})
// device B: paste the code → adopt the same relay + workspace key → sync
$('#sp-paste').addEventListener('click', () => {
  void (async () => {
    const p = decodePairingCode(($('#sp-code') as HTMLInputElement).value)
    if (!p) {
      spHint('❌ 匹配码无效，请确认完整粘贴（sn1:… 开头）')
      return
    }
    // joining someone else's workspace: if our ONLY note is the throwaway first-run welcome, drop it
    // BEFORE syncing so it doesn't propagate a duplicate into the shared workspace (audit B31)
    if (manifest.length === 1 && manifest[0]!.id === WELCOME_ID) await removeNoteLocal(WELCOME_ID)
    if (!(await applySyncConfig({ enabled: true, relayUrl: p.r, token: p.t, workspaceKey: p.k }))) return
    ;($('#sp-url') as HTMLInputElement).value = p.r
    ;($('#sp-token') as HTMLInputElement).value = p.t // surface the token the code carried
    spHint('✅ 已加入对方的工作区，正在同步')
  })()
})
$('#sp-off').addEventListener('click', () => {
  void (async () => {
    const cur = await loadSyncConfig()
    if (await applySyncConfig({ enabled: false, relayUrl: cur?.relayUrl ?? '', token: cur?.token ?? '', workspaceKey: cur?.workspaceKey ?? '' })) {
      spHint('同步已关闭。')
    }
  })()
})

// stickies report back over the Tauri event bus; tray + global shortcut create notes
if (PERSISTENT) {
  void listen<MetaPatch>(EV_META, (e) => mergeMeta(e.payload.id, e.payload.patch))
  void listen<{ id: string }>(EV_CLOSED, (e) => mergeMeta(e.payload.id, { open: false }))
  void listen<{ id: string }>(EV_DELETE, (e) => void removeNote(e.payload.id)) // ⌘W in a sticky (already confirmed there)
  void listen<string>('manager:win', (e) => handleManagerWin(e.payload)) // 窗口 menu + tray global ops
  void listen('tray:new', () => void createSticky())
  void listen('tray:hideall', () => void hideAll()) // popover「隐藏所有」button
  void listen('tray:showall', () => void showAll()) // popover「显示所有」button
  // popover「最近便签」→ open that note (reuse openSticky so cascade/dedupe/fold all apply)
  void listen<{ id: string }>('tray:open', (e) => {
    const m = find(e.payload.id)
    if (!m) return
    if (!m.open) {
      m.open = true
      persist()
      renderList()
    }
    void openSticky(m)
  })
  void listen('app:quit', async () => {
    window.clearTimeout(saveTimer)
    try {
      await saveManifest(manifest) // flush manifest before the tray quit exits (P0-2)
    } catch (e: unknown) {
      console.error('[quit manifest]', e)
    }
    await flushAck() // P0-A: ack so the backend handshake can exit
  })
  // Global shortcuts registered in RUST → emit tray:fade / tray:show / tray:new → handled here.
  // macOS: ⌥⌘0 toggles; Windows: Alt+H hides (fade), Alt+S shows (unfade).
  void listen('tray:fade', () => {
    if (allHidden) void emit('sticky:fade', { alpha: -1 }) // macOS toggle: already hidden → restore
    else void emit('sticky:fade', { alpha: 0.08 })
    allHidden = !allHidden
  })
  void listen('tray:show', () => {
    if (!allHidden) return
    void emit('sticky:fade', { alpha: -1 }) // Windows Alt+S: restore
    allHidden = false
  })
}

// ---------- boot ----------
manifest = await loadManifest()
renderList()
await Promise.all(manifest.filter((m) => m.open).map((m) => openSticky(m))) // concurrent (P1-7)
void gcBlobs() // reclaim orphan blobs left by earlier deletes
const bootCfg = await loadSyncConfig()
await startIndexSync(bootCfg) // method A: reconcile pulls in remote notes BEFORE any welcome (P1-7)
// seed a welcome note ONLY on a fresh, NON-synced install — a synced workspace's notes arrive via sync,
// so auto-creating one here would propagate a spurious welcome to every device (cross-model review P1-7).
if (manifest.length === 0 && PERSISTENT && !bootCfg?.enabled) {
  await createSticky((doc) => {
    appendParagraph(doc, '欢迎！这是一张桌面便签 🗒️')
    appendParagraph(doc, '拖顶栏移到桌面任意处 · 左上色块换色 · ✕ 收起 · 重开回原位')
    appendTaskItem(doc, '在「便签」窗口里新建更多', false)
  }, WELCOME_ID)
}
