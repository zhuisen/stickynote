/** Local note metadata, stored in the manager's manifest (index.bin, JSON). */
export interface NoteMeta {
  id: string
  title: string
  /** first body line after the title — shown as a dimmed second line in the manager list */
  preview?: string
  /** note kind for the list icon: has an image / has a checklist / plain text */
  kind?: 'text' | 'task' | 'image'
  /** synced labels for grouping/filtering in the manager (shared metadata, like title/color) */
  tags?: string[]
  color: string
  /** logical-pixel window geometry; null position = let the OS place it (cascade) */
  x: number | null
  y: number | null
  /** w/h are the EXPANDED geometry; a collapsed note shows as a COLLAPSED_H strip but keeps h */
  w: number
  h: number
  /** is this note currently shown as a floating sticky window */
  open: boolean
  /** folded down to a single strip (persists across restarts so we never auto-expand) */
  collapsed: boolean
  /** floats above other windows (Apple Stickies「浮动在最前面」); per-note, toggled via ⌥⌘F. default true */
  onTop?: boolean
  /** semi-transparent window (Apple Stickies「半透明」); per-note, toggled via ⌥⌘T. default false. LEGACY — superseded by `alpha`. */
  translucent?: boolean
  /** window opacity 0.2…1 (1 = opaque). Adjustable via the 透明度 submenu; ⌥⌘T toggles opaque↔translucent. */
  alpha?: number
  /** base font size (px) for this note's body, adjustable via ⌘+/⌘- (Apple Stickies 调大/调小) */
  fontPx?: number
  createdAt: number
  updatedAt: number
}

/** note body font-size steps (px) for ⌘+/⌘-; DEFAULT_FONT is the baseline */
export const FONT_SIZES = [11, 12, 13, 14, 15, 16, 18, 20, 24, 28, 32] as const
export const DEFAULT_FONT = 14

/** height (CSS px) of a folded note strip — the minimum that still shows the title, shared by
 *  the manager (window size) and the sticky (fold target). Matches the window minHeight. */
export const COLLAPSED_H = 20

// brighter, Apple-system-inspired note colors
export const COLORS = [
  { key: 'butter', hex: '#ffe875', name: '黄' },
  { key: 'peach', hex: '#ffc56b', name: '橙' },
  { key: 'rose', hex: '#ff9db8', name: '粉' },
  { key: 'lavender', hex: '#c9a8f5', name: '紫' },
  { key: 'sky', hex: '#86c7ff', name: '蓝' },
  { key: 'mint', hex: '#6fe0be', name: '青' },
  { key: 'sage', hex: '#a8e66b', name: '绿' },
  { key: 'graphite', hex: '#cdd1d8', name: '灰' },
] as const

// cross-window event bus (Tauri events broadcast to all windows + the backend)
export const EV_META = 'sticky:meta' // sticky -> manager: { id, patch }
export const EV_CLOSED = 'sticky:closed' // sticky -> manager: hide (keep in list) { id }
export const EV_DELETE = 'sticky:delete' // sticky ⌘W -> manager: delete note for good { id }
export const EV_NEW = 'sticky:new' // manager menu / shortcut -> create

export interface MetaPatch {
  id: string
  patch: Partial<NoteMeta>
}
