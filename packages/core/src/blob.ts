import { xchacha20poly1305 } from '@noble/ciphers/chacha'
import { blake2b } from '@noble/hashes/blake2b'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'

/**
 * Blob model — D3-AMENDED (2026-06-19 two-party review).
 *
 * Original D3 derived `Kblob = HKDF(Gk, plaintextHash)` with plaintextHash never
 * leaving the device → a second device could not derive the key and images would
 * never decrypt. Both reviewers (Codex + Claude) flagged this as a blocker and
 * converged on the SAME fix, implemented here:
 *
 *   - random `blobKey` (32B) + random `nonce` (24B) per blob
 *   - ciphertext = XChaCha20-Poly1305(blobKey, nonce, plaintext)
 *   - blobId = BLAKE2b-256(ciphertext)   (content-addressed, immutable)
 *   - the decryption material { blobId, blobKey, nonce, mime, size, w, h } is
 *     stored in the note doc's image-node metadata, which is itself E2EE-synced
 *     (secsync). So blobKey travels with the note ciphertext; the relay only ever
 *     sees ciphertext + blobId.
 *
 * We deliberately DROP cross-device byte-level dedup (convergent/deterministic
 * encryption) — its payoff for a single-user multi-device app is tiny and it was
 * the project's only "deterministic nonce" crypto special-case. Optional intra-
 * group dedup (plaintextHash -> existing blobId manifest) can be added later
 * without any deterministic-nonce requirement.
 */

export const BLOB_KEY_LEN = 32
export const BLOB_NONCE_LEN = 24
export const BLOB_ID_DKLEN = 32

export interface BlobEnvelope {
  /** hex BLAKE2b-256(ciphertext) — what the relay indexes, content-addressed */
  blobId: string
  /** hex random 32-byte content key (NEVER leaves E2EE boundary) */
  blobKey: string
  /** hex random 24-byte XChaCha20 nonce */
  nonce: string
  ciphertext: Uint8Array
}

/** Goes into the ProseMirror/Yjs image node metadata (synced inside the E2EE note doc). */
export interface BlobRef {
  blobId: string
  blobKey: string
  nonce: string
  mime: string
  size: number
  w?: number
  h?: number
}

function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n)
  globalThis.crypto.getRandomValues(b)
  return b
}

export function computeBlobId(ciphertext: Uint8Array): string {
  return bytesToHex(blake2b(ciphertext, { dkLen: BLOB_ID_DKLEN }))
}

export function encryptBlob(plaintext: Uint8Array): BlobEnvelope {
  const key = randomBytes(BLOB_KEY_LEN)
  const nonce = randomBytes(BLOB_NONCE_LEN)
  const ciphertext = xchacha20poly1305(key, nonce).encrypt(plaintext)
  return {
    blobId: computeBlobId(ciphertext),
    blobKey: bytesToHex(key),
    nonce: bytesToHex(nonce),
    ciphertext,
  }
}

export function decryptBlob(ciphertext: Uint8Array, blobKeyHex: string, nonceHex: string): Uint8Array {
  // AEAD: throws if ciphertext or tag was tampered, or the key/nonce is wrong.
  return xchacha20poly1305(hexToBytes(blobKeyHex), hexToBytes(nonceHex)).decrypt(ciphertext)
}

export function blobRefFromEnvelope(
  env: BlobEnvelope,
  meta: { mime: string; size: number; w?: number; h?: number },
): BlobRef {
  return { blobId: env.blobId, blobKey: env.blobKey, nonce: env.nonce, ...meta }
}

/** Verify a received ciphertext actually hashes to the claimed blobId (relay anti-spoof). */
export function verifyBlobId(blobId: string, ciphertext: Uint8Array): boolean {
  return computeBlobId(ciphertext) === blobId
}
