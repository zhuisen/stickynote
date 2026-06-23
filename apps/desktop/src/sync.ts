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
  if (!cfg?.enabled || !cfg.workspaceKey || !isValidRelayUrl(cfg.relayUrl)) {
    setStatus('off')
    return false
  }
  try {
    const gk = deriveWorkspaceKey(cfg.workspaceKey)
    fingerprint = workspaceFingerprint(gk)
    transport = new WebSocketTransport({
      url: cfg.relayUrl,
      token: cfg.token || undefined,
      onStatus: (s) => setStatus(s),
    })
    provider = new EncryptedSyncProvider({ transport, workspaceKey: gk })
    return true
  } catch (e: unknown) {
    console.error('[startSync]', e)
    teardownSync()
    return false
  }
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

/** Upload an encrypted blob to the relay (no-op when sync is off). */
export async function syncPutBlob(blobId: string, ciphertext: Uint8Array): Promise<void> {
  if (provider) await provider.putBlob(blobId, ciphertext)
}
/** Fetch an encrypted blob from the relay (null when sync is off or the blob isn't there). */
export async function syncGetBlob(blobId: string): Promise<Uint8Array | null> {
  return provider ? provider.getBlob(blobId) : null
}

// ---------- pairing code: one device generates, the other pastes (no manual key typing) ----------
export interface PairingPayload {
  r: string // relayUrl
  t: string // token
  k: string // workspaceKey (a strong RANDOM key, not a human passphrase)
}
const enc = new TextEncoder()
const dec = new TextDecoder()
function b64urlEncode(bytes: Uint8Array): string {
  let bin = ''
  for (const x of bytes) bin += String.fromCharCode(x)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function b64urlDecode(s: string): Uint8Array {
  const p = s.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(p + '==='.slice((p.length + 3) % 4))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
export function encodePairingCode(p: PairingPayload): string {
  return 'sn1:' + b64urlEncode(enc.encode(JSON.stringify(p)))
}
/** Relay URL must be ws://wss:// — reject anything else BEFORE it can poison the saved config. */
export function isValidRelayUrl(url: string): boolean {
  return /^wss?:\/\//i.test(url) && url.length <= 2048
}
export function decodePairingCode(code: string): PairingPayload | null {
  const m = code.trim().match(/^sn1:(.+)$/)
  if (!m || m[1]!.length > 8192) return null // size cap (review P1-c)
  try {
    const o = JSON.parse(dec.decode(b64urlDecode(m[1]!))) as Partial<PairingPayload>
    if (
      typeof o.r === 'string' &&
      isValidRelayUrl(o.r) &&
      typeof o.k === 'string' &&
      o.k.length > 0 &&
      o.k.length <= 4096 &&
      (o.t === undefined || (typeof o.t === 'string' && o.t.length <= 1024))
    ) {
      return { r: o.r, t: typeof o.t === 'string' ? o.t : '', k: o.k }
    }
  } catch {
    /* malformed code */
  }
  return null
}
/** A strong random workspace key, version-prefixed so we only ever REUSE random keys (review P2-b). */
export function randomWorkspaceKey(): string {
  const b = new Uint8Array(32)
  globalThis.crypto.getRandomValues(b)
  let bin = ''
  for (const x of b) bin += String.fromCharCode(x)
  return 'snwk1:' + btoa(bin)
}
export function isRandomWorkspaceKey(k: string): boolean {
  return k.startsWith('snwk1:')
}
