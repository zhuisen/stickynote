import { describe, it, expect } from 'vitest'
import {
  InMemoryRelay,
  LoopbackSyncProvider,
  runSyncProviderCompliance,
  type ComplianceHarness,
} from '../src/index.js'

const authorized = new Uint8Array([1, 2, 3, 4])
const unauthorized = new Uint8Array([9, 9, 9, 9])

function hex(b: Uint8Array): string {
  let s = ''
  for (const x of b) s += x.toString(16).padStart(2, '0')
  return s
}

describe('SyncProvider seam (review HIGH-2) — LoopbackSyncProvider', () => {
  it('passes the full SyncProvider compliance suite', async () => {
    const relay = new InMemoryRelay()
    const harness: ComplianceHarness = {
      makeDevice: () => new LoopbackSyncProvider({ relay, authorizedSigners: [hex(authorized)] }),
      authorizedSignerKey: authorized,
      unauthorizedSignerKey: unauthorized,
    }
    await expect(runSyncProviderCompliance(harness)).resolves.toBeUndefined()
  })

  it('end-to-end: a note edit on device A appears on device B through the provider (not raw Yjs)', async () => {
    const relay = new InMemoryRelay()
    const a = new LoopbackSyncProvider({ relay })
    const b = new LoopbackSyncProvider({ relay })
    const ha = await a.openDoc('note-xyz')
    const hb = await b.openDoc('note-xyz')

    ha.ydoc.getXmlFragment('body') // ensure body type exists on both
    hb.ydoc.getXmlFragment('body')
    ha.ydoc.getText('title').insert(0, 'Groceries')

    expect(hb.ydoc.getText('title').toString()).toBe('Groceries')
    // local-origin pending was drained for A; B's pending stays empty (it only received remote)
    expect(ha.flushPending().length).toBeGreaterThan(0)
    expect(hb.flushPending().length).toBe(0)

    await ha.close()
    await hb.close()
  })

  it('roster rotation bumps epoch and revokes a previously-authorized signer', async () => {
    const relay = new InMemoryRelay()
    const p = new LoopbackSyncProvider({ relay, authorizedSigners: [hex(authorized)] })
    expect(p.rosterEpoch()).toBe(1)
    expect(p.isAuthorizedSigner(authorized)).toBe(true)

    p.rotateRoster([hex(unauthorized)]) // device revoked / replaced
    expect(p.rosterEpoch()).toBe(2)
    expect(p.isAuthorizedSigner(authorized)).toBe(false)
    expect(p.isAuthorizedSigner(unauthorized)).toBe(true)
  })

  it('no rebroadcast loop: three devices each make one edit → relay log has exactly three entries', async () => {
    const relay = new InMemoryRelay()
    const handles = await Promise.all(
      [0, 1, 2].map((i) =>
        new LoopbackSyncProvider({ relay }).openDoc('shared').then((h) => {
          h.ydoc.getText('t').insert(0, `[${i}]`)
          return h
        }),
      ),
    )
    expect(relay.logLength('shared')).toBe(3) // 3 local edits, no echoed re-publishes
    const texts = handles.map((h) => h.ydoc.getText('t').toString())
    expect(new Set(texts).size).toBe(1) // all converged to the same string
    await Promise.all(handles.map((h) => h.close()))
  })
})
