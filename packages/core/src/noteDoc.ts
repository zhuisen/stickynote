import * as Y from 'yjs'
import type { BlobRef } from './blob.js'

/**
 * Note document model (D1 + D2).
 *
 * D1: each note is a Yjs document. The rich-text body lives in a Y.XmlFragment
 * named 'body' — this is exactly what `y-prosemirror` / Tiptap bind to, so the
 * CRDT layer is the same one validated by the convergence tests. The Rust shell
 * only ever persists the opaque Yjs update bytes; it never parses this structure.
 *
 * D2: one Y.Doc per note. The list-level metadata (title summary, updatedAt,
 * pinned, tags) is the index doc's authoritative copy (see indexDoc.ts); the note
 * doc itself keeps only its own body + a tiny meta map.
 */

export const BODY = 'body'
export const META = 'meta'
export const NOTE_SCHEMA_VERSION = 1

export function createNoteDoc(): Y.Doc {
  const doc = new Y.Doc()
  const meta = doc.getMap(META)
  if (!meta.has('schemaVersion')) meta.set('schemaVersion', NOTE_SCHEMA_VERSION)
  doc.getXmlFragment(BODY)
  return doc
}

export function getBody(doc: Y.Doc): Y.XmlFragment {
  return doc.getXmlFragment(BODY)
}

/** Append a paragraph block carrying inline text. Returns the paragraph element. */
export function appendParagraph(doc: Y.Doc, text: string): Y.XmlElement {
  const frag = getBody(doc)
  const p = new Y.XmlElement('paragraph')
  const t = new Y.XmlText()
  if (text.length > 0) t.insert(0, text)
  p.insert(0, [t])
  frag.insert(frag.length, [p])
  return p
}

/** Append a checkbox list item (taskItem) with the given checked state. */
export function appendTaskItem(doc: Y.Doc, text: string, checked = false): Y.XmlElement {
  const frag = getBody(doc)
  const item = new Y.XmlElement('taskItem')
  item.setAttribute('checked', checked ? 'true' : 'false')
  const t = new Y.XmlText()
  if (text.length > 0) t.insert(0, text)
  item.insert(0, [t])
  frag.insert(frag.length, [item])
  return item
}

/**
 * Canonical node name for an encrypted image. MUST match the Tiptap `SnImage`
 * extension's node name in the app layer, otherwise `collectBlobRefs` (used to
 * preload/decrypt blobs) silently misses them and images never render.
 */
export const IMAGE_NODE = 'snImage'

/** Insert an image node whose decryption material (BlobRef) rides inside the E2EE note doc (D3-amended). */
export function appendImage(doc: Y.Doc, ref: BlobRef): Y.XmlElement {
  const frag = getBody(doc)
  const img = new Y.XmlElement(IMAGE_NODE)
  // src is a custom-scheme reference, NOT a data URL (D3: never inline base64).
  img.setAttribute('src', `stickynote-blob://${ref.blobId}`)
  img.setAttribute('blobId', ref.blobId)
  img.setAttribute('blobKey', ref.blobKey)
  img.setAttribute('nonce', ref.nonce)
  img.setAttribute('mime', ref.mime)
  img.setAttribute('size', String(ref.size))
  if (ref.w !== undefined) img.setAttribute('w', String(ref.w))
  if (ref.h !== undefined) img.setAttribute('h', String(ref.h))
  frag.insert(frag.length, [img])
  return img
}

/** Extract every BlobRef referenced by the note body (for sync / GC reference counting). */
export function collectBlobRefs(doc: Y.Doc): BlobRef[] {
  const out: BlobRef[] = []
  walk(getBody(doc), (node) => {
    // accept the canonical node name and legacy 'image' for forward/backward compat
    if (node instanceof Y.XmlElement && (node.nodeName === IMAGE_NODE || node.nodeName === 'image')) {
      const blobId = node.getAttribute('blobId')
      const blobKey = node.getAttribute('blobKey')
      const nonce = node.getAttribute('nonce')
      if (blobId && blobKey && nonce) {
        out.push({
          blobId,
          blobKey,
          nonce,
          mime: node.getAttribute('mime') ?? 'application/octet-stream',
          size: Number(node.getAttribute('size') ?? 0),
          w: numAttr(node, 'w'),
          h: numAttr(node, 'h'),
        })
      }
    }
  })
  return out
}

function numAttr(node: Y.XmlElement, name: string): number | undefined {
  const v = node.getAttribute(name)
  return v === undefined || v === null ? undefined : Number(v)
}

type XmlNode = Y.XmlElement | Y.XmlText | Y.XmlHook | Y.XmlFragment

function walk(node: Y.XmlFragment | Y.XmlElement, visit: (n: XmlNode) => void): void {
  for (const child of node.toArray()) {
    visit(child as XmlNode)
    if (child instanceof Y.XmlElement) walk(child, visit)
  }
}

/**
 * Derive the list title from the body: first non-empty line of plain text,
 * trimmed and capped. This is what the EDITING device writes into the index doc
 * (authoritative there — see indexDoc.ts), so the list stays correct without the
 * other devices having to open/subscribe this note doc (D2 lazy-load invariant).
 */
export function deriveTitle(doc: Y.Doc): string {
  const plain = getBody(doc)
    .toString()
    .replace(/<[^>]*>/g, '\n')
    .replace(/&amp;/g, '&')
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  return (plain[0] ?? '').slice(0, 120)
}

export type NoteKind = 'text' | 'task' | 'image'

/**
 * List-row info in ONE pass: title (first non-empty line), preview (the rest, for a dimmed second
 * line), and kind (image > task > text, for the row icon). NOTE the split from deriveTitle: only
 * `title` is written into the SHARED index (authoritative there); `preview`/`kind` are DEVICE-LOCAL,
 * each device derives them from its own synced copy of the note doc — so they are NOT pushed to the
 * index and a device that has never synced a note's body simply shows its title.
 */
export function deriveListInfo(doc: Y.Doc): { title: string; preview: string; kind: NoteKind } {
  const body = getBody(doc)
  const lines = body
    .toString()
    .replace(/<[^>]*>/g, '\n')
    .replace(/&amp;/g, '&')
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  const title = (lines[0] ?? '').slice(0, 120)
  const preview = lines.slice(1).join(' ').slice(0, 120)
  let hasImage = false
  let hasTask = false
  walk(body, (n) => {
    if (n instanceof Y.XmlElement) {
      if (n.nodeName === IMAGE_NODE || n.nodeName === 'image') hasImage = true
      else if (n.nodeName === 'taskItem') hasTask = true
    }
  })
  return { title, preview, kind: hasImage ? 'image' : hasTask ? 'task' : 'text' }
}
