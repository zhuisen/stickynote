import { describe, it, expect } from 'vitest'
import {
  encryptBlob,
  decryptBlob,
  computeBlobId,
  verifyBlobId,
  blobRefFromEnvelope,
} from '../src/index.js'

const enc = new TextEncoder()

describe('blob envelope — D3-amended (random key+nonce, no convergent encryption)', () => {
  it('round-trips: decrypt(encrypt(x)) === x', () => {
    const pt = enc.encode('hello sticky note 你好 📝')
    const env = encryptBlob(pt)
    expect(decryptBlob(env.ciphertext, env.blobKey, env.nonce)).toEqual(pt)
  })

  it('blobId === BLAKE2b-256(ciphertext); verifyBlobId passes', () => {
    const env = encryptBlob(enc.encode('img-bytes'))
    expect(env.blobId).toBe(computeBlobId(env.ciphertext))
    expect(verifyBlobId(env.blobId, env.ciphertext)).toBe(true)
  })

  it('tamper detection: flipping a ciphertext byte makes decrypt throw (AEAD) and breaks blobId', () => {
    const env = encryptBlob(enc.encode('secret'))
    const tampered = env.ciphertext.slice()
    tampered[0] = (tampered[0] ?? 0) ^ 0xff
    expect(() => decryptBlob(tampered, env.blobKey, env.nonce)).toThrow()
    expect(verifyBlobId(env.blobId, tampered)).toBe(false)
  })

  it('wrong key fails to decrypt', () => {
    const env = encryptBlob(enc.encode('secret'))
    const other = encryptBlob(enc.encode('x'))
    expect(() => decryptBlob(env.ciphertext, other.blobKey, env.nonce)).toThrow()
  })

  it('NOT convergent: same plaintext encrypted twice yields different blobId AND ciphertext', () => {
    const pt = enc.encode('same image bytes')
    const a = encryptBlob(pt)
    const b = encryptBlob(pt)
    expect(a.blobId).not.toBe(b.blobId)
    expect(a.ciphertext).not.toEqual(b.ciphertext)
    // each is independently decryptable with ITS OWN material — proves no shared/derived key
    expect(decryptBlob(a.ciphertext, a.blobKey, a.nonce)).toEqual(pt)
    expect(decryptBlob(b.ciphertext, b.blobKey, b.nonce)).toEqual(pt)
  })

  it('blobRefFromEnvelope carries the decryption material that rides inside the E2EE note doc', () => {
    const env = encryptBlob(enc.encode('png'))
    const ref = blobRefFromEnvelope(env, { mime: 'image/png', size: 3, w: 10, h: 20 })
    expect(ref).toMatchObject({
      blobId: env.blobId,
      blobKey: env.blobKey,
      nonce: env.nonce,
      mime: 'image/png',
      size: 3,
      w: 10,
      h: 20,
    })
  })
})
