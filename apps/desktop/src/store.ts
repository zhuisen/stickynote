import { invoke } from '@tauri-apps/api/core'

/**
 * Persistence abstraction over the Tauri Rust backend. When NOT running inside the
 * Tauri runtime (e.g. plain `vite dev` in a browser), every call no-ops / returns
 * null so the same frontend still runs (without persistence) for quick iteration.
 */
export const PERSISTENT: boolean =
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in (window as unknown as Record<string, unknown>)

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!PERSISTENT) return null
  try {
    return await invoke<T>(cmd, args)
  } catch (err: unknown) {
    // surface backend errors without crashing the editor
    // eslint-disable-next-line no-console
    console.error(`[store] ${cmd} failed:`, err)
    return null
  }
}

/** Like call(), but PROPAGATES the error (for writes whose failure must not be silently lost). */
async function callStrict(cmd: string, args?: Record<string, unknown>): Promise<void> {
  if (!PERSISTENT) return
  await invoke(cmd, args)
}

import type { NoteMeta } from './types.js'

/** The note manifest (list metadata) is stored as JSON in the atomic index file. */
export async function loadManifest(): Promise<NoteMeta[]> {
  const r = await call<number[] | null>('load_index')
  if (!r) return []
  try {
    const parsed = JSON.parse(new TextDecoder().decode(new Uint8Array(r)))
    return Array.isArray(parsed) ? (parsed as NoteMeta[]) : []
  } catch {
    return []
  }
}
export async function saveManifest(notes: NoteMeta[]): Promise<void> {
  // strict: a failed manifest write must NOT look like success (P1-D)
  const bytes = new TextEncoder().encode(JSON.stringify(notes))
  await callStrict('save_index', { bytes: Array.from(bytes) })
}

/** Synced shared-metadata CRDT index (Yjs V2 bytes), persisted per-workspace (name = workspace-scoped). */
export async function loadSyncIndex(name: string): Promise<Uint8Array | null> {
  const r = await call<number[] | null>('load_sync_index', { name })
  return r ? new Uint8Array(r) : null
}
export async function saveSyncIndex(name: string, bytes: Uint8Array): Promise<void> {
  await callStrict('save_sync_index', { name, bytes: Array.from(bytes) })
}

export interface SyncConfig {
  enabled: boolean
  relayUrl: string
  token: string
  /** user-entered workspace key/passphrase; HKDF-derived into Gk client-side */
  workspaceKey: string
}
export async function loadSyncConfig(): Promise<SyncConfig | null> {
  const r = await call<number[] | null>('load_sync_config')
  if (!r) return null
  try {
    return JSON.parse(new TextDecoder().decode(new Uint8Array(r))) as SyncConfig
  } catch {
    return null
  }
}
export async function saveSyncConfig(cfg: SyncConfig): Promise<void> {
  const bytes = new TextEncoder().encode(JSON.stringify(cfg))
  await callStrict('save_sync_config', { bytes: Array.from(bytes) })
}
export async function loadNote(id: string): Promise<Uint8Array | null> {
  const r = await call<number[] | null>('load_note', { id })
  return r ? new Uint8Array(r) : null
}
/** Like loadNote but PROPAGATES real IO errors (a missing file still -> null). For GC safety (P1-G). */
export async function loadNoteStrict(id: string): Promise<Uint8Array | null> {
  if (!PERSISTENT) return null
  const r = await invoke<number[] | null>('load_note', { id })
  return r ? new Uint8Array(r) : null
}
export async function saveNote(id: string, bytes: Uint8Array): Promise<void> {
  // strict: a failed note write must NOT look like success (P1-C/P1-E)
  await callStrict('save_note', { id, bytes: Array.from(bytes) })
}
export async function deleteNoteFile(id: string): Promise<void> {
  await call('delete_note_file', { id })
}
export async function putBlob(blobId: string, bytes: Uint8Array): Promise<void> {
  // strict: if the ciphertext does not land on disk, the caller must NOT reference it
  await callStrict('put_blob', { blobId, bytes: Array.from(bytes) })
}
export async function getBlob(blobId: string): Promise<Uint8Array | null> {
  const r = await call<number[] | null>('get_blob', { blobId })
  return r ? new Uint8Array(r) : null
}
export interface BlobInfo {
  id: string
  /** seconds since this blob file was last written (0 if the mtime is unreadable/in the future) */
  ageSecs: number
}
export async function listBlobs(): Promise<BlobInfo[]> {
  return (await call<BlobInfo[]>('list_blobs')) ?? []
}
export async function deleteBlob(blobId: string): Promise<void> {
  await call('delete_blob', { blobId })
}
/** Tell the backend this window has flushed, so the tray-quit handshake can exit (P0-A). */
export async function flushAck(): Promise<void> {
  await call('flush_ack')
}
/** Set this window's overall opacity (1.0 opaque, <1.0 translucent) — Apple Stickies「半透明」. */
export async function setWindowAlpha(alpha: number): Promise<void> {
  await call('set_window_alpha', { alpha })
}

/** Route an UNCAUGHT webview error to the OS log (Console.app / `log show`) so a bundled app's
 * silent failures are diagnosable after the fact. Best-effort — never throws. */
export function reportError(where: string, err: unknown): void {
  const raw = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err)
  // cap the line — a content-shaped error (e.g. ProseMirror "invalid content …") can embed note text;
  // the on-disk note is already plaintext (same local trust domain), but keep the log bounded + tidy
  const msg = raw.length > 2000 ? `${raw.slice(0, 2000)}…` : raw
  // eslint-disable-next-line no-console
  console.error(`[${where}]`, err)
  if (PERSISTENT) void invoke('log_error', { msg: `${where}: ${msg}` }).catch(() => {})
}

/** Install window.onerror + unhandledrejection hooks that funnel to reportError. Call once per window. */
export function installErrorHooks(scope: string): void {
  if (typeof window === 'undefined') return
  window.addEventListener('error', (e) => reportError(`${scope}:onerror`, e.error ?? `${e.message} @ ${e.filename}:${e.lineno}`))
  window.addEventListener('unhandledrejection', (e) => reportError(`${scope}:unhandledrejection`, e.reason))
}
