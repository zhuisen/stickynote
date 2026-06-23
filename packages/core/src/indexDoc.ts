import * as Y from 'yjs'

/**
 * Index document model (D2).
 *
 * One global, always-online index doc holds the list-level metadata for every
 * note: title summary, timestamps, pinned, color, tags, and the soft-delete
 * tombstone. The note BODY never lives here (lazy-load).
 *
 * INVARIANT I-INDEX-AUTHORITATIVE (review HIGH-3): `updatedAt` / `title` in the
 * index doc are the AUTHORITATIVE values, written by the device that edited the
 * note at edit time. The list must render correctly from the index doc alone,
 * WITHOUT subscribing/opening the note doc. Never re-derive these from a note doc
 * at list-render time — that would silently break D2 lazy loading at scale.
 *
 * Tombstones are kept (soft delete) and only hard-cleaned after a retention
 * window so concurrent edit-vs-delete converges instead of resurrecting.
 */

export const NOTES = 'notes'

export interface NoteMeta {
  title: string
  createdAt: number
  updatedAt: number
  pinned: boolean
  color?: string
  tags: string[]
  deleted: boolean
  deletedAt?: number
}

export function createIndexDoc(): Y.Doc {
  const doc = new Y.Doc()
  doc.getMap(NOTES)
  return doc
}

export function notesMap(doc: Y.Doc): Y.Map<Y.Map<unknown>> {
  return doc.getMap(NOTES) as Y.Map<Y.Map<unknown>>
}

/**
 * Create or update a note's metadata. Each note entry is its own Y.Map so that
 * concurrent edits to DIFFERENT fields of the same note merge field-by-field
 * (rather than whole-object last-writer-wins).
 */
export function upsertNoteMeta(doc: Y.Doc, noteId: string, meta: Partial<NoteMeta>): void {
  // Atomic: creating the entry Y.Map AND setting its fields must be ONE transaction,
  // otherwise the `notes.set(...)` and the field writes emit two separate `update`
  // events (doubling sync/broadcast traffic — caught by the loopback broadcast test).
  doc.transact(() => {
    const notes = notesMap(doc)
    let entry = notes.get(noteId)
    if (!entry) {
      entry = new Y.Map<unknown>()
      notes.set(noteId, entry)
    }
    for (const [k, v] of Object.entries(meta)) {
      // `deleted` is a GROW-ONLY tombstone: once true it can never go back to false. Otherwise a
      // device that missed the tombstone re-asserts `deleted:false` with a higher Yjs clock and
      // RESURRECTS a remotely-deleted note (cross-model review P0-1).
      if (k === 'deleted' && v === false && entry.get('deleted') === true) continue
      entry.set(k, v as unknown)
    }
  })
}

export function tombstoneNote(doc: Y.Doc, noteId: string, when: number): void {
  upsertNoteMeta(doc, noteId, { deleted: true, deletedAt: when })
}

export function readNoteMeta(doc: Y.Doc, noteId: string): NoteMeta | undefined {
  const entry = notesMap(doc).get(noteId)
  if (!entry) return undefined
  return entryToMeta(entry)
}

function entryToMeta(entry: Y.Map<unknown>): NoteMeta {
  const o = Object.fromEntries(entry.entries()) as Record<string, unknown>
  return {
    title: String(o['title'] ?? ''),
    createdAt: Number(o['createdAt'] ?? 0),
    updatedAt: Number(o['updatedAt'] ?? 0),
    pinned: Boolean(o['pinned'] ?? false),
    color: o['color'] === undefined ? undefined : String(o['color']),
    tags: Array.isArray(o['tags']) ? (o['tags'] as string[]) : [],
    deleted: Boolean(o['deleted'] ?? false),
    deletedAt: o['deletedAt'] === undefined ? undefined : Number(o['deletedAt']),
  }
}

/** Live (non-tombstoned) notes, ordered pinned-first then most-recently-updated. */
export function listLiveNotes(doc: Y.Doc): Array<{ id: string; meta: NoteMeta }> {
  const out: Array<{ id: string; meta: NoteMeta }> = []
  for (const [id, entry] of notesMap(doc).entries()) {
    const meta = entryToMeta(entry)
    if (!meta.deleted) out.push({ id, meta })
  }
  out.sort(
    (a, b) =>
      Number(b.meta.pinned) - Number(a.meta.pinned) || b.meta.updatedAt - a.meta.updatedAt,
  )
  return out
}

/** Hard-remove tombstones older than the retention window (called rarely, well past max device offline). */
export function purgeOldTombstones(doc: Y.Doc, now: number, retentionMs: number): number {
  const notes = notesMap(doc)
  let purged = 0
  doc.transact(() => {
    for (const [id, entry] of [...notes.entries()]) {
      const meta = entryToMeta(entry)
      if (meta.deleted && meta.deletedAt !== undefined && now - meta.deletedAt > retentionMs) {
        notes.delete(id)
        purged++
      }
    }
  })
  return purged
}
