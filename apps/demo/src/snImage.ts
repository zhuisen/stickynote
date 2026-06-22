import { Node } from '@tiptap/core'
import { decryptBlob } from '@stickynote/core'

export interface SnImageOptions {
  /** Resolve a blobId to its CIPHERTEXT from the relay blob store (D3). */
  getCiphertext: (blobId: string) => Uint8Array | undefined
}

/**
 * snImage — a Tiptap node for an encrypted, content-addressed image (D3-amended).
 *
 * The node stores ONLY { blobId, blobKey, nonce, mime } — and because the node
 * lives inside the (E2EE) note doc, blobKey/nonce ride along to every device. The
 * NodeView fetches the CIPHERTEXT from the relay blob store and decrypts it locally,
 * proving the relay never holds the key. A second device opening the note pulls the
 * same ciphertext and decrypts with the key it received inside the note doc.
 */
export const SnImage = Node.create<SnImageOptions>({
  name: 'snImage',
  group: 'block',
  atom: true,
  draggable: true,

  addOptions() {
    return { getCiphertext: () => undefined }
  },

  addAttributes() {
    return {
      blobId: { default: null },
      blobKey: { default: null },
      nonce: { default: null },
      mime: { default: 'image/png' },
      alt: { default: '' },
    }
  },

  parseHTML() {
    return [{ tag: 'img[data-blob-id]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['img', { 'data-blob-id': HTMLAttributes.blobId, alt: HTMLAttributes.alt, class: 'sn-img' }]
  },

  addNodeView() {
    const getCiphertext = this.options.getCiphertext
    return ({ node }) => {
      const img = document.createElement('img')
      img.className = 'sn-img'
      const { blobId, blobKey, nonce, mime, alt } = node.attrs as Record<string, string>
      img.alt = alt || ''
      const ct = blobId ? getCiphertext(blobId) : undefined
      if (ct && blobKey && nonce) {
        try {
          const bytes = decryptBlob(ct, blobKey, nonce)
          img.src = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime || 'image/png' }))
          img.title = `🔓 已解密 · blobId ${blobId.slice(0, 10)}…（relay 只存密文）`
        } catch {
          img.alt = '🔒 解密失败'
        }
      } else {
        img.alt = '⏳ 等待 blob 到达…'
      }
      return { dom: img }
    }
  },
})
