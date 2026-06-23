import { Node } from '@tiptap/core'
import { decryptBlob } from '@stickynote/core'

export interface SnImageOptions {
  /** Resolve a blobId to its CIPHERTEXT from a synchronously-available cache (preloaded). */
  getCiphertext: (blobId: string) => Uint8Array | undefined
  /** Async fallback when the cache misses: cache -> local disk -> relay. Renders when it resolves. */
  resolveCiphertext?: (blobId: string) => Promise<Uint8Array | undefined>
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
    return { getCiphertext: () => undefined, resolveCiphertext: async () => undefined }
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
    const resolveCiphertext = this.options.resolveCiphertext
    return ({ node }) => {
      const img = document.createElement('img')
      img.className = 'sn-img'
      const { blobId, blobKey, nonce, mime, alt } = node.attrs as Record<string, string>
      img.alt = alt || ''
      let alive = true
      const render = (ct: Uint8Array): void => {
        if (!alive || !blobKey || !nonce) return
        try {
          const bytes = decryptBlob(ct, blobKey, nonce)
          img.src = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime || 'image/png' }))
          img.title = `🔓 已解密 · blob ${blobId.slice(0, 10)}…（磁盘只存密文）`
        } catch {
          img.alt = '🔒 解密失败'
        }
      }
      const ct = blobId ? getCiphertext(blobId) : undefined
      if (ct) {
        render(ct)
      } else if (blobId && resolveCiphertext) {
        img.alt = '⏳ 加载中…' // remote image: fetch from disk/relay, then render in place
        void resolveCiphertext(blobId).then((c) => {
          if (c) render(c)
          else if (alive) img.alt = '⏳ 图片未就绪'
        })
      } else {
        img.alt = '⏳ 图片未就绪'
      }
      return {
        dom: img,
        destroy() {
          alive = false
          if (img.src.startsWith('blob:')) URL.revokeObjectURL(img.src) // P2-A: avoid Object URL leak
        },
      }
    }
  },
})
