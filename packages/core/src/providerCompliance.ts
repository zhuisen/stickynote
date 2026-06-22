import * as Y from 'yjs'
import type { SyncProvider } from './syncProvider.js'

/**
 * SyncProvider compliance suite (review HIGH-2 / Codex "provider compliance tests").
 *
 * Any provider — the LoopbackSyncProvider now, the SecsyncProvider later — must
 * pass this same suite. It pins the contract the app layer relies on, so swapping
 * the sync backend cannot silently change behavior.
 *
 * Framework-agnostic on purpose: it uses a tiny local `assert` (throws on failure)
 * instead of a test runner's matchers, so it can be reused from any package's tests
 * (or even a runtime self-check) without pulling in vitest.
 */

export interface ComplianceHarness {
  /** Create another "device" provider bound to the SAME shared backend. */
  makeDevice(): SyncProvider
  authorizedSignerKey: Uint8Array
  unauthorizedSignerKey: Uint8Array
}

const enc = new TextEncoder()

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`SyncProvider compliance failed: ${msg}`)
}

function eqBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

export async function runSyncProviderCompliance(harness: ComplianceHarness): Promise<void> {
  await convergesAcrossDevices(harness)
  await lateJoinerCatchesUp(harness)
  await blobStoreRoundTrips(harness)
  await rosterGateRejectsUnauthorizedSigner(harness)
  await opaqueStateRoundTrips(harness)
}

/** Device A edits; device B (already open) converges to the same observable state. */
async function convergesAcrossDevices(h: ComplianceHarness): Promise<void> {
  const docId = 'doc-converge'
  const a = h.makeDevice()
  const b = h.makeDevice()
  const ha = await a.openDoc(docId)
  const hb = await b.openDoc(docId)

  ha.ydoc.getText('t').insert(0, 'hello from A')
  hb.ydoc.getText('t').insert(0, 'and B too — ')

  assert(hb.ydoc.getText('t').toString().includes('hello from A'), 'B did not receive A edit')
  assert(ha.ydoc.getText('t').toString().includes('and B too'), 'A did not receive B edit')
  assert(eqBytes(Y.encodeStateVector(ha.ydoc), Y.encodeStateVector(hb.ydoc)), 'state vectors diverged')
  assert(ha.ydoc.getText('t').toString() === hb.ydoc.getText('t').toString(), 'observable text diverged')

  await ha.close()
  await hb.close()
}

/** A device that opens AFTER edits already happened catches up from history. */
async function lateJoinerCatchesUp(h: ComplianceHarness): Promise<void> {
  const docId = 'doc-latejoin'
  const ha = await h.makeDevice().openDoc(docId)
  ha.ydoc.getText('t').insert(0, 'written before B joined')

  const hb = await h.makeDevice().openDoc(docId)
  assert(hb.ydoc.getText('t').toString() === 'written before B joined', 'late joiner did not catch up')

  await ha.close()
  await hb.close()
}

/** Blob put/get/has on the shared store; unknown blob returns null. */
async function blobStoreRoundTrips(h: ComplianceHarness): Promise<void> {
  const a = h.makeDevice()
  const b = h.makeDevice()
  const ct = enc.encode('ciphertext-bytes')
  await a.putBlob('blob-1', ct)
  assert((await b.hasBlob('blob-1')) === true, 'hasBlob false for stored blob')
  const got = await b.getBlob('blob-1')
  assert(got !== null && eqBytes(got, ct), 'getBlob did not return stored ciphertext')
  assert((await b.getBlob('missing')) === null, 'getBlob of unknown id should be null')
}

/** isAuthorizedSigner must accept roster members and reject everyone else (Codex HIGH). */
async function rosterGateRejectsUnauthorizedSigner(h: ComplianceHarness): Promise<void> {
  const a = h.makeDevice()
  assert(a.isAuthorizedSigner(h.authorizedSignerKey) === true, 'authorized signer rejected')
  assert(a.isAuthorizedSigner(h.unauthorizedSignerKey) === false, 'unauthorized signer accepted')
}

/** exportState yields opaque, persistable state; re-opening with it still converges. */
async function opaqueStateRoundTrips(h: ComplianceHarness): Promise<void> {
  const docId = 'doc-state'
  const ha = await h.makeDevice().openDoc(docId)
  ha.ydoc.getText('t').insert(0, 'persisted content')
  const state = ha.exportState()

  assert(state.documentId === docId, 'exportState documentId mismatch')
  assert(state.cursor instanceof Uint8Array, 'cursor must be opaque bytes')
  assert(typeof state.rosterEpoch === 'number', 'rosterEpoch must be a number')
  await ha.close()

  const hb = await h.makeDevice().openDoc(docId, { providerState: state })
  assert(hb.ydoc.getText('t').toString() === 'persisted content', 'reopened doc did not converge')
  await hb.close()
}
