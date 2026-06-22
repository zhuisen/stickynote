import { describe, it, expect } from 'vitest'
import * as Y from 'yjs'
import fc from 'fast-check'

function xmlText(doc: Y.Doc): Y.XmlText {
  return doc.get('body', Y.XmlText) as Y.XmlText
}

/** Per-character boolean mask for whether a given inline mark is active. */
function markMask(t: Y.XmlText, mark: string): boolean[] {
  const mask: boolean[] = []
  for (const part of t.toDelta() as Array<{ insert: unknown; attributes?: Record<string, unknown> }>) {
    if (typeof part.insert !== 'string') continue
    const on = part.attributes?.[mark] === true
    for (let i = 0; i < part.insert.length; i++) mask.push(on)
  }
  return mask
}

/**
 * Concurrent overlapping bold: device A bolds "The fox" [0,7), device B bolds
 * "fox jumped" [4,14), then the two merge. Returns both converged replicas.
 */
function concurrentBold(): { a: Y.Doc; b: Y.Doc } {
  const base = new Y.Doc()
  xmlText(base).insert(0, 'The fox jumped over') // fox = indices 4..6
  const seed = Y.encodeStateAsUpdateV2(base)
  const a = new Y.Doc()
  Y.applyUpdateV2(a, seed)
  const b = new Y.Doc()
  Y.applyUpdateV2(b, seed)
  xmlText(a).format(0, 7, { bold: true }) // "The fox" = [0,7)
  xmlText(b).format(4, 10, { bold: true }) // "fox jumped" = [4,14)
  const ua = Y.encodeStateAsUpdateV2(a)
  const ub = Y.encodeStateAsUpdateV2(b)
  Y.applyUpdateV2(a, ub)
  Y.applyUpdateV2(b, ua)
  return { a, b }
}

describe('§13.2 CRDT convergence (D1 — Yjs as the rich-text CRDT)', () => {
  it('concurrent overlapping bold: replicas CONVERGE and the overlap ("fox") keeps its mark', () => {
    const { a, b } = concurrentBold()
    // convergence (no divergence / corruption) — the critical correctness property
    expect(Y.encodeStateAsUpdateV2(a)).toEqual(Y.encodeStateAsUpdateV2(b))
    expect(xmlText(a).toDelta()).toEqual(xmlText(b).toDelta())
    // the overlap "fox" (indices 4..6) stays bold on the merged result
    const mask = markMask(xmlText(a), 'bold')
    for (let i = 4; i <= 6; i++) {
      expect(mask[i], `overlap char ${i} should stay bold`).toBe(true)
    }
  })

  // KNOWN Yjs limitation — confirmed empirically 2026-06-19 (see docs/REVIEW_TWO_PARTY_20260619.md
  // + 00-decisions.md D1 openIssue). Yjs's concurrent inline-format merge is LOSSY: after the merge
  // above, only A's [0,7) bold survives; B's non-overlapping extension "jumped" (8..13) loses its
  // bold. This is the documented Peritext-incorrectness of pure-text CRDTs. We ACCEPT it for a
  // single-user app (concurrent same-region formatting across two devices is rare; convergence still
  // holds, so there is no corruption). This `it.fails` is a TRIPWIRE: if a future Yjs preserves the
  // full union, it starts FAILING and forces us to revisit D1 (e.g. Loro/crdt-richtext behind the
  // CRDT seam). DO NOT delete this to go green.
  it.fails('TRIPWIRE: full union of concurrent bold is NOT preserved (Peritext-incorrect in Yjs)', () => {
    const { a } = concurrentBold()
    const mask = markMask(xmlText(a), 'bold')
    for (let i = 0; i < 14; i++) {
      expect(mask[i], `char index ${i} bold`).toBe(true)
    }
  })

  it('taskItem `checked` toggled concurrently converges deterministically to one value', () => {
    const base = new Y.Doc()
    const frag = base.getXmlFragment('body')
    const item = new Y.XmlElement('taskItem')
    item.setAttribute('checked', 'false')
    frag.insert(0, [item])
    const seed = Y.encodeStateAsUpdateV2(base)

    const a = new Y.Doc()
    Y.applyUpdateV2(a, seed)
    const b = new Y.Doc()
    Y.applyUpdateV2(b, seed)
    ;(a.getXmlFragment('body').get(0) as Y.XmlElement).setAttribute('checked', 'true')
    ;(b.getXmlFragment('body').get(0) as Y.XmlElement).setAttribute('checked', 'false')

    const ua = Y.encodeStateAsUpdateV2(a)
    const ub = Y.encodeStateAsUpdateV2(b)
    Y.applyUpdateV2(a, ub)
    Y.applyUpdateV2(b, ua)

    expect(Y.encodeStateAsUpdateV2(a)).toEqual(Y.encodeStateAsUpdateV2(b))
    const va = (a.getXmlFragment('body').get(0) as Y.XmlElement).getAttribute('checked')
    const vb = (b.getXmlFragment('body').get(0) as Y.XmlElement).getAttribute('checked')
    expect(va).toBe(vb)
    expect(['true', 'false']).toContain(va)
  })

  it('property: random concurrent edit sequences always converge (observable delta + state vector) and re-delivery is idempotent', () => {
    type Op =
      | { k: 'ins'; at: number; s: string }
      | { k: 'del'; at: number; len: number }
      | { k: 'fmt'; at: number; len: number; attr: 'bold' | 'italic'; on: boolean }

    const opArb = fc.oneof(
      fc.record({ k: fc.constant('ins' as const), at: fc.nat(50), s: fc.string({ minLength: 1, maxLength: 6 }) }),
      fc.record({ k: fc.constant('del' as const), at: fc.nat(50), len: fc.integer({ min: 1, max: 6 }) }),
      fc.record({
        k: fc.constant('fmt' as const),
        at: fc.nat(50),
        len: fc.integer({ min: 1, max: 8 }),
        attr: fc.constantFrom<'bold' | 'italic'>('bold', 'italic'),
        on: fc.boolean(),
      }),
    ) as fc.Arbitrary<Op>

    function applyOps(t: Y.XmlText, ops: Op[]): void {
      for (const op of ops) {
        const L = t.length
        if (op.k === 'ins') {
          t.insert(Math.min(op.at, L), op.s)
        } else if (op.k === 'del') {
          const at = Math.min(op.at, L)
          const len = Math.min(op.len, L - at)
          if (len > 0) t.delete(at, len)
        } else {
          const at = Math.min(op.at, L)
          const len = Math.min(op.len, L - at)
          if (len > 0) t.format(at, len, { [op.attr]: op.on ? true : null })
        }
      }
    }

    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 12 }), fc.array(opArb, { maxLength: 12 }), (opsA, opsB) => {
        const base = new Y.Doc()
        xmlText(base).insert(0, 'The quick brown fox jumped over the lazy dog')
        const seed = Y.encodeStateAsUpdateV2(base)
        const a = new Y.Doc()
        Y.applyUpdateV2(a, seed)
        const b = new Y.Doc()
        Y.applyUpdateV2(b, seed)

        applyOps(xmlText(a), opsA)
        applyOps(xmlText(b), opsB)

        const ua = Y.encodeStateAsUpdateV2(a)
        const ub = Y.encodeStateAsUpdateV2(b)
        Y.applyUpdateV2(a, ub)
        Y.applyUpdateV2(b, ua)
        // idempotent re-delivery (relay may resend) must not change state
        Y.applyUpdateV2(a, ub)
        Y.applyUpdateV2(b, ua)

        // Convergence oracle = observable state (toDelta) + state vector (both saw all ops).
        // FINDING: byte-level encodeStateAsUpdateV2 equality is NOT a reliable Yjs convergence
        // oracle under concurrent formatting — two logically-converged docs can encode to
        // different bytes. Use observable state instead.
        expect(xmlText(a).toDelta()).toEqual(xmlText(b).toDelta())
        expect(Y.encodeStateVector(a)).toEqual(Y.encodeStateVector(b))
      }),
      { numRuns: 200 },
    )
  })
})
