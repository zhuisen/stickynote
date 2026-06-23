import { describe, it, expect } from 'vitest'
import { EncryptedSyncProvider, InProcessTransport } from '../src/encryptedProvider.js'
import { runSyncProviderCompliance } from '../src/providerCompliance.js'
import { deriveWorkspaceKey, perDocKey, workspaceFingerprint } from '../src/workspaceKey.js'

const GK = deriveWorkspaceKey('shared-workspace-passphrase')
const AUTH = new Uint8Array([1, 2, 3, 4])
const UNAUTH = new Uint8Array([9, 9, 9, 9])

const enc = new TextEncoder()
function hex(b: Uint8Array): string {
  let s = ''
  for (const x of b) s += x.toString(16).padStart(2, '0')
  return s
}
function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer
    return true
  }
  return false
}

describe('EncryptedSyncProvider (self-built E2EE sync)', () => {
  it('passes the full SyncProvider compliance suite over a shared encrypted transport', async () => {
    const transport = new InProcessTransport()
    await runSyncProviderCompliance({
      makeDevice: () =>
        new EncryptedSyncProvider({ transport, workspaceKey: GK, authorizedSigners: [hex(AUTH)] }),
      authorizedSignerKey: AUTH,
      unauthorizedSignerKey: UNAUTH,
    })
  })

  it('relay sees only ciphertext — note plaintext never appears in any frame', async () => {
    const transport = new InProcessTransport()
    const a = new EncryptedSyncProvider({ transport, workspaceKey: GK })
    const ha = await a.openDoc('secret-doc')
    ha.ydoc.getText('body').insert(0, 'TOP-SECRET-NOTE-BODY-12345')

    const frames = transport.framesFor('secret-doc')
    expect(frames.length).toBeGreaterThan(0)
    const needle = enc.encode('TOP-SECRET-NOTE-BODY-12345')
    for (const f of frames) expect(contains(f, needle)).toBe(false)
    await ha.close()
  })

  it('a device with the WRONG workspace key cannot read another workspace (AEAD blocks it)', async () => {
    const transport = new InProcessTransport()
    const alice = new EncryptedSyncProvider({ transport, workspaceKey: deriveWorkspaceKey('alice-only') })
    const mallory = new EncryptedSyncProvider({ transport, workspaceKey: deriveWorkspaceKey('wrong-key') })

    const ha = await alice.openDoc('d1')
    ha.ydoc.getText('body').insert(0, 'alice private content')
    const hm = await mallory.openDoc('d1') // gets the frames, cannot decrypt them

    expect(hm.ydoc.getText('body').toString()).toBe('')
    await ha.close()
    await hm.close()
  })

  it('two devices with the same key converge; concurrent edits both survive (no LWW)', async () => {
    const transport = new InProcessTransport()
    const a = new EncryptedSyncProvider({ transport, workspaceKey: GK })
    const b = new EncryptedSyncProvider({ transport, workspaceKey: GK })
    const ha = await a.openDoc('note-x')
    const hb = await b.openDoc('note-x')

    ha.ydoc.getText('body').insert(0, 'AAA')
    hb.ydoc.getText('body').insert(0, 'BBB')

    expect(ha.ydoc.getText('body').toString()).toBe(hb.ydoc.getText('body').toString())
    expect(ha.ydoc.getText('body').toString()).toContain('AAA')
    expect(ha.ydoc.getText('body').toString()).toContain('BBB')
    await ha.close()
    await hb.close()
  })

  it('encrypted blob round-trips through the transport (relay stores ciphertext)', async () => {
    const transport = new InProcessTransport()
    const a = new EncryptedSyncProvider({ transport, workspaceKey: GK })
    const ct = enc.encode('already-encrypted-blob-bytes')
    await a.putBlob('blob-xyz', ct)
    expect(await a.hasBlob('blob-xyz')).toBe(true)
    const got = await a.getBlob('blob-xyz')
    expect(got).not.toBeNull()
    expect(hex(got!)).toBe(hex(ct))
  })
})

describe('workspaceKey', () => {
  it('same passphrase → same Gk → same per-doc key; different passphrase → different', () => {
    const g1 = deriveWorkspaceKey('pw')
    const g2 = deriveWorkspaceKey('pw')
    const g3 = deriveWorkspaceKey('other')
    expect(hex(g1)).toBe(hex(g2))
    expect(hex(g1)).not.toBe(hex(g3))
    expect(hex(perDocKey(g1, 'a'))).toBe(hex(perDocKey(g2, 'a')))
    expect(hex(perDocKey(g1, 'a'))).not.toBe(hex(perDocKey(g1, 'b'))) // per-doc independence
    expect(workspaceFingerprint(g1)).toBe(workspaceFingerprint(g2))
    expect(workspaceFingerprint(g1)).not.toBe(workspaceFingerprint(g3))
  })
})
