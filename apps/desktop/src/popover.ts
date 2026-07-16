import { getCurrentWindow } from '@tauri-apps/api/window'
import { LogicalSize } from '@tauri-apps/api/dpi'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'
import { listen, emit } from '@tauri-apps/api/event'
import { invoke } from '@tauri-apps/api/core'
import { enable as autostartEnable, disable as autostartDisable, isEnabled as autostartIsEnabled } from '@tauri-apps/plugin-autostart'
import { loadManifest, loadSyncConfig, flushAck, installErrorHooks, reportError } from './store.js'
import { COLORS, type NoteMeta } from './types.js'
import './style.css'

/**
 * Tray popover — the WPS-style card panel that drops from the menu-bar icon (left-click).
 * Owns lightweight in-memory UI state (notes/synced/autostartOn/settingsOpen), refreshed from disk
 * on every show; paint() alone repaints from that state without re-reading the manifest (the
 * settings/autostart toggle uses this). It fires the SAME cross-window events the tray menu used
 * (tray:new / tray:hideall / manager:win …)
 * which the always-alive manager window handles. Quit goes through a Rust command so the
 * flush handshake still runs. The Rust side positions + shows/hides this window.
 */

installErrorHooks('popover')
const win = getCurrentWindow()
const $ = <T extends HTMLElement>(s: string): T => document.querySelector<T>(s)!

// ---- shared helpers (kept local — importing app.ts would boot the whole manager) ----
function esc(s: string): string {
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
function tagHue(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0
  return h % 360
}
function tagChip(t: string): string {
  const h = tagHue(t)
  const st = prefersDark()
    ? `background:hsl(${h} 45% 26%);color:hsl(${h} 85% 82%)`
    : `background:hsl(${h} 70% 93%);color:hsl(${h} 55% 34%)`
  return `<span class="ptag" style="${st}"><span class="tdot" style="background:hsl(${h} 70% 55%)"></span>${esc(t)}</span>`
}
function relTime(ts: number): string {
  const d = Date.now() - ts
  if (d < 60_000) return '刚刚'
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时前`
  if (d < 172_800_000) return '昨天'
  const dt = new Date(ts)
  return `${dt.getMonth() + 1}月${dt.getDate()}日`
}

// popover state — refreshed from disk on each show; a settings/autostart toggle repaints from this
// WITHOUT re-reading the manifest.
let notes: NoteMeta[] = []
let synced = false
let autostartOn = false
let settingsOpen = false

function paint(): void {
  const byRecent = [...notes].sort((a, b) => b.updatedAt - a.updatedAt)
  const recent = byRecent.slice(0, 3)
  const latest = byRecent[0]
  const status = synced ? '同步已开启' : '本地'
  const head = `
    <div class="grp head">
      <div class="head-top">
        <span class="t">🗒️ stickynote</span><span class="grow"></span>
        <button class="iconbtn${settingsOpen ? ' on' : ''}" data-act="settings" title="设置">⚙</button>
        <button class="link" data-act="list">便签列表 ›</button>
      </div>
      <div class="sub"><span class="sdot${synced ? ' on' : ''}"></span>${notes.length} 张便签 · ${status}</div>
      ${latest ? `<div class="rec">最近：<b>${esc(latest.title || '新便签')}</b> · ${relTime(latest.updatedAt)}</div>` : ''}
    </div>`
  const setCard = settingsOpen
    ? `<div class="grp setcard">
        <button class="item toggle" data-act="toggle-autostart">
          <span class="ic">🚀</span><span class="grow">开机自启</span>
          <span class="switch${autostartOn ? ' on' : ''}"><span class="knob"></span></span>
        </button>
      </div>`
    : ''
  const two = `
    <div class="grp two">
      <button class="b" data-act="hideall"><span class="ic">🌙</span>隐藏所有</button>
      <div class="sep"></div>
      <button class="b" data-act="showall"><span class="ic">☀️</span>显示所有</button>
    </div>`
  const listCard = `
    <div class="grp">
      <button class="item" data-act="new"><span class="ic">＋</span><span class="grow">新建便签</span><span class="chev">⌘N</span></button>
      <div class="divi"></div>
      <button class="item" data-act="collapseall"><span class="ic">⊟</span><span class="grow">全部折叠</span></button>
      <button class="item" data-act="expandall"><span class="ic">⊞</span><span class="grow">全部展开</span></button>
      <button class="item" data-act="fronts"><span class="ic">⤒</span><span class="grow">前置全部窗口</span></button>
      <div class="divi"></div>
      <button class="item danger" data-act="quit"><span class="ic">⏻</span><span class="grow">退出</span></button>
    </div>`
  const recCard = recent.length
    ? `<div class="grp recwrap">
        <div class="h">最近便签</div>
        ${recent
          .map((m) => {
            const c = COLORS.find((x) => x.key === m.color)?.hex ?? '#fff7d6'
            const tags = (m.tags ?? []).slice(0, 3).map(tagChip).join('')
            return `<button class="note" data-open="${esc(m.id)}">
              <span class="sw" style="background:${c}"></span>
              <span class="nm">
                <span class="nt">${kindIcon(m.kind)} ${esc(m.title || '新便签')}</span>
                ${tags ? `<span class="ntags">${tags}</span>` : ''}
              </span>
            </button>`
          })
          .join('')}
      </div>`
    : ''
  $('#pop').innerHTML = head + setCard + two + listCard + recCard
  requestAnimationFrame(fit) // measure AFTER layout
}

/** Re-size the borderless window to hug the card (+ margin for the shadow). */
function fit(): void {
  const el = $('#pop')
  const h = Math.ceil(el.offsetHeight) + 28 // 14px card margin top+bottom
  void win.setSize(new LogicalSize(300, Math.max(160, h)))
}

let refreshing = false
async function refresh(): Promise<void> {
  if (refreshing) return
  refreshing = true
  try {
    // isEnabled() can reject if the plugin/ACL isn't ready — never let it break the whole panel
    const [manifest, cfg, auto] = await Promise.all([loadManifest(), loadSyncConfig(), autostartIsEnabled().catch(() => false)])
    notes = manifest
    synced = !!cfg?.enabled
    autostartOn = auto
    paint()
  } finally {
    refreshing = false
  }
}

/** Toggle launch-at-login, then re-read the real state (source of truth) and repaint. */
async function toggleAutostart(): Promise<void> {
  try {
    if (autostartOn) await autostartDisable()
    else await autostartEnable()
    autostartOn = await autostartIsEnabled()
  } catch (e: unknown) {
    reportError('popover:autostart', e)
  }
  paint()
}

async function act(a: string): Promise<void> {
  switch (a) {
    case 'new':
      await emit('tray:new')
      break
    case 'hideall':
      await emit('tray:hideall')
      break
    case 'showall':
      await emit('tray:showall')
      break
    case 'collapseall':
      await emit('manager:win', 'collapseall')
      break
    case 'expandall':
      await emit('manager:win', 'expandall')
      break
    case 'fronts':
      await emit('manager:win', 'fronts')
      break
    case 'list': {
      const main = await WebviewWindow.getByLabel('main')
      if (main) {
        await main.show()
        await main.setFocus()
      }
      break
    }
    case 'quit':
      await invoke('quit_app')
      return // app is exiting — don't bother hiding
  }
  await win.hide()
}

$('#pop').addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest('button')
  if (!btn) return
  const openId = btn.getAttribute('data-open')
  if (openId) {
    void emit('tray:open', { id: openId }).then(() => win.hide())
    return
  }
  const a = btn.getAttribute('data-act')
  if (a === 'settings') {
    settingsOpen = !settingsOpen // reveal/hide the inline settings card (keeps the popover open)
    paint()
    return
  }
  if (a === 'toggle-autostart') {
    void toggleAutostart()
    return
  }
  if (a) void act(a)
})

// Esc dismisses (belt-and-suspenders alongside the Rust blur-to-hide)
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') void win.hide()
})

// Rust emits this right after it shows the window — reload the manifest so counts/recent are fresh,
// and start with the settings card collapsed each time the panel opens.
void listen('popover:show', () => {
  settingsOpen = false
  void refresh()
})
// recolor tag pills if the system flips light/dark while the panel is open (the card bg flips via
// CSS media query; the inline pill colors are JS-computed, so re-render to keep them in step).
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => void refresh())

// The quit handshake (begin_quit) waits for EVERY webview window to ack before exit — the popover
// is a real window in that count, so it must ack too (it owns no data → nothing to flush) or quit
// would stall the full 10s cap.
void listen('app:quit', () => void flushAck())

void refresh() // initial fill so the first show isn't blank
