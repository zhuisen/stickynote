import { Node } from '@tiptap/core'
import { decryptBlob } from '@stickynote/core'

export interface SnImageOptions {
  /** Resolve a blobId to its CIPHERTEXT from a synchronously-available cache (preloaded). */
  getCiphertext: (blobId: string) => Uint8Array | undefined
}

/**
 * snImage — Tiptap node for an encrypted, content-addressed image (D3-amended).
 * Stores only { blobId, blobKey, nonce, mime }; the NodeView pulls ciphertext from
 * the local cache and decrypts in the webview. On-disk blobs are ciphertext only.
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
          img.title = `🔓 已解密 · blob ${blobId.slice(0, 10)}…（磁盘只存密文）`
        } catch {
          img.alt = '🔒 解密失败'
        }
      } else {
        img.alt = '⏳ 图片未就绪'
      }
      return {
        dom: img,
        destroy() {
          if (img.src.startsWith('blob:')) URL.revokeObjectURL(img.src) // P2-A: avoid Object URL leak
        },
      }
    }
  },
})
