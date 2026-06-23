import {
  EncryptedSyncProvider,
  WebSocketTransport,
  deriveWorkspaceKey,
  workspaceFingerprint,
  type DocHandle,
  type WsStatus,
} from '@stickynote/core'
import type { SyncConfig } from './store.js'

/**
 * Desktop sync glue. Both the manager window (the shared index doc) and each sticky window
 * (its content doc) import this and build their OWN provider/transport (separate WS connection
 * per window — fine for the MVP). Sync is purely additive: when off, the app is unchanged.
 */

export type SyncStatus = 'off' | WsStatus

let provider: EncryptedSyncProvider | null = null
let transport: WebSocketTransport | null = null
let fingerprint = ''
let status: SyncStatus = 'off'
const listeners = new Set<(s: SyncStatus) => void>()

function setStatus(s: SyncStatus): void {
  status = s
  for (const l of listeners) l(s)
}
export function onSyncStatus(cb: (s: SyncStatus) => void): () => void {
  listeners.add(cb)
  cb(status)
  return () => listeners.delete(cb)
}
export function syncStatus(): SyncStatus {
  return status
}
export function isSyncOn(): boolean {
  return provider !== null
}

/** Stable, workspace-scoped Document ID for the shared index doc (so two different workspaces
 *  on the same relay don't share the 'index' room). */
export function syncIndexDocId(): string {
  return `index-${fingerprint}`
}

/** Build (or rebuild) the sync provider from config. Returns true if sync is active. */
export function startSync(cfg: SyncConfig | null): boolean {
  teardownSync()
  if (!cfg?.enabled || !cfg.relayUrl || !cfg.workspaceKey) {
    setStatus('off')
    return false
  }
  const gk = deriveWorkspaceKey(cfg.workspaceKey)
  fingerprint = workspaceFingerprint(gk)
  transport = new WebSocketTransport({
    url: cfg.relayUrl,
    token: cfg.token || undefined,
    onStatus: (s) => setStatus(s),
  })
  provider = new EncryptedSyncProvider({ transport, workspaceKey: gk })
  return true
}
export function teardownSync(): void {
  transport?.close()
  transport = null
  provider = null
  if (status !== 'off') setStatus('off')
}

/** Open a doc's sync session; the caller uses `handle.ydoc` as the live doc. null when sync is off. */
export async function openSyncedDoc(docId: string, initialStateV2?: Uint8Array): Promise<DocHandle | null> {
  if (!provider) return null
  return provider.openDoc(docId, initialStateV2 ? { initialState: initialStateV2 } : undefined)
}
