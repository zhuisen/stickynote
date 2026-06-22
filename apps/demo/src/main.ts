import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import Placeholder from '@tiptap/extension-placeholder'
import Collaboration from '@tiptap/extension-collaboration'
import * as Y from 'yjs'
import {
  createIndexDoc,
  createNoteDoc,
  upsertNoteMeta,
  readNoteMeta,
  listLiveNotes,
  tombstoneNote,
  deriveTitle,
  collectBlobRefs,
  newNoteId,
  encryptBlob,
} from '@stickynote/core'
import { DemoNet } from './net.js'
import { SnImage } from './snImage.js'
import './style.css'

const DEVICES = ['A', 'B', 'C'] as const
type DeviceId = (typeof DEVICES)[number]

const COLORS = [
  { key: 'butter', hex: '#fff7d6', name: '黄' },
  { key: 'peach', hex: '#ffe9d6', name: '橙' },
  { key: 'rose', hex: '#ffe1ec', name: '粉' },
  { key: 'lavender', hex: '#ece1ff', name: '紫' },
  { key: 'sky', hex: '#e7f1ff', name: '蓝' },
  { key: 'mint', hex: '#d9f7ec', name: '青' },
  { key: 'sage', hex: '#e6f4d9', name: '绿' },
  { key: 'graphite', hex: '#ececf0', name: '灰' },
] as const

const BRIDGE = Symbol('demo.bridge')
let bridgeSeq = 0

const net = new DemoNet()
let clock = 0
const now = (): number => ++clock // monotonic logical time for updatedAt ordering

interface Torn {
  win: Window
  ch: BroadcastChannel
  onUpdate: (u: Uint8Array, o: unknown) => void
  noteId: string
  doc: Y.Doc
  sentBlobs: Set<string>
  poll: number
}
interface DeviceState {
  id: DeviceId
  indexDoc: Y.Doc
  notes: Map<string, Y.Doc>
  current: string | null
  editor: Editor | null
  lastTitle: string
  torn: Torn | null
}
const devices = new Map<DeviceId, DeviceState>()

// ---------- DOM skeleton ----------
const app = document.querySelector<HTMLDivElement>('#app')!
app.innerHTML = `
  <header class="topbar">
    <div class="brand"><span class="logo">🗒️</span> stickynote <span class="tag">multi-device demo</span></div>
    <div class="controls">
      <label class="lat">网络延迟 <input type="range" id="lat" min="0" max="800" step="20" value="120" /> <span id="latval">120ms</span></label>
      <button id="stress" class="ghost" title="两台设备同时狂改同一条便签，看 CRDT 实时合并不丢字">⚡ 压力测试</button>
      <button id="theme" class="ghost" title="切换深浅色">🌙 深色</button>
    </div>
  </header>
  <p class="hint">
    三台「设备」共享同一账号。每条便签是独立 Yjs doc + 一个 index doc 管列表（<b>D2 懒加载</b>）。
    试：<b>+ 新便签</b> / 打字看别处同步 / <b>拖图或粘贴</b>进编辑器（加密 blob，relay 只见密文）/ 切<b>离线</b>各改各的再上线看合并 / <b>×</b> 删除 / <b>⭐</b> 置顶 / <b>📌</b> 撕成<b>真正的独立窗口</b>。
  </p>
  <main class="stage">${DEVICES.map(devicePanel).join('')}</main>
  <footer class="foot">
    由 <code>@stickynote/core</code>（Yjs note/index 模型 + blob envelope，22 tests green）驱动；设备间同步走本地 <code>DemoNet</code>（per-doc relay + 延迟），独立窗口走 <code>BroadcastChannel</code>。真实版换 VPS relay + secsync E2EE，同一 <code>SyncProvider</code> seam。
  </footer>
  <input type="file" id="filepick" accept="image/*" hidden />
`

function devicePanel(id: DeviceId): string {
  return `
  <section class="device" data-device="${id}">
    <div class="device-head">
      <div class="who"><span class="dot" data-dot="${id}"></span> 设备 ${id}</div>
      <label class="switch"><input type="checkbox" class="online" data-online="${id}" checked /> <span data-status="${id}">在线</span></label>
    </div>
    <div class="chips" data-chips="${id}"></div>
    <div class="note" data-note="${id}" data-sn-color="butter">
      <div class="note-bar">
        <div class="note-title" data-title="${id}">—</div>
        <button class="iconbtn pin" data-for="${id}" title="置顶">⭐</button>
        <button class="iconbtn tearoff" data-for="${id}" title="撕成独立窗口">📌</button>
      </div>
      <div class="palette" data-palette="${id}"></div>
      ${toolbar(id)}
      <div class="editor" data-editor="${id}"></div>
    </div>
  </section>`
}

function toolbar(id: DeviceId): string {
  const b = (cmd: string, txt: string, title: string): string =>
    `<button class="tb" data-cmd="${cmd}" data-for="${id}" title="${title}">${txt}</button>`
  return `<div class="toolbar">
    ${b('bold', '<b>B</b>', '加粗 ⌘B')}
    ${b('italic', '<i>I</i>', '斜体 ⌘I')}
    ${b('h1', 'H1', '标题 1')}
    ${b('h2', 'H2', '标题 2')}
    ${b('bullet', '•—', '项目符号')}
    ${b('task', '☑', '勾选清单')}
    ${b('image', '📷', '插入图片（加密 blob）')}
  </div>`
}

function paletteHtml(active: string): string {
  return COLORS.map(
    (c) =>
      `<button class="swatch${c.key === active ? ' is-active' : ''}" data-sw="${c.key}" style="background:${c.hex}" title="${c.name}" aria-label="${c.name}"></button>`,
  ).join('')
}

// ---------- editor factory ----------
function buildEditor(mount: HTMLElement, ydoc: Y.Doc, autofocus: boolean): Editor {
  return new Editor({
    element: mount,
    extensions: [
      StarterKit.configure({ history: false }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Placeholder.configure({ placeholder: '写点什么…' }),
      Collaboration.configure({ document: ydoc, field: 'body' }),
      SnImage.configure({ getCiphertext: (id) => net.blobStore.get(id) }),
    ],
    autofocus: autofocus ? 'end' : false,
  })
}

// ---------- note lifecycle ----------
function ensureNoteOpen(dev: DeviceState, noteId: string): Y.Doc {
  let doc = dev.notes.get(noteId)
  if (!doc) {
    doc = createNoteDoc()
    dev.notes.set(noteId, doc)
    net.join(`note:${noteId}`, dev.id, doc) // resync pulls existing content
  }
  return doc
}

function createNote(dev: DeviceState, seedHtml?: string): string {
  const id = newNoteId()
  ensureNoteOpen(dev, id)
  upsertNoteMeta(dev.indexDoc, id, {
    title: '新便签',
    createdAt: now(),
    updatedAt: now(),
    pinned: false,
    color: 'butter',
    tags: [],
    deleted: false,
  })
  selectNote(dev, id)
  if (seedHtml && dev.editor) dev.editor.commands.setContent(seedHtml)
  return id
}

function selectNote(dev: DeviceState, noteId: string): void {
  const doc = ensureNoteOpen(dev, noteId)
  dev.current = noteId
  dev.editor?.destroy()
  const mount = app.querySelector<HTMLElement>(`[data-editor="${dev.id}"]`)!
  mount.innerHTML = ''
  dev.editor = buildEditor(mount, doc, dev.id === 'A')
  dev.lastTitle = deriveTitle(doc)
  dev.editor.on('transaction', () => onEdit(dev))
  wireEditorDnd(dev)
  updateChrome(dev)
  renderToolbar(dev)
}

function deleteNote(dev: DeviceState, noteId: string): void {
  tombstoneNote(dev.indexDoc, noteId, now())
  if (dev.current === noteId) {
    const live = listLiveNotes(dev.indexDoc).filter((n) => n.id !== noteId)
    if (live[0]) {
      selectNote(dev, live[0].id)
    } else {
      dev.editor?.destroy()
      dev.editor = null
      dev.current = null
      app.querySelector<HTMLElement>(`[data-editor="${dev.id}"]`)!.innerHTML = ''
      updateChrome(dev)
    }
  }
  renderAllLists()
}

/** On any local edit: push derived title + updatedAt into the index doc (D2 authoritative title). */
function onEdit(dev: DeviceState): void {
  renderToolbar(dev)
  if (!dev.current || !dev.editor) return
  const doc = dev.notes.get(dev.current)!
  const title = deriveTitle(doc)
  if (title !== dev.lastTitle) {
    dev.lastTitle = title
    upsertNoteMeta(dev.indexDoc, dev.current, { title: title || '新便签', updatedAt: now() })
  }
}

// ---------- image (encrypted blob) ----------
function insertEncryptedImage(dev: DeviceState, bytes: Uint8Array, mime: string, name: string): void {
  if (!dev.editor) return
  const env = encryptBlob(bytes) // random key + nonce; blobId = BLAKE2b-256(ciphertext)
  net.blobStore.set(env.blobId, env.ciphertext) // relay stores CIPHERTEXT only
  dev.editor
    .chain()
    .focus()
    .insertContent({
      type: 'snImage',
      attrs: { blobId: env.blobId, blobKey: env.blobKey, nonce: env.nonce, mime, alt: name },
    })
    .run()
}

function wireEditorDnd(dev: DeviceState): void {
  const dom = dev.editor?.view.dom as HTMLElement | undefined
  if (!dom) return
  dom.addEventListener('drop', (e) => {
    const files = Array.from(e.dataTransfer?.files ?? []).filter((f) => f.type.startsWith('image/'))
    if (!files.length) return
    e.preventDefault()
    for (const f of files) void f.arrayBuffer().then((b) => insertEncryptedImage(dev, new Uint8Array(b), f.type, f.name))
  })
  dom.addEventListener('paste', (e) => {
    const items = Array.from(e.clipboardData?.items ?? []).filter((it) => it.type.startsWith('image/'))
    if (!items.length) return
    e.preventDefault()
    for (const it of items) {
      const f = it.getAsFile()
      if (f) void f.arrayBuffer().then((b) => insertEncryptedImage(dev, new Uint8Array(b), f.type, f.name || 'pasted.png'))
    }
  })
}

// ---------- rendering ----------
function updateChrome(dev: DeviceState): void {
  const noteEl = app.querySelector<HTMLElement>(`.note[data-note="${dev.id}"]`)!
  const titleEl = app.querySelector<HTMLElement>(`[data-title="${dev.id}"]`)!
  const pinBtn = app.querySelector<HTMLButtonElement>(`.iconbtn.pin[data-for="${dev.id}"]`)!
  if (!dev.current) {
    noteEl.dataset.snColor = 'butter'
    titleEl.textContent = '— 选择或新建便签 —'
    pinBtn.classList.remove('is-on')
    app.querySelector<HTMLElement>(`[data-palette="${dev.id}"]`)!.innerHTML = paletteHtml('butter')
    return
  }
  const meta = readNoteMeta(dev.indexDoc, dev.current)
  const color = meta?.color ?? 'butter'
  noteEl.dataset.snColor = color
  const liveDoc = dev.notes.get(dev.current)
  titleEl.textContent = (liveDoc && deriveTitle(liveDoc)) || meta?.title || '新便签'
  pinBtn.classList.toggle('is-on', !!meta?.pinned)
  app.querySelector<HTMLElement>(`[data-palette="${dev.id}"]`)!.innerHTML = paletteHtml(color)
}

function renderToolbar(dev: DeviceState): void {
  if (!dev.editor) return
  const ed = dev.editor
  const states: Record<string, boolean> = {
    bold: ed.isActive('bold'),
    italic: ed.isActive('italic'),
    h1: ed.isActive('heading', { level: 1 }),
    h2: ed.isActive('heading', { level: 2 }),
    bullet: ed.isActive('bulletList'),
    task: ed.isActive('taskList'),
    image: false,
  }
  app.querySelectorAll<HTMLButtonElement>(`button.tb[data-for="${dev.id}"]`).forEach((btn) => {
    btn.classList.toggle('is-active', !!states[btn.dataset.cmd ?? ''])
  })
}

function renderList(dev: DeviceState): void {
  const wrap = app.querySelector<HTMLElement>(`[data-chips="${dev.id}"]`)!
  const live = listLiveNotes(dev.indexDoc)
  const chips = live
    .map((n) => {
      const c = COLORS.find((x) => x.key === (n.meta.color || 'butter'))?.hex ?? '#fff7d6'
      const active = n.id === dev.current ? ' is-active' : ''
      const pin = n.meta.pinned ? '📌 ' : ''
      const title = (n.meta.title || '新便签').replace(/</g, '&lt;')
      return `<span class="chip${active}">
        <button class="chip-open" data-open="${n.id}" data-for="${dev.id}" title="${title}"><span class="cdot" style="background:${c}"></span>${pin}${title.slice(0, 14)}</button>
        <button class="chip-x" data-del="${n.id}" data-for="${dev.id}" title="删除便签">×</button>
      </span>`
    })
    .join('')
  wrap.innerHTML = chips + `<button class="chip new" data-new="${dev.id}">＋ 新便签</button>`
}

function renderAllLists(): void {
  for (const dev of devices.values()) {
    renderList(dev)
    updateChrome(dev)
  }
}

// ---------- wire devices ----------
for (const id of DEVICES) {
  const indexDoc = createIndexDoc()
  net.join('index', id, indexDoc)
  const dev: DeviceState = { id, indexDoc, notes: new Map(), current: null, editor: null, lastTitle: '', torn: null }
  devices.set(id, dev)
  indexDoc.on('update', () => renderAllLists())
}

// seed one shared welcome note
const welcome = createNote(
  devices.get('A')!,
  `<h2>👋 这是 stickynote</h2>
   <p>三台设备共享。在<strong>设备 A</strong>打字 → <strong>B / C</strong> 实时同步。把图片<strong>拖进来</strong>或<strong>粘贴</strong>会被加密（relay 只见密文）。</p>
   <ul data-type="taskList"><li data-type="taskItem" data-checked="true">牛奶</li><li data-type="taskItem" data-checked="false">鸡蛋</li></ul>`,
)
selectNote(devices.get('B')!, welcome)
selectNote(devices.get('C')!, welcome)
renderAllLists()

// ---------- event delegation ----------
app.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest('button')
  if (!btn) return

  const delId = btn.getAttribute('data-del')
  if (delId) {
    if (confirm('删除这条便签？（软删除，可在模型层恢复）')) deleteNote(devices.get(btn.dataset.for as DeviceId)!, delId)
    return
  }
  const openId = btn.getAttribute('data-open')
  if (openId) {
    selectNote(devices.get(btn.dataset.for as DeviceId)!, openId)
    renderAllLists()
    return
  }
  if (btn.dataset.new) {
    createNote(devices.get(btn.dataset.new as DeviceId)!)
    renderAllLists()
    return
  }
  if (btn.classList.contains('tb')) {
    const dev = devices.get(btn.dataset.for as DeviceId)!
    if (!dev.editor) return
    const chain = dev.editor.chain().focus()
    switch (btn.dataset.cmd) {
      case 'bold': chain.toggleBold().run(); break
      case 'italic': chain.toggleItalic().run(); break
      case 'h1': chain.toggleHeading({ level: 1 }).run(); break
      case 'h2': chain.toggleHeading({ level: 2 }).run(); break
      case 'bullet': chain.toggleBulletList().run(); break
      case 'task': chain.toggleTaskList().run(); break
      case 'image': pickImageFor(dev); break
    }
    return
  }
  if (btn.classList.contains('swatch')) {
    const dev = devices.get((btn.closest('.device') as HTMLElement).dataset.device as DeviceId)!
    if (dev.current) {
      upsertNoteMeta(dev.indexDoc, dev.current, { color: btn.dataset.sw!, updatedAt: now() })
      updateChrome(dev)
      if (dev.torn && dev.torn.noteId === dev.current) dev.torn.ch.postMessage({ t: 'color', color: btn.dataset.sw })
    }
    return
  }
  if (btn.classList.contains('pin')) {
    const dev = devices.get(btn.dataset.for as DeviceId)!
    if (dev.current) {
      const cur = readNoteMeta(dev.indexDoc, dev.current)?.pinned ?? false
      upsertNoteMeta(dev.indexDoc, dev.current, { pinned: !cur, updatedAt: now() })
      renderAllLists()
    }
    return
  }
  if (btn.classList.contains('tearoff')) {
    tearOff(devices.get(btn.dataset.for as DeviceId)!)
    return
  }
})

// online / offline
app.querySelectorAll<HTMLInputElement>('input.online').forEach((box) => {
  box.addEventListener('change', () => {
    const id = box.dataset.online as DeviceId
    net.setOnline(id, box.checked)
    app.querySelector<HTMLElement>(`[data-status="${id}"]`)!.textContent = box.checked
      ? '在线'
      : '离线（本地编辑，上线后合并）'
    app.querySelector<HTMLElement>(`[data-dot="${id}"]`)!.classList.toggle('off', !box.checked)
    renderAllLists()
  })
})

// ---------- file picker ----------
let pickTarget: DeviceState | null = null
const filepick = app.querySelector<HTMLInputElement>('#filepick')!
function pickImageFor(dev: DeviceState): void {
  pickTarget = dev
  filepick.value = ''
  filepick.click()
}
filepick.addEventListener('change', async () => {
  const file = filepick.files?.[0]
  if (!file || !pickTarget) return
  insertEncryptedImage(pickTarget, new Uint8Array(await file.arrayBuffer()), file.type, file.name)
})

// ---------- tear-off → real OS window (window.open + BroadcastChannel, §12.2/§5.6) ----------
function tearOff(dev: DeviceState): void {
  if (!dev.current) return
  if (dev.torn) {
    closeTorn(dev)
    return
  }
  const noteId = dev.current
  const doc = dev.notes.get(noteId)!
  const color = readNoteMeta(dev.indexDoc, noteId)?.color ?? 'butter'
  const bridgeId = `${dev.id}-${noteId.slice(0, 8)}-${++bridgeSeq}`
  const ch = new BroadcastChannel(`sn-bridge-${bridgeId}`)
  const sentBlobs = new Set<string>()

  const sendNewBlobs = (): void => {
    for (const ref of collectBlobRefs(doc)) {
      if (sentBlobs.has(ref.blobId)) continue
      const ct = net.blobStore.get(ref.blobId)
      if (ct) {
        ch.postMessage({ t: 'blob', id: ref.blobId, ct })
        sentBlobs.add(ref.blobId)
      }
    }
  }
  const onUpdate = (u: Uint8Array, origin: unknown): void => {
    if (origin === BRIDGE) return
    ch.postMessage({ t: 'u', u })
    sendNewBlobs()
  }
  doc.on('update', onUpdate)

  ch.onmessage = (ev: MessageEvent) => {
    const m = ev.data as { t: string; u?: Uint8Array }
    if (m?.t === 'hello') {
      ch.postMessage({ t: 'state', s: Y.encodeStateAsUpdate(doc) })
      sendNewBlobs()
    } else if (m?.t === 'u' && m.u) {
      Y.applyUpdate(doc, m.u, BRIDGE)
    } else if (m?.t === 'bye') {
      closeTorn(dev)
    }
  }

  const win = window.open(
    `sticky.html?bridge=${bridgeId}&color=${color}&device=${dev.id}`,
    `sn-${bridgeId}`,
    'popup,width=330,height=420',
  )
  if (!win) {
    alert('浏览器拦截了弹出窗口，请允许本站打开弹窗后重试。')
    doc.off('update', onUpdate)
    ch.close()
    return
  }
  // detect manual window close to clean up
  const poll = window.setInterval(() => {
    if (win.closed) closeTorn(dev)
  }, 800)
  dev.torn = { win, ch, onUpdate, noteId, doc, sentBlobs, poll }
}

function closeTorn(dev: DeviceState): void {
  const t = dev.torn
  if (!t) return
  dev.torn = null
  window.clearInterval(t.poll)
  t.doc.off('update', t.onUpdate)
  try {
    t.ch.postMessage({ t: 'close' })
    t.ch.close()
  } catch {
    /* channel already closed */
  }
  try {
    if (!t.win.closed) t.win.close()
  } catch {
    /* window already gone */
  }
}

// ---------- latency + stress + theme ----------
const lat = app.querySelector<HTMLInputElement>('#lat')!
const latval = app.querySelector<HTMLSpanElement>('#latval')!
lat.addEventListener('input', () => {
  net.latency = Number(lat.value)
  latval.textContent = `${lat.value}ms`
})

const stressBtn = app.querySelector<HTMLButtonElement>('#stress')!
let stressing = false
stressBtn.addEventListener('click', () => {
  if (stressing) return
  const a = devices.get('A')!
  const b = devices.get('B')!
  if (!a.current) return
  selectNote(b, a.current) // make B edit the same note as A
  renderAllLists()
  stressing = true
  stressBtn.textContent = '⚡ 合并中…'
  const glyphs = '阿斯顿发牛奶鸡蛋面包abc会议123稍后'.split('')
  let ticks = 0
  const iv = window.setInterval(() => {
    for (const dev of [a, b]) {
      if (!dev.editor || !net.isOnline(dev.id)) continue
      const size = dev.editor.state.doc.content.size
      const pos = Math.min(size, 1 + ((ticks * 7 + (dev.id === 'A' ? 0 : 3)) % Math.max(1, size)))
      const ch = glyphs[(ticks + (dev.id === 'A' ? 0 : 4)) % glyphs.length]!
      try {
        dev.editor.chain().insertContentAt(pos, ch).run()
      } catch {
        /* position landed on a node boundary — skip this tick */
      }
    }
    if (++ticks > 40) {
      window.clearInterval(iv)
      stressing = false
      stressBtn.textContent = '⚡ 压力测试'
    }
  }, 55)
})

const themeBtn = app.querySelector<HTMLButtonElement>('#theme')!
themeBtn.addEventListener('click', () => {
  const dark = document.documentElement.toggleAttribute('data-dark')
  themeBtn.textContent = dark ? '☀️ 浅色' : '🌙 深色'
})
