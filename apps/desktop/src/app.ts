import * as Y from 'yjs'
import { newNoteId, createNoteDoc, appendParagraph, appendTaskItem, collectBlobRefs } from '@stickynote/core'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'
import { listen, emit } from '@tauri-apps/api/event'
import { register } from '@tauri-apps/plugin-global-shortcut'
import { ask, message } from '@tauri-apps/plugin-dialog'
import { loadManifest, saveManifest, loadNoteStrict, saveNote, deleteNoteFile, listBlobs, deleteBlob, flushAck } from './store.js'
import { PERSISTENT } from './store.js'
import { COLORS, COLLAPSED_H, DEFAULT_FONT, EV_META, EV_CLOSED, EV_DELETE, type NoteMeta, type MetaPatch } from './types.js'
import './style.css'

/**
 * Manager window — the small launcher that lists every sticky and opens each as its
 * own floating, borderless, always-on-top desktop window (macOS Stickies style).
 * It owns the manifest (list metadata); note CONTENT lives in each sticky window.
 * Stickies report title/color/geometry/close back over Tauri events.
 */

const DEFAULT_W = 260
const DEFAULT_H = 260
let manifest: NoteMeta[] = []
let query = ''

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
    <div class="mgr-head"><span class="logo">🗒️</span> 便签</div>
    <input id="search" class="search" placeholder="搜索…" />
    <div class="mgr-list" id="list"></div>
    <button id="new" class="newbtn">＋ 新建桌面便签</button>
    <div class="mgr-foot" id="foot"></div>
  </div>
`
const $ = <T extends HTMLElement>(s: string): T => app.querySelector<T>(s)!
$('#foot').textContent = PERSISTENT ? '💾 本地持久化 · 拖便签到桌面任意处' : '🌐 浏览器预览（无窗口/持久化）'

let saveTimer = 0
function persist(): void {
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    void saveManifest(manifest).catch((e: unknown) => console.error('[manifest]', e))
  }, 300)
}
function find(id: string): NoteMeta | undefined {
  return manifest.find((m) => m.id === id)
}
const MUTABLE: ReadonlySet<string> = new Set(['title', 'color', 'x', 'y', 'w', 'h', 'open', 'collapsed', 'onTop', 'translucent', 'fontPx', 'updatedAt'])
const VISIBLE: ReadonlySet<string> = new Set(['title', 'color', 'open'])
function mergeMeta(id: string, patch: Partial<NoteMeta>): void {
  const m = find(id)
  if (!m) return
  let visibleChanged = false
  for (const k of Object.keys(patch)) {
    if (!MUTABLE.has(k)) continue // never let an event overwrite id/createdAt (P1-3)
    ;(m as unknown as Record<string, unknown>)[k] = (patch as unknown as Record<string, unknown>)[k]
    if (VISIBLE.has(k)) visibleChanged = true
  }
  persist()
  if (visibleChanged) renderList() // skip a full DOM rebuild for pure geometry updates (P2-2)
}

function renderList(): void {
  const items = manifest
    .filter((m) => !query || m.title.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  $('#list').innerHTML =
    items
      .map((m) => {
        const c = COLORS.find((x) => x.key === m.color)?.hex ?? '#fff7d6'
        const dot = m.open ? '<span class="open-dot" title="已在桌面"></span>' : ''
        const title = (m.title || '新便签').replace(/</g, '&lt;')
        return `<div class="row" data-id="${m.id}">
          <button class="row-open" data-open="${m.id}"><span class="cdot" style="background:${c}"></span>${dot}<span class="row-t">${title}</span></button>
          <button class="row-x" data-del="${m.id}" title="删除">×</button>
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
  const tl = m.translucent ? '1' : '0'
  const url = `sticky.html?note=${m.id}&color=${m.color}&fp=${m.fontPx || DEFAULT_FONT}&top=${top}&tl=${tl}${foldParams}`
  const opts = {
    url,
    width: m.w || DEFAULT_W,
    height: folded ? COLLAPSED_H : m.h || DEFAULT_H,
    minWidth: 180,
    minHeight: 20, // aggressive: notes can be dragged down to a 20px sliver
    decorations: false,
    alwaysOnTop: m.onTop ?? true, // 浮动在最前面 (per-note, toggled via ⌥⌘F)
    resizable: true,
    title: m.title || '便签',
    focus: true,
    ...(m.x !== null && m.y !== null ? { x: m.x, y: m.y } : {}),
  }
  const w = new WebviewWindow(label, opts)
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

async function createSticky(seed?: (doc: Y.Doc) => void): Promise<void> {
  const id = newNoteId()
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
  persist()
  renderList()
  await openSticky(m)
}

/** Delete a note for good (manifest + file + orphan blobs). No confirm — callers decide. */
async function removeNote(id: string): Promise<void> {
  const w = await WebviewWindow.getByLabel(`sticky-${id}`)
  if (w) await w.destroy()
  manifest = manifest.filter((m) => m.id !== id)
  // A delete must be durable IMMEDIATELY, not on the 300ms persist() debounce. Save the
  // manifest (note already removed) BEFORE unlinking the file, so a crash can at worst leave
  // an invisible orphan file — never a ghost note that reappears empty on next launch.
  window.clearTimeout(saveTimer)
  try {
    await saveManifest(manifest)
  } catch (e: unknown) {
    console.error('[removeNote] manifest save failed:', e)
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
  for (const m of manifest) {
    let bytes: Uint8Array | null
    try {
      bytes = await loadNoteStrict(m.id) // throws on a real IO error (P1-G)
    } catch (e: unknown) {
      console.error('[gc] aborted — note load failed:', e) // can't fully enumerate refs → delete nothing
      return
    }
    if (!bytes) continue // missing file = a brand-new empty note, no blobs
    const doc = createNoteDoc()
    try {
      Y.applyUpdate(doc, bytes)
    } catch {
      console.error('[gc] aborted — corrupt note:', m.id) // conservative: keep its blobs
      return
    }
    for (const ref of collectBlobRefs(doc)) referenced.add(ref.blobId)
  }
  for (const id of await listBlobs()) {
    if (!referenced.has(id)) await deleteBlob(id)
  }
}

// Apple Stickies「窗口」global ops (the native menu routes these here via the backend).
function handleManagerWin(op: string): void {
  if (op === 'collapseall') void emit('sticky:setfold', { collapsed: true })
  else if (op === 'expandall') void emit('sticky:setfold', { collapsed: false })
  else if (op === 'fronts') void bringAllToFront()
  else if (op === 'hideall') void hideAll()
  else if (op === 'showall') void showAll()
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
// ⌘H: clear the desktop — hide every sticky window (kept alive, restored by ⌘S, reshown on relaunch)
async function hideAll(): Promise<void> {
  for (const m of manifest.filter((x) => x.open)) {
    const w = await WebviewWindow.getByLabel(`sticky-${m.id}`)
    if (w) await w.hide()
  }
}
// ⌘S: show every open note again (re-create any whose window was lost)
async function showAll(): Promise<void> {
  for (const m of manifest.filter((x) => x.open)) {
    const w = await WebviewWindow.getByLabel(`sticky-${m.id}`)
    if (w) await w.show()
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

// stickies report back over the Tauri event bus; tray + global shortcut create notes
if (PERSISTENT) {
  void listen<MetaPatch>(EV_META, (e) => mergeMeta(e.payload.id, e.payload.patch))
  void listen<{ id: string }>(EV_CLOSED, (e) => mergeMeta(e.payload.id, { open: false }))
  void listen<{ id: string }>(EV_DELETE, (e) => void removeNote(e.payload.id)) // ⌘W in a sticky (already confirmed there)
  void listen<string>('manager:win', (e) => handleManagerWin(e.payload)) // 窗口 menu global ops
  void listen('tray:new', () => void createSticky())
  void listen('app:quit', async () => {
    window.clearTimeout(saveTimer)
    try {
      await saveManifest(manifest) // flush manifest before the tray quit exits (P0-2)
    } catch (e: unknown) {
      console.error('[quit manifest]', e)
    }
    await flushAck() // P0-A: ack so the backend handshake can exit
  })
  register('CommandOrControl+Shift+N', (e) => {
    if (e.state === 'Pressed') void createSticky()
  }).catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[shortcut] register failed:', err)
  })
}

// ---------- boot ----------
manifest = await loadManifest()
if (manifest.length === 0 && PERSISTENT) {
  await createSticky((doc) => {
    appendParagraph(doc, '欢迎！这是一张桌面便签 🗒️')
    appendParagraph(doc, '拖顶栏移到桌面任意处 · 左上色块换色 · ✕ 收起 · 重开回原位')
    appendTaskItem(doc, '在「便签」窗口里新建更多', false)
  })
} else {
  renderList()
  await Promise.all(manifest.filter((m) => m.open).map((m) => openSticky(m))) // concurrent (P1-7)
}
void gcBlobs() // reclaim orphan blobs left by earlier deletes
