import { describe, it, expect } from 'vitest'
import * as Y from 'yjs'
import { EncryptedSyncProvider, InProcessTransport, encryptFrame, decryptFrame, type SyncTransport } from '../src/encryptedProvider.js'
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

  it('a decryptable-but-malformed frame is skipped, sync survives (no poison — audit B19)', async () => {
    const transport = new InProcessTransport()
    const a = new EncryptedSyncProvider({ transport, workspaceKey: GK })
    const ha = await a.openDoc('poison-doc')
    ha.ydoc.getText('body').insert(0, 'before')

    // a frame sealed with the RIGHT key (so it decrypts) whose plaintext is a corrupt Yjs update —
    // applyUpdate would throw; the provider must swallow it, not crash the subscription.
    const tmp = new Y.Doc()
    tmp.getText('body').insert(0, 'valid update source')
    const corrupt = Y.encodeStateAsUpdate(tmp).slice(0, 4) // truncated → invalid on decode
    const poison = encryptFrame(perDocKey(GK, 'poison-doc'), corrupt)
    expect(() => transport.publish('poison-doc', poison, () => {})).not.toThrow()

    // sync still works afterwards: a second device converges and a later edit propagates
    const b = new EncryptedSyncProvider({ transport, workspaceKey: GK })
    const hb = await b.openDoc('poison-doc')
    expect(hb.ydoc.getText('body').toString()).toBe('before')
    ha.ydoc.getText('body').insert(6, '+after')
    expect(hb.ydoc.getText('body').toString()).toBe('before+after')

    await ha.close()
    await hb.close()
  })

  it('reconnect re-seed waits for the relay replay to merge before compacting (review P1)', async () => {
    // a transport that fires onReconnect SYNCHRONOUSLY (like WebSocket onopen) but whose relay
    // replay arrives a tick later — the exact timing that made a synchronous snapshot clobber a peer.
    const key = perDocKey(GK, 'race-doc')
    const published: Array<{ frame: Uint8Array; snap: boolean }> = []
    const subs = new Set<(f: Uint8Array) => void>()
    const reconnectCbs = new Set<() => void>()
    const transport: SyncTransport = {
      subscribe(_doc, onFrame) {
        subs.add(onFrame)
        return () => subs.delete(onFrame)
      },
      publish(_doc, frame, _from, opts) {
        published.push({ frame, snap: opts?.snapshot === true })
      },
      async putBlob() {},
      async getBlob() {
        return null
      },
      async hasBlob() {
        return false
      },
      onReconnect(cb) {
        reconnectCbs.add(cb)
        return () => reconnectCbs.delete(cb)
      },
    }
    const provider = new EncryptedSyncProvider({ transport, workspaceKey: GK, reseedGraceMs: 50 })
    const ha = await provider.openDoc('race-doc')
    ha.ydoc.getText('body').insert(0, 'local-')
    published.length = 0 // ignore the local delta and the initial open-seed schedule

    // a peer's edit that the relay is ABOUT to replay
    const remoteDoc = new Y.Doc()
    remoteDoc.getText('body').insert(0, 'REMOTE-')
    const remoteFrame = encryptFrame(key, Y.encodeStateAsUpdate(remoteDoc))

    // reconnect: onReconnect fires synchronously (arms the DEFERRED re-seed); the replay lands a
    // beat later but still BEFORE the 50ms grace elapses — so the snapshot must include it.
    for (const cb of reconnectCbs) cb()
    for (const s of subs) s(remoteFrame)

    await new Promise((r) => setTimeout(r, 150))
    const snap = published.find((p) => p.snap)
    expect(snap, 'a compacting snapshot should fire after the grace').toBeTruthy()
    const merged = new Y.Doc()
    Y.applyUpdate(merged, decryptFrame(key, snap!.frame))
    const text = merged.getText('body').toString()
    expect(text).toContain('local-') // the reconnecting device's own edit
    expect(text).toContain('REMOTE-') // and the peer's edit it merged from the replay — not clobbered

    await ha.close()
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
