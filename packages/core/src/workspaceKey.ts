import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex } from '@noble/hashes/utils'

/**
 * Workspace key derivation for the self-built E2EE sync (MVP "shared workspace key"
 * pairing). The workspace Group Key `Gk` (32B) is the single secret two devices share;
 * each note's content key is `Kdoc = HKDF(Gk, "doc:"+docId)` so per-note keys are
 * independent (a future "share one note" stays possible, and one note's key rotating
 * never touches the others — design §2.2).
 *
 * The relay only ever sees frames encrypted under a `Kdoc`; without `Gk` it cannot
 * derive any `Kdoc`, so it is zero-knowledge.
 */

const enc = new TextEncoder()
const APP_SALT = enc.encode('stickynote.sync.v1')

export const WORKSPACE_KEY_LEN = 32

/**
 * Derive `Gk` from a human passphrase. NOTE: HKDF is FAST — a weak passphrase is
 * brute-forceable by anyone who can capture relay frames. The secure default is a
 * RANDOM 32-byte `Gk` shown as a recovery string / QR; this helper is the convenience
 * path. Upgrade to a slow KDF (scrypt/argon2id) before trusting human passphrases.
 */
export function deriveWorkspaceKey(passphrase: string): Uint8Array {
  return hkdf(sha256, enc.encode(passphrase.normalize('NFKC')), APP_SALT, enc.encode('workspace'), WORKSPACE_KEY_LEN)
}

/** Per-document content key `Kdoc = HKDF(Gk, "doc:"+docId)` — independent per note. */
export function perDocKey(workspaceKey: Uint8Array, docId: string): Uint8Array {
  return hkdf(sha256, workspaceKey, APP_SALT, enc.encode('doc:' + docId), 32)
}

/** Short human-checkable fingerprint of a workspace key (confirm both devices share Gk). */
export function workspaceFingerprint(workspaceKey: Uint8Array): string {
  return bytesToHex(hkdf(sha256, workspaceKey, APP_SALT, enc.encode('fingerprint'), 4))
}
