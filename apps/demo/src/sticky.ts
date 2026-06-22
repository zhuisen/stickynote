import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import Placeholder from '@tiptap/extension-placeholder'
import Collaboration from '@tiptap/extension-collaboration'
import * as Y from 'yjs'
import { SnImage } from './snImage.js'
import './style.css'

/**
 * Standalone "desktop sticky" window (§12.2 / §5.6). Opened via window.open from the
 * main app and kept in sync with that device's note doc over a BroadcastChannel
 * (same-origin cross-window) — a faithful stand-in for the real app's separate
 * always-on-top note window. Text/format/checkbox sync live; images are forwarded
 * as ciphertext over the channel and decrypted locally (relay never holds keys).
 */

const BRIDGE = Symbol('bridge')
const HEX: Record<string, string> = {
  butter: '#fff7d6', peach: '#ffe9d6', rose: '#ffe1ec', lavender: '#ece1ff',
  sky: '#e7f1ff', mint: '#d9f7ec', sage: '#e6f4d9', graphite: '#ececf0',
}

const params = new URLSearchParams(location.search)
const bridge = params.get('bridge') ?? ''
const device = params.get('device') ?? ''
let color = params.get('color') ?? 'butter'

document.body.style.background = HEX[color] ?? HEX.butter!
const root = document.querySelector<HTMLDivElement>('#sticky')!
root.innerHTML = `
  <div class="sticky-page-head">📌 设备 ${device} · 桌面便利贴（独立窗口，实时同步）</div>
  <div class="sticky-page-body"></div>`

const blobMap = new Map<string, Uint8Array>()
const ch = new BroadcastChannel(`sn-bridge-${bridge}`)
const doc = new Y.Doc()
doc.getXmlFragment('body')

let editor: Editor | null = null
function build(): void {
  editor?.destroy()
  const mount = root.querySelector<HTMLElement>('.sticky-page-body')!
  mount.innerHTML = ''
  editor = new Editor({
    element: mount,
    extensions: [
      StarterKit.configure({ history: false }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Placeholder.configure({ placeholder: '写点什么…' }),
      Collaboration.configure({ document: doc, field: 'body' }),
      SnImage.configure({ getCiphertext: (id) => blobMap.get(id) }),
    ],
    autofocus: 'end',
  })
}
build()

doc.on('update', (u: Uint8Array, origin: unknown) => {
  if (origin === BRIDGE) return
  ch.postMessage({ t: 'u', u })
})

let rebuildTimer = 0
ch.onmessage = (ev: MessageEvent) => {
  const m = ev.data as { t: string; u?: Uint8Array; s?: Uint8Array; id?: string; ct?: Uint8Array; color?: string }
  if (!m) return
  if (m.t === 'u' && m.u) Y.applyUpdate(doc, m.u, BRIDGE)
  else if (m.t === 'state' && m.s) Y.applyUpdate(doc, m.s, BRIDGE)
  else if (m.t === 'blob' && m.id && m.ct) {
    blobMap.set(m.id, m.ct)
    window.clearTimeout(rebuildTimer)
    rebuildTimer = window.setTimeout(build, 150) // re-render so image node views pick up the now-available blob
  } else if (m.t === 'color' && m.color) {
    color = m.color
    document.body.style.background = HEX[color] ?? HEX.butter!
  } else if (m.t === 'close') {
    window.close()
  }
}

ch.postMessage({ t: 'hello' }) // ask the opener for current state + blobs
window.addEventListener('beforeunload', () => ch.postMessage({ t: 'bye' }))
