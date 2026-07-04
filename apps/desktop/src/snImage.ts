import { Node, mergeAttributes } from '@tiptap/core'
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

  // blobId + mime + alt round-trip through data-* HTML so a same-app copy/paste keeps the image
  // identity. blobKey/nonce are DELIBERATELY never serialized to HTML: the general OS clipboard
  // (text/html flavor) is readable by any local app and is synced to other devices via Universal
  // Clipboard, while the ciphertext blob is plainly readable on disk — putting the AEAD key there
  // would let a local reader (or a clipboard-synced non-paired device) decrypt it, breaking
  // E2EE-at-rest (review finding on audit B2). Same-window copy/paste preserves the key via
  // ProseMirror's internal clipboard slice; a cross-window paste yields a key-less placeholder
  // (recoverable, and never a silent blob deletion — the pasted node still references blobId, so
  // gcBlobs keeps the blob). Cross-window image fidelity would need a private in-app channel, not
  // the shared pasteboard (WKWebView also strips custom clipboard MIME types) — tracked separately.
  addAttributes() {
    return {
      blobId: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-blob-id'),
        renderHTML: (attrs) => (attrs.blobId ? { 'data-blob-id': attrs.blobId } : {}),
      },
      blobKey: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-blob-key'),
        renderHTML: () => ({}), // never write the decryption key to the OS clipboard
      },
      nonce: {
        default: null,
        parseHTML: (el) => el.getAttribute('data-nonce'),
        renderHTML: () => ({}), // never write the nonce to the OS clipboard
      },
      mime: {
        default: 'image/png',
        parseHTML: (el) => el.getAttribute('data-mime') || 'image/png',
        renderHTML: (attrs) => ({ 'data-mime': attrs.mime || 'image/png' }),
      },
      alt: {
        default: '',
        parseHTML: (el) => el.getAttribute('alt') || '',
        renderHTML: (attrs) => (attrs.alt ? { alt: attrs.alt } : {}),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'img[data-blob-id]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['img', mergeAttributes(HTMLAttributes, { class: 'sn-img' })]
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
