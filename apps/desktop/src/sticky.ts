import { Editor, Extension } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import Placeholder from '@tiptap/extension-placeholder'
import Collaboration from '@tiptap/extension-collaboration'
import ListKeymap from '@tiptap/extension-list-keymap'
import Underline from '@tiptap/extension-underline'
import Highlight from '@tiptap/extension-highlight'
import Link from '@tiptap/extension-link'
import TextStyle from '@tiptap/extension-text-style'
import Color from '@tiptap/extension-color'
import * as Y from 'yjs'
import { createNoteDoc, deriveTitle, deriveListInfo, collectBlobRefs, encryptBlob, verifyBlobId, RELAY_ORIGIN, type DocHandle } from '@stickynote/core'
import { getCurrentWindow } from '@tauri-apps/api/window'

// mirrors @tauri-apps/api's (non-exported) ResizeDirection union
type RzDir = 'East' | 'North' | 'NorthEast' | 'NorthWest' | 'South' | 'SouthEast' | 'SouthWest' | 'West'
// native-menu command routed from Rust: act only if target === this window's label
interface MenuCmd {
  target: string
  arg: string
}
import { LogicalSize } from '@tauri-apps/api/dpi'
import { emit, listen } from '@tauri-apps/api/event'
import { Menu } from '@tauri-apps/api/menu'
import { ask, message } from '@tauri-apps/plugin-dialog'
import { SnImage } from './snImage.js'
import { loadNote, saveNote, putBlob, getBlob, flushAck, setWindowAlpha, loadSyncConfig, installErrorHooks } from './store.js'
import { startSync, isSyncOn, openSyncedDoc, teardownSync, syncPutBlob, syncGetBlob } from './sync.js'
import { COLORS, COLLAPSED_H, FONT_SIZES, DEFAULT_FONT, EV_META, EV_CLOSED, EV_DELETE, type NoteMeta } from './types.js'
import './style.css'

/**
 * One floating desktop sticky note (one Tauri window per note, macOS-Stickies style).
 * LIGHTWEIGHT by default: the note is mostly its content. The drag bar, formatting
 * toolbar and color picker stay out of the way and only appear on hover, so on the
 * desktop the sticky looks clean. It owns this note's Yjs doc, persists it locally,
 * and reports title/color/geometry/close to the manager via Tauri events.
 */

const win = getCurrentWindow()
installErrorHooks('sticky') // funnel uncaught errors to the OS log (Fable TOP5 #5)
const IS_MAC = navigator.userAgent.includes('Mac')
const params = new URLSearchParams(location.search)
const noteId = params.get('note') ?? ''
let color = params.get('color') ?? 'butter'
// folded state is persisted by the manager: this window may open already collapsed.
const startCollapsed = params.get('collapsed') === '1'
const startExpandedH = Number(params.get('eh')) || 0
const startTitle = params.get('t') ?? '' // manager's manifest title — shown on the strip instantly
const startFontPx = Number(params.get('fp')) || DEFAULT_FONT
const startOnTop = params.get('top') !== '0' // default float-on-top
const startAlpha = ((): number => {
  const a = Number(params.get('al'))
  if (a > 0 && a <= 1) return a
  return params.get('tl') === '1' ? 0.78 : 1 // back-compat with the old boolean `tl` param
})()
const DEFAULT_TRANSLUCENT = 0.78 // ⌥⌘T toggles opaque ↔ this level
const startTags = (params.get('tags') ?? '')
  .split(',')
  .map((t) => t.trim())
  .filter(Boolean)

// readable text (foreground) colors for the 文字颜色 menu — darker than the pastel note bgs
const TEXT_COLORS: Record<string, string> = {
  red: '#e5484d',
  orange: '#f76808',
  yellow: '#e2a200',
  green: '#30a46c',
  blue: '#0091ff',
  purple: '#8e4ec6',
  gray: '#889096',
}

// Enter carries the active marks (ProseMirror default); Shift+Enter inserts a break and RESETS
// to default formatting (clears bold/italic/highlight/color stored marks), per user request.
const ShiftEnterReset = Extension.create({
  name: 'shiftEnterReset',
  priority: 1000, // beat StarterKit's HardBreak so our Shift-Enter binding wins
  addKeyboardShortcuts() {
    return {
      'Shift-Enter': () => this.editor.chain().setHardBreak().unsetAllMarks().run(),
    }
  },
})

const blobCache = new Map<string, Uint8Array>()
let doc = createNoteDoc() // reassigned to the synced handle's ydoc in boot() when sync is on
let syncHandle: DocHandle | null = null
let editor: Editor | null = null
let lastTitle = ''
let lastPreview = ''
let lastKind = ''
let collapsed = false
let expandedH = 0
let suppressGeom = false
let onTop = startOnTop
let alpha = startAlpha
let tags = startTags
let booted = false // true once the on-disk note bytes are applied; gates saves during the boot window (B8)

const root = document.querySelector<HTMLDivElement>('#sticky')!
root.innerHTML = `
  <div class="bar" id="bar" data-tauri-drag-region>
    <button class="colorbtn" id="colorbtn" title="颜色"></button>
    <div class="grow" data-tauri-drag-region></div>
    <button class="x" id="close" title="收起便签">✕</button>
  </div>
  <div class="fold-view" id="foldview" data-tauri-drag-region></div>
  <div class="pop" id="pop" hidden></div>
  <div class="linkbar" id="linkbar" hidden><input id="linkurl" type="text" placeholder="链接 URL — 回车确认，Esc 取消" /></div>
  <div class="linkbar" id="tagbar" hidden><input id="taginput" type="text" placeholder="标签，逗号分隔 — 回车确认，Esc 取消" /></div>
  <div class="tools" id="tools">
    <button class="tb" data-cmd="bold" title="加粗 ⌘B"><b>B</b></button>
    <button class="tb" data-cmd="italic" title="斜体 ⌘I"><i>I</i></button>
    <button class="tb" data-cmd="underline" title="下划线 ⌘U"><u>U</u></button>
    <button class="tb" data-cmd="h2" title="标题 ⌘⌥2">H</button>
    <button class="tb" data-cmd="bullet" title="项目符号 ⌘⇧8">•—</button>
    <button class="tb" data-cmd="ordered" title="编号列表 ⌘⇧7">1.</button>
    <button class="tb" data-cmd="task" title="勾选清单">☑</button>
    <button class="tb" data-cmd="image" title="插入图片（加密）">📷</button>
  </div>
  <div class="edit" id="edit"></div>
  <div class="rz rz-w" data-dir="West"></div>
  <div class="rz rz-e" data-dir="East"></div>
  <div class="rz rz-s" data-dir="South"></div>
  <div class="rz rz-nw" data-dir="NorthWest"></div>
  <div class="rz rz-ne" data-dir="NorthEast"></div>
  <div class="rz rz-sw" data-dir="SouthWest"></div>
  <div class="rz rz-se" data-dir="SouthEast"></div>
  <input type="file" id="filepick" accept="image/*" hidden />
`
// Windows/Linux: tooltips show Ctrl+… instead of the mac ⌘/⇧/⌥ glyphs
if (!IS_MAC) {
  root.querySelectorAll<HTMLElement>('[title]').forEach((el) => {
    el.title = el.title.replace('⌘⇧', 'Ctrl+Shift+').replace('⌘⌥', 'Ctrl+Alt+').replace('⌘', 'Ctrl+')
  })
}

function hexOf(key: string): string {
  return COLORS.find((c) => c.key === key)?.hex ?? '#fff7d6'
}
function applyColor(c: string): void {
  color = c
  document.body.dataset.snColor = c
  ;($('#colorbtn') as HTMLButtonElement).style.background = hexOf(c)
}
let fontPx = startFontPx
function applyFont(px: number): void {
  fontPx = px
  document.documentElement.style.setProperty('--note-font', `${px}px`) // headings scale via em
}
/** ⌘+/⌘- step the note's base font size through FONT_SIZES, persist via the manager. */
function stepFont(delta: number): void {
  let i = FONT_SIZES.indexOf(fontPx as (typeof FONT_SIZES)[number])
  if (i === -1) {
    // current size isn't on the ladder (legacy) — snap to the nearest rung first
    i = FONT_SIZES.reduce((best, s, idx) => (Math.abs(s - fontPx) < Math.abs(FONT_SIZES[best]! - fontPx) ? idx : best), 0)
  }
  const ni = Math.max(0, Math.min(FONT_SIZES.length - 1, i + delta))
  applyFont(FONT_SIZES[ni]!)
  void emit(EV_META, { id: noteId, patch: { fontPx } })
}
function $(s: string): HTMLElement {
  return root.querySelector<HTMLElement>(s)!
}
$('#pop').innerHTML = COLORS.map(
  (c) => `<button class="dot" data-color="${c.key}" style="background:${c.hex}" title="${c.name}"></button>`,
).join('')
applyColor(color)
applyFont(startFontPx) // restore this note's saved font size
if (startAlpha < 1) void setWindowAlpha(startAlpha) // restore this note's saved opacity

/** Set the folded-strip title; center it if it fits, else left-align + end-ellipsis (readable start). */
function setFoldTitle(text: string): void {
  const el = $('#foldview')
  el.textContent = text
  el.classList.toggle('is-overflow', el.scrollWidth > el.clientWidth + 1)
}

// Boot folded SYNCHRONOUSLY using the manager-provided title — the strip shows the right text
// immediately, with no flash of the expanded body and no dependency on editor-init timing.
if (startCollapsed) {
  document.body.classList.add('collapsed')
  collapsed = true
  expandedH = startExpandedH || 260
  setFoldTitle(startTitle || '便签')
}

async function boot(): Promise<void> {
  // (B8) Register close + tray-quit EARLY — before the slow loads below — so clicking ✕ or quitting
  // during the boot window still flushes and reports the window closed, instead of destroying it
  // with no EV_CLOSED (which left the manifest open:true → the note RESURRECTED on restart). The
  // `booted` guard makes the note-save a NO-OP until the on-disk bytes are applied, so an early
  // close can never overwrite the real note with the still-empty doc.
  void win.onCloseRequested(async (e) => {
    e.preventDefault()
    if (booted) {
      try {
        await saveNote(noteId, Y.encodeStateAsUpdate(doc)) // finish the write before destroy (P0-1/P1-C)
      } catch (err: unknown) {
        console.error('[close save]', err)
        await message('保存失败，便签未关闭（请检查磁盘）。', { title: '保存失败', kind: 'error' })
        return // P1-C: don't destroy on save failure → no data loss
      }
    }
    await flushGeometry() // P1-B/B9: push the real (possibly folded) position before closing
    await emit(EV_CLOSED, { id: noteId }) // P0-B: await so destroy() can't drop the close event
    await syncHandle?.close()
    teardownSync() // close this window's relay connection
    await win.destroy()
  })
  // tray「退出」flush hook (P0-2/P0-A): persist this note + geometry, then ack the quit handshake
  void listen('app:quit', async () => {
    if (booted) {
      try {
        await saveNote(noteId, Y.encodeStateAsUpdate(doc))
      } catch (err: unknown) {
        console.error('[quit save]', err)
        await message('退出前保存失败（请检查磁盘）。', { title: '保存失败', kind: 'error' }) // B11: don't swallow silently
      }
    }
    await flushGeometry() // B9: the folded position was never flushed on tray-quit
    await syncHandle?.close() // P1-9: detach the doc's update sub before nulling the transport
    teardownSync()
    await flushAck()
  })

  const saved = await loadNote(noteId)
  // sync (additive): if configured, bind the editor to a SYNCED doc; else local-only (unchanged).
  startSync(await loadSyncConfig())
  if (isSyncOn()) {
    syncHandle = await openSyncedDoc(noteId)
    if (syncHandle) doc = syncHandle.ydoc // editor binds to the synced doc below
  }
  if (saved) {
    try {
      Y.applyUpdate(doc, saved) // seed from local cache; when synced this also pushes it to the relay
    } catch {
      /* corrupt note — open empty rather than refuse */
    }
  }
  // preload local blobs in PARALLEL (was serial per-blob IPC — a multi-image note took seconds,
  // widening the boot window the early close/quit guard now covers — audit B8)
  await Promise.all(
    collectBlobRefs(doc).map(async (ref) => {
      const ct = await getBlob(ref.blobId)
      if (ct && verifyBlobId(ref.blobId, ct)) {
        blobCache.set(ref.blobId, ct)
        void syncPutBlob(ref.blobId, ct).catch(() => {}) // backfill local images to the relay (P1-a; no-op when off)
      }
    }),
  )
  editor = new Editor({
    element: $('#edit'),
    extensions: [
      StarterKit.configure({ history: false }),
      TaskList,
      TaskItem.configure({ nested: true }),
      ListKeymap, // fixes list Backspace/Delete/Enter edge cases (exit list, can't-delete-bullet)
      Underline, // ⌘U
      Highlight, // 高亮 ⌘⇧H
      Link.configure({ openOnClick: false, autolink: true, linkOnPaste: true, HTMLAttributes: { rel: 'noopener noreferrer' } }),
      TextStyle, // carrier for Color (文字颜色)
      Color,
      ShiftEnterReset,
      Placeholder.configure({ placeholder: '写点什么…' }),
      Collaboration.configure({ document: doc, field: 'body' }),
      SnImage.configure({ getCiphertext: (id) => blobCache.get(id), resolveCiphertext }),
    ],
    autofocus: 'end',
    editorProps: {
      // copy paragraphs joined by a SINGLE newline, not the ProseMirror default \n\n — otherwise
      // every Enter-separated line gets a blank line between it when pasted elsewhere. The leafText
      // fn keeps Shift+Enter (hardBreak) as a newline instead of dropping it (audit B12).
      clipboardTextSerializer: (slice) =>
        slice.content.textBetween(0, slice.content.size, '\n', (leaf) => (leaf.type.name === 'hardBreak' ? '\n' : '')),
    },
  })
  lastTitle = deriveTitle(doc)
  // collapsed state was initialized synchronously above; refresh the strip from the loaded doc,
  // falling back to the manager-provided title if deriveTitle is momentarily empty during init.
  if (collapsed) setFoldTitle(lastTitle || startTitle || '便签')

  const save = debounce(() => {
    void saveNote(noteId, Y.encodeStateAsUpdate(doc)).catch((e: unknown) => console.error('[save]', e))
  }, 400)
  // bump updatedAt on any LOCAL edit — not just first-line/title changes — so the manager's "recently
  // edited" order and the synced index timestamp don't freeze on body-only edits (audit B15).
  const bumpUpdatedAt = debounce(() => {
    void emit(EV_META, { id: noteId, patch: { updatedAt: Date.now() } })
  }, 400)
  doc.on('update', (_update: Uint8Array, origin: unknown) => {
    save() // persist every change, local or merged-from-relay
    // ...but only a LOCAL edit is "recently edited". A relayed remote merge (RELAY_ORIGIN) bumping
    // updatedAt would drift the semantics to "last RECEIVED" and re-echo an index frame per device
    // that merely received the edit (cross-model review, Fable B3).
    if (origin !== RELAY_ORIGIN) bumpUpdatedAt()
  })
  // derive the title off the keystroke path (full-body serialize is too heavy per-key → typing lag)
  const updateTitle = debounce(() => {
    // one parse → title (list line 1) + preview (line 2, dimmed) + kind (row icon). Emit ONLY the
    // fields that changed, and never updatedAt here: this fires on a relayed remote merge too (via the
    // editor transaction), and bumping updatedAt on receive would drift the semantics to "last
    // received" + echo an index frame. A LOCAL edit is also a doc update, so the origin-gated
    // bumpUpdatedAt below already stamps it (cross-model review, Fable B3).
    const { title, preview, kind } = deriveListInfo(doc)
    const patch: Partial<NoteMeta> = {}
    if (title !== lastTitle) {
      lastTitle = title
      if (collapsed) setFoldTitle(title || '便签')
      patch.title = title || '新便签'
    }
    if (preview !== lastPreview) {
      lastPreview = preview
      patch.preview = preview
    }
    if (kind !== lastKind) {
      lastKind = kind
      patch.kind = kind
    }
    if (Object.keys(patch).length > 0) void emit(EV_META, { id: noteId, patch })
  }, 300)
  editor.on('transaction', updateTitle)

  // native macOS menu bar (格式 / 颜色 / 删除) routes here. The backend emits GLOBALLY with the
  // focused window's label as `target`; we act ONLY if it's us. (The frontend `listen` receives
  // events for ANY target, so without this guard every window would react — that once deleted
  // all notes at once and made non-focused windows' confirm() silently fail.)
  const myLabel = win.label
  void listen<MenuCmd>('menu:format', (e) => {
    if (e.payload.target !== myLabel) return
    runFormat(e.payload.arg)
  })
  void listen<MenuCmd>('menu:color', (e) => {
    if (e.payload.target !== myLabel) return
    applyColor(e.payload.arg)
    void emit(EV_META, { id: noteId, patch: { color: e.payload.arg, updatedAt: Date.now() } })
  })
  // ⌘W: empty note -> delete instantly; note with content -> confirm first (focused window only)
  void listen<MenuCmd>('menu:delete', (e) => {
    if (e.payload.target !== myLabel) return
    void requestDelete()
  })
  // 浮动在最前面 ⌥⌘F / 半透明 ⌥⌘T (focused note only)
  void listen<MenuCmd>('menu:win', (e) => {
    if (e.payload.target !== myLabel) return
    const arg = e.payload.arg
    if (arg === 'ontop') void toggleOnTop()
    else if (arg === 'translucent') void toggleTranslucent()
    else if (arg.startsWith('alpha:')) void setAlpha(Number(arg.slice('alpha:'.length)))
  })
  // manager pushes fresh tags when they change remotely, so a later 标签… edit here starts from the
  // current set instead of the stale one captured at open (Fable P2)
  void listen<{ id: string; tags: string[] }>('sticky:tags', (ev) => {
    if (ev.payload.id === noteId) tags = ev.payload.tags
  })
  // 全部折叠 / 全部展开 — broadcast from the manager to every sticky
  void listen<{ collapsed: boolean }>('sticky:setfold', (ev) => void setFoldState(ev.payload.collapsed))
  // ⌥⌘0 fade / ⌥⌘G peek — alpha=-1 means "restore this note's own alpha"; >0 means "set all to this"
  void listen<{ alpha: number }>('sticky:fade', (ev) => {
    void setWindowAlpha(ev.payload.alpha < 0 ? alpha : ev.payload.alpha)
  })

  const reportGeom = debounce(async () => {
    if (suppressGeom) return
    // read the scale factor FRESH each report — on mixed-DPI Windows setups (150% laptop +
    // 100% external) a boot-time snapshot would misconvert after the note moves monitors
    const sf = await win.scaleFactor()
    const pos = await win.outerPosition()
    const patch: Record<string, number> = { x: Math.round(pos.x / sf), y: Math.round(pos.y / sf) }
    // while folded, persist x/y so a folded drag survives (B9) but NOT h — the strip is 20px and
    // the manifest must keep the expanded height (w is unchanged by folding, safe to report).
    if (!collapsed) {
      const size = await win.outerSize()
      patch.w = Math.round(size.width / sf)
      patch.h = Math.round(size.height / sf)
    }
    void emit(EV_META, { id: noteId, patch })
  }, 350)
  void win.onMoved(reportGeom)
  void win.onResized(() => {
    if (collapsed) setFoldTitle(lastTitle || '便签') // re-evaluate centered-vs-left as width changes
    reportGeom()
  })

  booted = true // on-disk bytes are applied — the early close/quit handlers may now save (B8)
}
void boot()

// double-click the bar to fold the sticky down to a single strip (macOS Stickies gesture)
$('#bar').addEventListener('dblclick', (e) => {
  if ((e.target as HTMLElement).closest('button')) return
  void toggleCollapse()
})
let toggling = false
let foldTarget: boolean | null = null // a 全部折叠/展开 target that arrived mid-toggle (audit B27)

async function toggleCollapse(): Promise<void> {
  if (toggling) return // re-entrancy guard (P1-A)
  toggling = true
  try {
    const sf = await win.scaleFactor()
    const size = await win.outerSize()
    const w = Math.round(size.width / sf)
    const from = Math.round(size.height / sf)
    suppressGeom = true
    if (!collapsed) {
      // collapsing: swap to the folded title view, then snap to the strip (instant — no webview artifacts)
      collapsed = true
      // clamp the remembered expanded height: if the note was dragged to the 20px min before
      // folding, `from` would be 20 and expanding later would be a visual no-op that also persists
      // h=20 across restarts (audit B29)
      expandedH = Math.max(from, 80)
      document.body.classList.add('collapsed')
      setFoldTitle(lastTitle || '便签')
      await win.setSize(new LogicalSize(w, COLLAPSED_H))
      // persist folded state + the EXPANDED height so it reopens folded and can restore
      await emit(EV_META, { id: noteId, patch: { collapsed: true, w, h: expandedH } })
    } else {
      // expanding: snap to full height, then reveal content
      await win.setSize(new LogicalSize(w, expandedH || 260))
      collapsed = false
      document.body.classList.remove('collapsed')
      const pos = await win.outerPosition()
      await emit(EV_META, {
        id: noteId,
        patch: { x: Math.round(pos.x / sf), y: Math.round(pos.y / sf), w, h: expandedH || 260, collapsed: false },
      })
    }
  } finally {
    window.setTimeout(() => {
      suppressGeom = false
    }, 150)
    toggling = false
    // B27: honor a fold target that a 全部折叠/展开 broadcast set while we were mid-toggle
    if (foldTarget !== null) {
      const t = foldTarget
      foldTarget = null
      if (t !== collapsed) void toggleCollapse()
    }
  }
}

/**
 * ⌘W delete (distinct from the ✕ button, which only 收起/hides). An empty note is throwaway
 * → delete with no friction; a note with content asks for confirmation first. Either way we
 * tell the manager to purge it (manifest + file + blobs), then force-destroy this window.
 */
async function requestDelete(): Promise<void> {
  const empty = editor ? editor.isEmpty : true
  if (!empty) {
    // native dialog — window.confirm is unreliable in Tauri 2 webviews (esp. borderless ones)
    const ok = await ask('删除这条便签？删除后无法恢复。', {
      title: '删除便签',
      kind: 'warning',
      okLabel: '删除',
      cancelLabel: '取消',
    })
    if (!ok) return
  }
  await emit(EV_DELETE, { id: noteId })
  await win.destroy() // force-destroy: bypass onCloseRequested (which saves + 收起 instead)
}

/** Reveal the tag bubble prefilled with this note's tags; Enter applies (comma-separated), Esc cancels. */
function promptTags(): void {
  const inp = $('#taginput') as HTMLInputElement
  inp.value = tags.join(', ')
  $('#tagbar').hidden = false
  inp.focus()
  inp.select()
}

/** ⌘K: reveal the link bubble prefilled with any existing href; Enter applies, Esc cancels. */
function promptLink(): void {
  if (!editor) return
  const inp = $('#linkurl') as HTMLInputElement
  inp.value = (editor.getAttributes('link').href as string) || ''
  $('#linkbar').hidden = false
  inp.focus()
  inp.select()
}

/** Copy the whole note as plain text (strips all formatting). */
async function copyPlain(): Promise<void> {
  if (!editor) return
  try {
    await navigator.clipboard.writeText(editor.getText({ blockSeparator: '\n' }))
  } catch (err: unknown) {
    console.error('[copyPlain]', err)
  }
}

/** Dispatch a formatting command — shared by the native menu, ⌘ shortcuts, and the right-click menu. */
function runFormat(arg: string): void {
  if (!editor) return
  if (arg.startsWith('tcolor:')) {
    const key = arg.slice('tcolor:'.length)
    const chain = editor.chain().focus()
    if (key === 'default' || !TEXT_COLORS[key]) chain.unsetColor().run()
    else chain.setColor(TEXT_COLORS[key]!).run()
    return
  }
  if (arg === 'link') { promptLink(); return }
  if (arg === 'copyplain') { void copyPlain(); return }
  const chain = editor.chain().focus()
  switch (arg) {
    case 'bold': chain.toggleBold().run(); break
    case 'italic': chain.toggleItalic().run(); break
    case 'underline': chain.toggleUnderline().run(); break
    case 'strike': chain.toggleStrike().run(); break
    case 'highlight': chain.toggleHighlight().run(); break
    case 'code': chain.toggleCode().run(); break
    case 'codeblock': chain.toggleCodeBlock().run(); break
    case 'blockquote': chain.toggleBlockquote().run(); break
    case 'hr': chain.setHorizontalRule().run(); break
    case 'h1': chain.toggleHeading({ level: 1 }).run(); break
    case 'h2': chain.toggleHeading({ level: 2 }).run(); break
    case 'h3': chain.toggleHeading({ level: 3 }).run(); break
    case 'bullet': chain.toggleBulletList().run(); break
    case 'ordered': chain.toggleOrderedList().run(); break
    case 'task': chain.toggleTaskList().run(); break
    case 'undo': editor.commands.undo(); break
    case 'redo': editor.commands.redo(); break
    case 'fontup': stepFont(1); break
    case 'fontdown': stepFont(-1); break
  }
}

/** 浮动在最前面 toggle — flip always-on-top for this note and persist it. */
async function toggleOnTop(): Promise<void> {
  onTop = !onTop
  await win.setAlwaysOnTop(onTop)
  void emit(EV_META, { id: noteId, patch: { onTop } })
}

/** 半透明 toggle (⌥⌘T) — opaque ↔ default translucent level. */
async function toggleTranslucent(): Promise<void> {
  alpha = alpha < 1 ? 1 : DEFAULT_TRANSLUCENT
  await setWindowAlpha(alpha)
  void emit(EV_META, { id: noteId, patch: { alpha } })
}
/** 透明度 — set a specific opacity level (clamped 0.2…1) and persist it. */
async function setAlpha(a: number): Promise<void> {
  if (!Number.isFinite(a)) return
  alpha = Math.max(0.2, Math.min(1, a))
  await setWindowAlpha(alpha)
  void emit(EV_META, { id: noteId, patch: { alpha } })
}

/**
 * Push the window's current REAL geometry to the manager. Covers the reportGeom debounce gap on
 * close/quit, and the folded case (audit B9): reportGeom skips `h` while folded so the manifest
 * keeps the expanded height, but the folded position still needs to persist — this flushes it.
 */
async function flushGeometry(): Promise<void> {
  try {
    const sf = await win.scaleFactor()
    const pos = await win.outerPosition()
    const patch: Record<string, number> = { x: Math.round(pos.x / sf), y: Math.round(pos.y / sf) }
    if (collapsed) {
      patch.h = expandedH || 260 // keep the EXPANDED height, never the 20px strip
    } else {
      const size = await win.outerSize()
      patch.w = Math.round(size.width / sf)
      patch.h = Math.round(size.height / sf)
    }
    await emit(EV_META, { id: noteId, patch })
  } catch {
    /* best-effort geometry flush */
  }
}

/** Fold/unfold to a target state (drives 全部折叠 / 全部展开); no-op if already there. */
async function setFoldState(target: boolean): Promise<void> {
  if (toggling) {
    foldTarget = target // an in-flight toggle's finally will converge to this (audit B27)
    return
  }
  if (target !== collapsed) await toggleCollapse()
}

/** Resolve an image's ciphertext: in-memory cache -> local disk -> relay (other device's upload). */
async function resolveCiphertext(blobId: string): Promise<Uint8Array | undefined> {
  const cached = blobCache.get(blobId)
  if (cached) return cached
  const local = await getBlob(blobId)
  if (local && verifyBlobId(blobId, local)) {
    // verify local too — a corrupt/truncated local file must not shadow the correct relay copy (P2-a)
    blobCache.set(blobId, local)
    return local
  }
  const remote = await syncGetBlob(blobId)
  if (remote && verifyBlobId(blobId, remote)) {
    blobCache.set(blobId, remote)
    void putBlob(blobId, remote).catch((e: unknown) => console.error('[blob cache]', e)) // cache locally for next time
    return remote
  }
  return undefined
}

// 5 MiB → base64 ≈ 6.7 MiB, safely under the relay's 8 MiB maxPayload even after the JSON envelope +
// AEAD nonce/tag. A 6 MiB image's base64 lands at EXACTLY 8 MiB and, with that overhead, is rejected
// by the relay — so the image inserts locally but silently never syncs (cross-model review, Fable C1).
const MAX_IMAGE_BYTES = 5 * 1024 * 1024

async function insertImage(bytes: Uint8Array, mime: string, name: string): Promise<void> {
  if (!editor) return
  if (bytes.length > MAX_IMAGE_BYTES) {
    // otherwise the blob's ciphertext exceeds the relay maxPayload and would silently fail to sync
    await message(`图片太大（${(bytes.length / 1024 / 1024).toFixed(1)} MB），上限约 5 MB。`, { title: '插入图片', kind: 'warning' })
    return
  }
  const env = encryptBlob(bytes)
  blobCache.set(env.blobId, env.ciphertext)
  try {
    await putBlob(env.blobId, env.ciphertext)
  } catch (err: unknown) {
    blobCache.delete(env.blobId)
    console.error('[insertImage] putBlob failed:', err)
    await message('图片保存失败（写入磁盘出错）。', { title: '插入图片', kind: 'error' }) // audit B28: was silent
    return
  }
  void syncPutBlob(env.blobId, env.ciphertext).catch((e: unknown) => console.error('[blob upload]', e)) // relay (cross-device)
  editor
    .chain()
    .focus()
    .insertContent({
      type: 'snImage',
      attrs: { blobId: env.blobId, blobKey: env.blobKey, nonce: env.nonce, mime, alt: name },
    })
    .run()
}

const filepick = $('#filepick') as HTMLInputElement
root.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest('button')
  if (!btn) return
  if (btn.id === 'close') {
    void win.close()
    return
  }
  if (btn.id === 'colorbtn') {
    $('#pop').toggleAttribute('hidden')
    return
  }
  const c = btn.getAttribute('data-color')
  if (c) {
    applyColor(c)
    $('#pop').setAttribute('hidden', '')
    void emit(EV_META, { id: noteId, patch: { color: c, updatedAt: Date.now() } })
    return
  }
  if (btn.classList.contains('tb') && editor) {
    const chain = editor.chain().focus()
    switch (btn.dataset.cmd) {
      case 'bold': chain.toggleBold().run(); break
      case 'italic': chain.toggleItalic().run(); break
      case 'underline': chain.toggleUnderline().run(); break
      case 'h2': chain.toggleHeading({ level: 2 }).run(); break
      case 'bullet': chain.toggleBulletList().run(); break
      case 'ordered': chain.toggleOrderedList().run(); break
      case 'task': chain.toggleTaskList().run(); break
      case 'image': filepick.click(); break
    }
  }
})
filepick.addEventListener('change', async () => {
  const f = filepick.files?.[0]
  filepick.value = ''
  if (f) await insertImage(new Uint8Array(await f.arrayBuffer()), f.type, f.name)
})

// link bubble (⌘K): Enter applies the URL to the selection (or inserts it), Esc/blur cancels
const linkInput = $('#linkurl') as HTMLInputElement
linkInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault()
    const url = linkInput.value.trim()
    $('#linkbar').hidden = true
    if (!editor) return
    const chain = editor.chain().focus()
    if (!url) chain.extendMarkRange('link').unsetLink().run()
    else if (editor.state.selection.empty)
      chain.insertContent({ type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] }).run()
    else chain.extendMarkRange('link').setLink({ href: url }).run()
  } else if (e.key === 'Escape') {
    e.preventDefault()
    $('#linkbar').hidden = true
    editor?.chain().focus().run()
  }
})
linkInput.addEventListener('blur', () => {
  $('#linkbar').hidden = true
})

// tag bubble: Enter parses comma/space-separated tags, dedupes, caps at 12, syncs via the manager
const tagInput = $('#taginput') as HTMLInputElement
tagInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault()
    $('#tagbar').hidden = true
    tags = Array.from(
      new Set(
        tagInput.value
          .split(/[,，]/)
          .map((t) => t.trim().slice(0, 24)) // cap length so one tag can't blow out the chip bar / URL
          .filter(Boolean),
      ),
    ).slice(0, 12)
    void emit(EV_META, { id: noteId, patch: { tags } })
  } else if (e.key === 'Escape') {
    e.preventDefault()
    $('#tagbar').hidden = true
  }
})
tagInput.addEventListener('blur', () => {
  $('#tagbar').hidden = true
})

// right-click context menu — a NATIVE Tauri popup (an HTML menu is clipped by the tiny note
// window; a native menu floats above it, so every item is reachable). Mirrors the Format menu.
let ctxMenuPromise: Promise<Menu> | null = null
function buildContextMenu(): Promise<Menu> {
  return Menu.new({
    items: [
      // accelerator = the shortcut HINT (Tauri renders it right-aligned, ⌘ on macOS / Ctrl on
      // Windows). It only labels the item; the real binding lives in Tiptap's keymap (formatting)
      // or the native macOS menu bar (app-level ops) — a closed popup menu's key equivalents are
      // dormant, so this never double-fires. Items without a shortcut carry no accelerator.
      { text: '加粗', accelerator: 'CmdOrCtrl+B', action: () => runFormat('bold') },
      { text: '斜体', accelerator: 'CmdOrCtrl+I', action: () => runFormat('italic') },
      { text: '下划线', accelerator: 'CmdOrCtrl+U', action: () => runFormat('underline') },
      { text: '删除线', accelerator: 'CmdOrCtrl+Shift+X', action: () => runFormat('strike') },
      { text: '高亮', accelerator: 'CmdOrCtrl+Shift+H', action: () => runFormat('highlight') },
      { text: '行内代码', accelerator: 'CmdOrCtrl+E', action: () => runFormat('code') },
      { item: 'Separator' },
      { text: '链接…', accelerator: 'CmdOrCtrl+K', action: () => runFormat('link') },
      {
        text: '文字颜色',
        items: [
          { text: '默认', action: () => runFormat('tcolor:default') },
          { item: 'Separator' },
          { text: '红', action: () => runFormat('tcolor:red') },
          { text: '橙', action: () => runFormat('tcolor:orange') },
          { text: '黄', action: () => runFormat('tcolor:yellow') },
          { text: '绿', action: () => runFormat('tcolor:green') },
          { text: '蓝', action: () => runFormat('tcolor:blue') },
          { text: '紫', action: () => runFormat('tcolor:purple') },
          { text: '灰', action: () => runFormat('tcolor:gray') },
        ],
      },
      { item: 'Separator' },
      { text: '标题 1', accelerator: 'CmdOrCtrl+Alt+1', action: () => runFormat('h1') },
      { text: '标题 2', accelerator: 'CmdOrCtrl+Alt+2', action: () => runFormat('h2') },
      { text: '标题 3', accelerator: 'CmdOrCtrl+Alt+3', action: () => runFormat('h3') },
      { item: 'Separator' },
      { text: '项目符号', accelerator: 'CmdOrCtrl+Shift+8', action: () => runFormat('bullet') },
      { text: '编号列表', accelerator: 'CmdOrCtrl+Shift+7', action: () => runFormat('ordered') },
      { text: '勾选清单', accelerator: 'CmdOrCtrl+Shift+L', action: () => runFormat('task') },
      { item: 'Separator' },
      { text: '引用', action: () => runFormat('blockquote') },
      { text: '代码块', accelerator: 'CmdOrCtrl+Alt+C', action: () => runFormat('codeblock') },
      { text: '分隔线', accelerator: 'CmdOrCtrl+Alt+Minus', action: () => runFormat('hr') },
      { item: 'Separator' },
      { text: '复制为纯文本', accelerator: 'CmdOrCtrl+Shift+C', action: () => runFormat('copyplain') },
      { item: 'Separator' },
      { text: '标签…', action: () => promptTags() },
      { item: 'Separator' },
      // fold this note down to a strip. NEW shortcut ⌥⌘. (not in the native menu) — handled by a JS
      // keydown below so it also toggles when the strip is focused; here it's just the item + hint.
      { text: '折叠', accelerator: 'CmdOrCtrl+Alt+Period', action: () => void toggleCollapse() },
      { text: '浮动在最前面', accelerator: 'CmdOrCtrl+Alt+F', action: () => void toggleOnTop() },
      { text: '半透明', accelerator: 'CmdOrCtrl+Alt+T', action: () => void toggleTranslucent() },
      {
        text: '透明度',
        items: [
          { text: '不透明', action: () => void setAlpha(1) },
          { text: '轻微 (85%)', action: () => void setAlpha(0.85) },
          { text: '中等 (70%)', action: () => void setAlpha(0.7) },
          { text: '较透 (55%)', action: () => void setAlpha(0.55) },
          { text: '很透 (40%)', action: () => void setAlpha(0.4) },
        ],
      },
      { item: 'Separator' },
      { text: '删除便签', accelerator: 'CmdOrCtrl+W', action: () => void requestDelete() },
    ],
  })
}
document.addEventListener('contextmenu', (e) => {
  if ((e.target as HTMLElement).closest('#linkbar, #tagbar')) return // keep native menu in the URL/tag input
  e.preventDefault() // suppress the default webview menu
  if (collapsed || !editor) return
  if (!ctxMenuPromise) ctxMenuPromise = buildContextMenu()
  void ctxMenuPromise.then((m) => m.popup()).catch((err: unknown) => console.error('[ctxmenu]', err))
})

// Windows/Linux: there is no native menu bar, so the menu accelerators don't exist — mirror
// them in JS. (macOS keeps the native-menu path; registering here too would double-toggle.)
// Tiptap's own keymap already covers bold/italic/underline/strike/highlight/code/headings/
// lists/undo/redo in the webview; this handles the app-level ones the menu used to own.
if (!IS_MAC) {
  window.addEventListener(
    'keydown',
    (e) => {
      if (!e.ctrlKey || e.metaKey) return
      const k = e.key.toLowerCase()
      let handled = true
      if (e.altKey && !e.shiftKey && k === 'f') void toggleOnTop()
      else if (e.altKey && !e.shiftKey && k === 't') void toggleTranslucent()
      else if (!e.altKey && e.shiftKey && k === 'c') void copyPlain()
      else if (!e.altKey && e.shiftKey && k === 'l') runFormat('task')
      else if (!e.altKey && !e.shiftKey && k === 'n') void emit('tray:new', {})
      else if (!e.altKey && !e.shiftKey && k === 'w') void requestDelete()
      else if (!e.altKey && !e.shiftKey && k === 'k') promptLink()
      else if (!e.altKey && !e.shiftKey && (k === '=' || k === '+')) stepFont(1)
      else if (!e.altKey && !e.shiftKey && k === '-') stepFont(-1)
      else handled = false
      if (handled) e.preventDefault()
    },
    { capture: true },
  )
}

// Fold / unfold THIS note — ⌥⌘. on macOS, Ctrl+Alt+. on Windows. This is a NEW shortcut (not in the
// native macOS menu), so handling it in JS on BOTH platforms can't double-fire an existing binding
// the way the format keys would. `e.code === 'Period'` is layout-independent (Option can remap the
// character on macOS). Works even when the collapsed strip is focused, so ⌥⌘. also expands it.
window.addEventListener(
  'keydown',
  (e) => {
    const mod = IS_MAC ? e.metaKey && e.altKey : e.ctrlKey && e.altKey
    if (mod && !e.shiftKey && e.code === 'Period') {
      e.preventDefault()
      void toggleCollapse()
    }
  },
  { capture: true },
)

// bigger resize hit-zones for the borderless window (UX-1): edges + bottom corners
root.querySelectorAll<HTMLElement>('.rz').forEach((h) => {
  h.addEventListener('mousedown', (ev) => {
    const dir = h.dataset.dir as RzDir | undefined
    if (dir) {
      ev.preventDefault()
      void win.startResizeDragging(dir)
    }
  })
})

function debounce<T extends unknown[]>(fn: (...a: T) => void, ms: number): (...a: T) => void {
  let t = 0
  return (...a: T) => {
    window.clearTimeout(t)
    t = window.setTimeout(() => fn(...a), ms)
  }
}
