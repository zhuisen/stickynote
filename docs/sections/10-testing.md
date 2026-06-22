# 第 13 章 — 测试策略

> 本章为 stickynote（macOS + Windows 富文本便签 app）定义可执行的测试策略。被测系统的"宪法"是 [`../00-decisions.md`](../00-decisions.md)，本章的每一类测试都直接锚定其全局决策与不变量，而不是泛泛而谈"要写单元测试"。
>
> 被测栈（已锁定，本章不重新论证）：**Tauri 2**（Rust 核心 + WKWebView/WebView2 前端）+ **Tiptap (ProseMirror)** + **Yjs CRDT** + **secsync**（E2EE 同步胶水，XChaCha20-Poly1305-IETF AEAD + ED25519 签名，Snapshot+Update 模型）+ **SQLite/SQLCipher** 本地存储。
>
> 本章必须验证的核心不变量（来自上游各章，违反即 bug）：
> 1. **I-CRDT 收敛**：任意并发编辑序列，所有副本最终字节级一致，且**不丢富文本格式**（避开 Peritext 指出的纯文本 CRDT 重叠格式错误合并）。（D1 / 03-data-model §5 / 04-sync-e2ee §5）
> 2. **I-字节幂等**：跨窗口同 `docId` 的多个便利贴对同一 update `applyUpdate` 必须幂等、收敛到同一字节状态。（D2 / 04-sync-e2ee §1.4）
> 3. **I-Rust 不解析**：Rust 对 Yjs update 字节只做"加密→存 / 读→解密→回灌"，永不 decode 文档内容。（D1 / 06-local-storage I1）
> 4. **I-密钥分离**：传输线 `Gk` 与本地 at-rest `KEK` 同源于一次配对但互不导出。（D4 / 06-local-storage I4）
> 5. **I-relay 只见密文**：relay 永远看不到正文/标题/tag/图片像素，只见 Document ID、公钥、clock、blobId、大小等元数据。（D2 §7 / 04-sync-e2ee §7）
> 6. **I-明文不落盘**：除用户显式触发的明文导出外，任何明文（正文 update、解密图片、DB key、KEK）都不以明文形态触达持久化存储。（06-local-storage I2）
> 7. **I-本地库可丢弃**：删库 + 删 keychain DEK，重配对后能从云端密文 + 在线设备完整重建。（D4 / 06-local-storage I3）

---

## §13.1 测试金字塔与工具链

stickynote 是"Rust 外壳 + webview 前端 + 自托管 relay"的三段式系统，每一段有不同的运行时与最适合的测试工具。我们用一个**双语言金字塔**，并在顶端用 Playwright 把两侧合拢成真实端到端。

```
                         ╱╲
                        ╱  ╲   §13.7 E2E (Playwright)
                       ╱ E2E╲  两真实 client × 1 relay，关键路径（少量、慢、最真）
                      ╱──────╲
                     ╱        ╲  §13.4 同步集成（multi-client sim + mock relay）
                    ╱ 集成 / 协议╲ §13.5 at-rest（SQLCipher/keychain 真依赖）
                   ╱────────────╲ §13.6 编辑器组件（Tiptap + jsdom）
                  ╱              ╲
                 ╱     单元 / 属性  ╲  §13.2 CRDT 收敛（proptest + fast-check）
                ╱  纯函数、加密原语、 ╲ §13.3 E2EE round-trip
               ╱  字节级 merge/diff   ╲ 量大、快、确定性
              ╱──────────────────────╲
```

### 工具链分配

| 层 | 运行时 | 框架 | 主要被测对象 |
|---|---|---|---|
| Rust 单元 | `cargo test`（native，macOS + Windows） | std `#[test]` + **`proptest`** + `insta`（快照） | `KeyHierarchy`、`doc_store`（字节级 append/compaction）、SQLCipher 封装、`blob_cache`、AEAD 封装 |
| Rust 属性 | `cargo test` | **`proptest`** | 密钥派生确定性、compaction 等价、AEAD round-trip、blobId=hash(密文) |
| 前端单元 | Node (vitest 默认 env) | **`vitest`** | Yjs 收敛、secsync 加密构造、`SyncProvider` 实现、blob 寻址 |
| 前端属性 | Node | `vitest` + **`fast-check`** | CRDT 随机并发序列、nonce 不变量、fractional-index 排序 |
| 编辑器组件 | jsdom（vitest `environment: 'jsdom'`） | `vitest` + `@tiptap/core` 测试工具 | Tiptap 扩展、工具栏命令、PM JSON ↔ Y.XmlFragment 绑定 |
| 同步集成 | Node | `vitest`（多 Y.Doc + mock relay 进程内） | 多 client 收敛、离线重连、配对握手 |
| at-rest 集成 | Rust，真 SQLCipher + 真/模拟 keychain | `cargo test`（`#[ignore]` 标注需 keychain 的 case，CI 注入凭据） | 整库加密、WAL 崩溃恢复、.snbk 往返 |
| E2E | 两个真实 Tauri build + 真 relay | **`@playwright/test`** + `tauri-driver`（WebDriver） | 冷启动→记便签→贴图→配对→勾选两端一致 |
| 性能基准 | Rust + Node | `criterion`（Rust）/ `vitest bench`（前端） | 长便签加载、compaction 不阻塞、snapshot 阈值 |

### 单元 vs 集成的约定（项目级硬规定）

- **单元（unit）**：单一纯函数 / 单一模块，**零真实外部依赖**（无真 SQLCipher 文件、无真 keychain、无网络、无 webview）。命名 `*_unit` 或放 `src/**/mod.rs` 的 `#[cfg(test)] mod tests`（Rust）/ `*.test.ts`（前端）。必须 < 50ms/个，默认全在 PR 门禁跑。
- **集成（integration）**：跨进程 / 真实依赖（真 SQLCipher 库文件、mock relay 进程、两个 Y.Doc 互相同步）。Rust 放 `tests/` 顶层目录，前端放 `test/integration/**`。用 `#[ignore]` + cargo profile 或 vitest `testNamePattern` 区分，CI 用独立 job 跑（可较慢）。
- **属性（property）**：随机化输入 + 不变量断言，归入单元层但单独打标 `prop_*`，因为它们是 CRDT/加密正确性的主力（见 §13.2/§13.3），失败时必须能 **shrink + 复现种子**。

### 确定性要求（铁律）

CRDT/加密/同步测试**禁止依赖墙钟时间、真随机、网络抖动**。所有随机源（client id、nonce、UUIDv7、proptest/fast-check 种子）必须可注入、可固定。失败的属性测试必须打印 **复现种子**，并允许 `PROPTEST_CASES`/`fc.configureGlobal({ seed })` 重放。这是把"偶发 flaky"变成"可调试回归"的前提（对照全局规则：先有可复现，再改实现）。

---

## §13.2 CRDT 收敛性测试（最关键）

这是整个测试套件的核心。D1 选 Yjs 的全部正确性赌注都押在"`y-prosemirror` + Yjs XML 树把并发富文本编辑正确收敛"上——**这个赌注必须被自动化证明，而不是相信**。本节既做 property-based 随机轰炸，也做对已知缺陷（Peritext 重叠格式回归）的**显式复现**测试。

### §13.2.1 收敛的形式化断言

对 N 个副本（每个一个 `Y.Doc`，同 `guid`），施加任意交错的 update 后，所有副本必须满足：

```
∀ i, j ∈ replicas:
  Y.encodeStateAsUpdate(replica_i) 应用到空 doc  ≡  replica_j 的最终状态
  // 实操断言：两两之间互相 applyUpdate 后，encodeStateAsUpdateV2 字节相等
  // 且 ProseMirror JSON 结构相等（格式不丢）
```

核心辅助：**双向收敛交换**（把 A 的全状态喂给 B、B 的全状态喂给 A，二者应字节级相等），这是 Yjs 收敛的金标准。

### §13.2.2 两端 applyUpdate 的测试骨架（property-based）

```ts
// test/crdt/converge.prop.test.ts   (vitest + fast-check)
import * as Y from 'yjs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

/** 把一个 Y.Doc 的完整状态序列化（字节级收敛断言的基准）。 */
function snapshot(doc: Y.Doc): Uint8Array {
  return Y.encodeStateAsUpdateV2(doc);
}

/** 断言两端收敛到字节级一致：互相灌入对方缺失的 update。 */
function assertConverged(a: Y.Doc, b: Y.Doc) {
  // 双向同步：把 a 相对 b 的差量给 b，反之亦然
  const aToB = Y.encodeStateAsUpdateV2(a, Y.encodeStateVectorV2(b));
  const bToA = Y.encodeStateAsUpdateV2(b, Y.encodeStateVectorV2(a));
  Y.applyUpdateV2(b, aToB);
  Y.applyUpdateV2(a, bToA);
  // 收敛后两端整状态必须字节相等
  expect(snapshot(a)).toEqual(snapshot(b));
}

/** 一次抽象编辑操作（落在 XmlFragment 上，模拟 Tiptap 产出的结构）。 */
type Edit =
  | { kind: 'insertText'; path: number; at: number; text: string }
  | { kind: 'format'; path: number; from: number; to: number; mark: 'bold' | 'italic' }
  | { kind: 'toggleTask'; path: number; checked: boolean }
  | { kind: 'addParagraph'; text: string }
  | { kind: 'deleteRange'; path: number; from: number; to: number };

/** 在某个副本上施加一次编辑（直接操作 Y.XmlFragment，确定性）。 */
function applyEdit(doc: Y.Doc, e: Edit) {
  const frag = doc.getXmlFragment('content'); // 固定 key 'content'（03-data-model §2.1）
  doc.transact(() => {
    // ... 按 e.kind 在 frag 上做对应的 XmlElement/XmlText 操作 ...
    // insertText: 定位第 path 个 XmlText，insert(at, text)
    // format:     XmlText.format(from, to-from, { [mark]: true })
    // toggleTask: 第 path 个 <taskItem> setAttribute('checked', String(checked))
    // ...
  }, 'test-origin');
}

const arbEdit: fc.Arbitrary<Edit> = fc.oneof(
  fc.record({ kind: fc.constant('insertText' as const), path: fc.nat(8), at: fc.nat(20), text: fc.string({ maxLength: 6 }) }),
  fc.record({ kind: fc.constant('format' as const),     path: fc.nat(8), from: fc.nat(20), to: fc.nat(20), mark: fc.constantFrom('bold', 'italic') }),
  fc.record({ kind: fc.constant('toggleTask' as const), path: fc.nat(8), checked: fc.boolean() }),
  fc.record({ kind: fc.constant('addParagraph' as const), text: fc.string({ maxLength: 8 }) }),
  fc.record({ kind: fc.constant('deleteRange' as const), path: fc.nat(8), from: fc.nat(20), to: fc.nat(20) }),
);

describe('CRDT 收敛（两端并发随机编辑）', () => {
  it('任意交错的并发编辑序列收敛到字节级一致状态', () => {
    fc.assert(
      fc.property(
        // 两端各自的编辑序列 + 一个交错调度（何时互相同步一次）
        fc.array(arbEdit, { maxLength: 30 }),
        fc.array(arbEdit, { maxLength: 30 }),
        fc.array(fc.boolean(), { maxLength: 60 }), // true=A 走一步, false=B 走一步
        (editsA, editsB, schedule) => {
          const docA = new Y.Doc({ guid: 'note-1' });
          const docB = new Y.Doc({ guid: 'note-1' });
          // 共同初始状态（同一 seed），保证两端起点一致
          seedInitialContent(docA);
          Y.applyUpdateV2(docB, Y.encodeStateAsUpdateV2(docA));

          let ia = 0, ib = 0;
          for (const stepA of schedule) {
            if (stepA && ia < editsA.length) applyEdit(docA, editsA[ia++]);
            else if (ib < editsB.length) applyEdit(docB, editsB[ib++]);
            // 偶尔中途同步一次，覆盖"在线增量收敛"与"离线攒批后收敛"两种节奏
          }
          // 把剩余编辑跑完
          while (ia < editsA.length) applyEdit(docA, editsA[ia++]);
          while (ib < editsB.length) applyEdit(docB, editsB[ib++]);

          assertConverged(docA, docB);
          // 强不变量：收敛后从两端导出的 ProseMirror JSON 结构必须相等（格式不丢）
          expect(toPmJSON(docA)).toEqual(toPmJSON(docB));
        },
      ),
      { numRuns: 300, seed: Number(process.env.FC_SEED) || undefined },
    );
  });

  it('applyUpdate 幂等：同一 update 应用两次等于一次（I-字节幂等 / 跨窗口同 docId）', () => {
    const src = new Y.Doc({ guid: 'note-1' });
    seedInitialContent(src);
    applyEdit(src, { kind: 'insertText', path: 0, at: 0, text: 'X' });
    const u = Y.encodeStateAsUpdateV2(src);

    const once = new Y.Doc({ guid: 'note-1' });
    const twice = new Y.Doc({ guid: 'note-1' });
    Y.applyUpdateV2(once, u);
    Y.applyUpdateV2(twice, u);
    Y.applyUpdateV2(twice, u); // 重复应用（模拟两个便利贴窗口各收一遍）
    expect(Y.encodeStateAsUpdateV2(once)).toEqual(Y.encodeStateAsUpdateV2(twice));
  });
});
```

> 说明：实际项目里 `applyEdit` 应尽量经过**真实 Tiptap/PM 命令**产出 update（而非手搓 `frag` 操作），以保证测的是生产路径的并发语义。§13.6 提供"用 EditorState 跑命令"的骨架，本节聚焦"两端 applyUpdate 收敛"的调度与断言框架；二者组合 = "经真实编辑器命令的随机并发收敛"，是最有价值的形态。

### §13.2.3 显式复现：Peritext 重叠格式回归（必过、永久回归）

这是 D1 全部论证的命门，必须有一个**写死的、人类可读的**回归测试，名字直指缺陷，任何 Yjs/y-prosemirror 升级都要过：

```ts
// test/crdt/peritext-overlap.regression.test.ts
import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';

describe('Peritext 重叠格式回归（D1 命门）', () => {
  it('并发加粗 "The fox" 与 "fox jumped" → 合并后 "fox" 仍加粗，且无格式丢失/越界', () => {
    // 初始文本（两端一致）："The fox jumped"
    const base = new Y.Doc({ guid: 'note-peritext' });
    const t0 = base.getXmlFragment('content');
    base.transact(() => {
      const p = new Y.XmlElement('paragraph');
      const txt = new Y.XmlText();
      txt.insert(0, 'The fox jumped');
      p.insert(0, [txt]);
      t0.insert(0, [p]);
    });

    const docA = new Y.Doc({ guid: 'note-peritext' });
    const docB = new Y.Doc({ guid: 'note-peritext' });
    Y.applyUpdate(docA, Y.encodeStateAsUpdate(base));
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(base));

    const textOf = (d: Y.Doc) =>
      (d.getXmlFragment('content').get(0) as Y.XmlElement).get(0) as Y.XmlText;

    // A 端：加粗 "The fox" = offset [0, 7)
    docA.transact(() => textOf(docA).format(0, 7, { bold: true }));
    // B 端（并发）：加粗 "fox jumped" = offset [4, 14)
    docB.transact(() => textOf(docB).format(4, 10, { bold: true }));

    // 互相收敛
    Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB, Y.encodeStateVector(docA)));
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA, Y.encodeStateVector(docB)));

    // 断言：两端字节级一致
    expect(Y.encodeStateAsUpdate(docA)).toEqual(Y.encodeStateAsUpdate(docB));

    // 断言：合并后 "fox"（offset [4,7)）一定仍是加粗，且整体加粗区间 = [0,14) 的并集
    const deltas = textOf(docA).toDelta() as Array<{ insert: string; attributes?: { bold?: boolean } }>;
    const boldText = deltas.filter(d => d.attributes?.bold).map(d => d.insert).join('');
    expect(boldText).toContain('fox');         // 核心：fox 不能丢加粗
    expect(boldText).toBe('The fox jumped');   // 两区间并集覆盖全句
  });
});
```

> 失败处理预案：若某次 Yjs/y-prosemirror 升级让此测试红了，**禁止改测试就绿**——这是 D1 选型的有效性边界被突破，必须升级到 openIssue 并评估是否触发 S4 的 `SyncProvider`/编辑器栈重估。

### §13.2.4 taskItem 勾选框并发状态一致

```ts
it('并发勾选同一 taskItem：收敛到确定状态，不丢条目、不复活已删', () => {
  // 初始：taskList 含两个 taskItem [鸡蛋(unchecked), 牛奶(unchecked)]
  const base = seedTaskList(['鸡蛋', '牛奶']);
  const a = forkDoc(base), b = forkDoc(base);

  // A 勾选"鸡蛋"，B 并发把"鸡蛋"改成 checked=false 同时勾"牛奶"
  setTaskChecked(a, 0, true);
  setTaskChecked(b, 0, false);
  setTaskChecked(b, 1, true);

  converge(a, b);
  expect(snapshotV2(a)).toEqual(snapshotV2(b));      // 字节一致
  // checked 是 XmlElement attribute，同 attr 并发写是 Yjs LWW（确定性）；断言两端读到同一值
  expect(getTaskChecked(a, 0)).toBe(getTaskChecked(b, 0));
  expect(getTaskChecked(a, 1)).toBe(true);            // 牛奶被勾上不丢
  expect(taskCount(a)).toBe(2);                        // 条目数不变
});

it('一端删除 taskItem，另一端并发改其文本 → 不崩溃、不复活、收敛', () => {
  const base = seedTaskList(['A', 'B', 'C']);
  const a = forkDoc(base), b = forkDoc(base);
  deleteTaskItem(a, 1);                  // A 删 "B"
  editTaskText(b, 1, 'B-edited');        // B 同时改 "B"
  converge(a, b);
  expect(snapshotV2(a)).toEqual(snapshotV2(b));
  // Yjs tombstone 语义：被删 item 不复活（删除胜或编辑落到墓碑），两端一致即正确
});
```

### §13.2.5 index doc 并发增删 note 不丢条目

index doc 是 D2 的清单真值。它的并发新建/删除/打标用 CRDT 收敛（不能 LWW 丢）：

```ts
// test/crdt/index-doc.prop.test.ts
it('两端并发新建不同 note + 并发软删/打标，收敛后条目集合 = 应得并集', () => {
  fc.assert(fc.property(
    fc.uniqueArray(fc.uuid(), { maxLength: 10 }),  // A 端新建的 noteId
    fc.uniqueArray(fc.uuid(), { maxLength: 10 }),  // B 端新建的 noteId
    (idsA, idsB) => {
      const a = new Y.Doc({ guid: 'index' });
      const b = new Y.Doc({ guid: 'index' });
      // 用嵌套 Y.Map（03-data-model §2.4：notes/tags/noteTags 都是 Y.Map）
      const setupNotes = (d: Y.Doc, ids: string[]) => {
        const notes = d.getMap<Y.Map<unknown>>('notes');
        d.transact(() => ids.forEach(id => {
          const m = new Y.Map(); m.set('titleSummary', id.slice(0, 4)); m.set('trashedAt', null);
          notes.set(id, m);
        }));
      };
      setupNotes(a, idsA);
      setupNotes(b, idsB);

      converge(a, b);
      expect(Y.encodeStateAsUpdateV2(a)).toEqual(Y.encodeStateAsUpdateV2(b));

      const got = new Set(a.getMap('notes').keys());
      const want = new Set([...idsA, ...idsB]);   // 并发新建不同 id 取并集，不丢
      expect(got).toEqual(want);
    },
  ), { numRuns: 200 });
});

it('软删用墓碑（trashedAt）而非 delete：一端删一端编辑，note 仍存在且可恢复', () => {
  const a = seedIndexWithNote('n1'), b = forkDoc(a);
  setTrashedAt(a, 'n1', Date.now());      // A 软删（墓碑）
  setNoteTitle(b, 'n1', '改了标题');       // B 并发编辑元数据
  converge(a, b);
  expect(Y.encodeStateAsUpdateV2(a)).toEqual(Y.encodeStateAsUpdateV2(b));
  // 03-data-model §2.4：删除是墓碑不是 notes.delete()，所以 key 仍在，编辑不丢归属
  expect(a.getMap('notes').has('n1')).toBe(true);
});
```

> Rust 侧的对应：Rust **不**做 CRDT 收敛测试（它不解析字节，I1/I-Rust 不解析）。Rust 侧只验"字节进出无损"——见 §13.5 的 `doc_store` round-trip / compaction 等价测试。CRDT 收敛永远在 JS 侧测，因为真值与合并语义都在 webview。

---

## §13.3 E2EE round-trip

验证 secsync 的加密构造（XChaCha20-Poly1305-IETF + ED25519，BLAKE2b 哈希）在 stickynote 的密钥派生下正确、可逆、防篡改，并锁死 D3 的"确定性 blob nonce vs 随机消息 nonce"这条最容易写错的不变量。

### §13.3.1 encrypt → mock relay → decrypt 字节级一致

```ts
// test/e2ee/roundtrip.test.ts (vitest + libsodium-wrappers)
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { sealSnapshot, openSnapshot, deriveKdoc } from '../../src/crypto';

beforeAll(async () => { await sodium.ready; });

describe('E2EE 文档同步 round-trip', () => {
  it('encrypt(snapshot) → 经 mock relay 转发 → decrypt 还原字节级一致', () => {
    const Gk = sodium.randombytes_buf(32);
    const docId = '018f-...-uuidv7';
    const Kdoc = deriveKdoc(Gk, docId);                       // HKDF(Gk, "doc:"+docId)（04-sync §2.2）

    const plaintext = Y.encodeStateAsUpdateV2(seedNote());    // 整篇 CRDT 压缩字节（Snapshot 内容）
    const { signKp } = makeDevice();                          // ED25519 设备身份

    const sealed = sealSnapshot({ plaintext, key: Kdoc, signKeyPair: signKp, aad: { documentId: docId, snapshotId: 's1' } });

    // mock relay：只搬运密文 + AAD + 签名，绝不碰明文（I-relay 只见密文）
    const relayed = mockRelayForward(sealed);

    const opened = openSnapshot({ sealed: relayed, key: Kdoc, expectedSignerPub: signKp.publicKey });
    expect(opened.plaintext).toEqual(plaintext);             // 字节级一致
  });
});
```

### §13.3.2 ED25519 签名验证 + 篡改被拒

```ts
it('ED25519 签名：合法签名验过，relay 篡改密文/AAD/签名后解密被拒', () => {
  const { signKp } = makeDevice();
  const Kdoc = deriveKdoc(sodium.randombytes_buf(32), 'doc-x');
  const sealed = sealSnapshot({ plaintext: bytes('hello'), key: Kdoc, signKeyPair: signKp, aad: { documentId: 'doc-x', snapshotId: 's1' } });

  // 合法路径
  expect(() => openSnapshot({ sealed, key: Kdoc, expectedSignerPub: signKp.publicKey })).not.toThrow();

  // 1) 篡改密文字节 → AEAD tag 校验失败
  const tcipher = mutateOneByte(sealed, 'ciphertext');
  expect(() => openSnapshot({ sealed: tcipher, key: Kdoc, expectedSignerPub: signKp.publicKey })).toThrow(/auth|tag|decrypt/i);

  // 2) 篡改 AAD（documentId）→ commitment / 签名覆盖范围失配
  const taad = { ...sealed, aad: { ...sealed.aad, documentId: 'doc-EVIL' } };
  expect(() => openSnapshot({ sealed: taad, key: Kdoc, expectedSignerPub: signKp.publicKey })).toThrow();

  // 3) 用别的设备私钥重签（冒充）→ 验签失败（公钥不在期望签名者）
  const evil = makeDevice();
  const resigned = resignWith(sealed, evil.signKp);
  expect(() => openSnapshot({ sealed: resigned, key: Kdoc, expectedSignerPub: signKp.publicKey })).toThrow(/sign|verify/i);
});
```

### §13.3.3 nonce 不变量（确定性 blob nonce vs 随机消息 nonce）

D3 的微妙处：**同步消息的 nonce 是随机的（每次不同）**，而 **blob 为了 content-addressed 去重，nonce 必须从明文确定性派生（同图 → 同密文 → 同 blobId）**。两条规则写反任一条都是 bug，必须各自有断言：

```ts
// test/e2ee/nonce-invariants.test.ts
describe('nonce 不变量', () => {
  it('Snapshot/Update 消息 nonce 必须随机：同明文同 key 加密两次密文不同', () => {
    const Kdoc = deriveKdoc(sodium.randombytes_buf(32), 'd');
    const a = sealSnapshot({ plaintext: bytes('same'), key: Kdoc, signKeyPair: makeDevice().signKp, aad: aad() });
    const b = sealSnapshot({ plaintext: bytes('same'), key: Kdoc, signKeyPair: makeDevice().signKp, aad: aad() });
    expect(a.nonce).not.toEqual(b.nonce);          // 随机 nonce
    expect(a.ciphertext).not.toEqual(b.ciphertext);// 因而密文不同（防 nonce 复用灾难）
  });

  it('blob nonce 必须确定性：同明文 → 同密文 → 同 blobId（content-addressed 去重）', () => {
    const Gk = sodium.randombytes_buf(32);
    const img = randomBytes(4096);
    const e1 = encryptBlob(Gk, img);   // Kblob=HKDF(Gk,"blob:"+BLAKE2b(plain)); nonce 由 key 确定性派生
    const e2 = encryptBlob(Gk, img);
    expect(e1.nonce).toEqual(e2.nonce);                 // 确定性 nonce
    expect(e1.ciphertext).toEqual(e2.ciphertext);       // 同密文
    expect(e1.blobId).toEqual(e2.blobId);               // 同 blobId → 去重成立（D3）
    expect(e1.blobId).toEqual(blake2b256(e1.ciphertext)); // blobId = BLAKE2b-256(密文)，不是明文
  });

  it('不同 group（不同 Gk）下同图 blobId 不同（隔离正确）', () => {
    const img = randomBytes(2048);
    const x = encryptBlob(sodium.randombytes_buf(32), img);
    const y = encryptBlob(sodium.randombytes_buf(32), img);
    expect(x.blobId).not.toEqual(y.blobId);             // 跨 group 不混淆
  });
});
```

### §13.3.4 Rust 侧密钥派生属性（proptest）

```rust
// src-tauri/src/crypto/derive.rs  (#[cfg(test)])
use proptest::prelude::*;

proptest! {
    // I-密钥分离：同源 Gk/KEK 派生的 db_key 与 per_doc_key 互不相等、互不可推导
    #[test]
    fn db_key_and_doc_key_are_independent(seed in any::<[u8; 32]>(), doc_id in "[a-f0-9-]{8,36}") {
        let gk = group_key_from(seed);
        let kek = kek_from(seed);            // 同源但不同链
        let dbk = derive_db_key(&kek);
        let kdoc = derive_kdoc(&gk, &doc_id);
        prop_assert_ne!(dbk.as_ref(), kdoc.as_ref());
    }

    // HKDF 确定性：同输入恒等，不同 doc_id 必不同
    #[test]
    fn kdoc_is_deterministic_and_domain_separated(seed in any::<[u8; 32]>(), a in "[a-z]{4,12}", b in "[a-z]{4,12}") {
        let gk = group_key_from(seed);
        prop_assert_eq!(derive_kdoc(&gk, &a).as_ref(), derive_kdoc(&gk, &a).as_ref());
        prop_assume!(a != b);
        prop_assert_ne!(derive_kdoc(&gk, &a).as_ref(), derive_kdoc(&gk, &b).as_ref());
    }

    // AEAD round-trip：任意明文密封后开封字节一致；篡改一字节必失败
    #[test]
    fn aead_roundtrip_and_tamper_detection(key in any::<[u8; 32]>(), plain in proptest::collection::vec(any::<u8>(), 0..4096)) {
        let sealed = aead_seal(&key, &plain);
        prop_assert_eq!(aead_open(&key, &sealed).unwrap(), plain.clone());
        if !sealed.is_empty() {
            let mut bad = sealed.clone();
            let i = bad.len() / 2; bad[i] ^= 0x01;
            prop_assert!(aead_open(&key, &bad).is_err());
        }
    }
}
```

---

## §13.4 同步集成（multi-client 模拟器 + mock secsync relay）

把多个 `Y.Doc` + `SyncProvider` 实例接到一个**进程内 mock relay**，验证 secsync 的 Snapshot+Update 协议在 stickynote 配置下端到端成立，且 relay 真的只见密文。这是单元层（§13.2/§13.3）之上、E2E（§13.7）之下的主力集成层。

### §13.4.1 mock relay 设计

```ts
// test/sync/mock-relay.ts —— 进程内 mock，模拟 04-sync-e2ee §4 的 relay 语义
export class MockRelay {
  private rooms = new Map<string, { snapshots: Sealed[]; updates: Sealed[] }>();
  public seenPlaintext: unknown[] = [];   // 断言"relay 从不接触明文"——应永远为空

  subscribe(docId: string, client: ClientConn) { /* 进房，回放 snapshot+updates */ }

  publishSnapshot(docId: string, sealed: Sealed) {
    // relay 只能看 AAD 明文元数据；若任何字段疑似明文正文 → 测试断言失败
    this.assertNoPlaintextLeak(sealed);
    this.rooms.get(docId)!.snapshots.push(sealed);
    this.broadcast(docId, { type: 'snapshot', snapshot: sealed }); // 含发送者（clipsync 既定）
  }

  publishUpdate(docId: string, sealed: Sealed) {
    // 04-sync §4.1 校验：counter 连续 + 引用的 snapshotId 存在，否则回 error
    this.assertOrdering(docId, sealed);
    this.assertNoPlaintextLeak(sealed);
    this.rooms.get(docId)!.updates.push(sealed);
    this.broadcast(docId, { type: 'update', update: sealed });
  }

  // 故障注入开关：丢包、乱序、延迟、断连——用于离线/重连测试
  partition(clientId: string) { /* ... */ }
  heal(clientId: string) { /* ... */ }
}
```

### §13.4.2 多 client 收敛 + relay 只见密文

```ts
describe('多 client × mock relay 同步集成', () => {
  it('3 client 各自编辑同一便签，经 relay 后全部收敛；relay 全程未见明文', async () => {
    const relay = new MockRelay();
    const clients = await Promise.all([0, 1, 2].map(i => makeClient(`dev-${i}`, relay)));
    const docId = 'note-shared';

    await Promise.all(clients.map(c => c.openDoc(docId)));
    clients[0].type(docId, 'hello ');
    clients[1].toggleBold(docId, 0, 5);
    clients[2].addTaskItem(docId, '买牛奶');
    await relay.settle();   // 等所有 snapshot/update 广播完成

    const states = clients.map(c => c.snapshotV2(docId));
    states.forEach(s => expect(s).toEqual(states[0]));      // 三端字节一致
    expect(relay.seenPlaintext).toEqual([]);               // I-relay 只见密文：从未接触明文
  });
});
```

### §13.4.3 离线 → 重连 → 收敛（pendingChanges 路径）

```ts
it('client B 离线期间本地编辑，重连后与 A 收敛，不丢任何离线改动', async () => {
  const relay = new MockRelay();
  const [a, b] = await makeClients(['A', 'B'], relay);
  await openBoth(a, b, 'note-1');

  relay.partition('B');                       // B 掉线
  b.type('note-1', '离线写的内容');             // 进 secsync pendingChanges（04-sync §5）
  a.type('note-1', 'A 在线改的');               // A 在线继续改
  expect(b.pendingCount('note-1')).toBeGreaterThan(0);

  relay.heal('B');                            // B 重连
  await relay.settle();

  expect(a.snapshotV2('note-1')).toEqual(b.snapshotV2('note-1'));  // CRDT 收敛、无 LWW 丢数据
  expect(b.pendingCount('note-1')).toBe(0);                        // pending 已全部上报
  expect(b.plainText('note-1')).toContain('离线写的内容');           // 离线改动保留
});
```

### §13.4.4 Snapshot+Update 加载 ≡ 全 replay（关键等价性）

secsync 的 Snapshot 是为加载性能而存在；必须证明"加载 [最新 Snapshot + 其后 Update] 与全量回放所有历史 update 得到的状态完全相同"，否则 Snapshot 优化会悄悄改变文档：

```ts
it('Snapshot 等价性：[最新 Snapshot + 增量 Update] 加载结果 ≡ 从头全 replay', async () => {
  const relay = new MockRelay();
  const [a] = await makeClients(['A'], relay);
  await a.openDoc('note-long');

  // 制造足够多 update，越过 SNAPSHOT_THRESHOLD（note=300, 04-sync §1.3）触发新 Snapshot
  for (let i = 0; i < 350; i++) a.type('note-long', `x${i} `);
  await relay.settle();
  expect(relay.snapshotCount('note-long')).toBeGreaterThanOrEqual(1);

  // 路径 1：新 client 走 secsync 默认（最新 Snapshot + 之后 Update）
  const fast = new Y.Doc({ guid: 'note-long' });
  loadFromSnapshotPlusUpdates(fast, relay.latestSnapshot('note-long'), relay.updatesAfterLatest('note-long'));

  // 路径 2：从空 doc 全量回放所有历史 update（含被快照压实的）
  const full = new Y.Doc({ guid: 'note-long' });
  relay.allHistoricalUpdates('note-long').forEach(u => Y.applyUpdateV2(full, decryptUpdate(u)));

  expect(Y.encodeStateAsUpdateV2(fast)).toEqual(Y.encodeStateAsUpdateV2(full)); // 两路等价
});
```

### §13.4.5 配对握手（SAS / X25519 ECDH）

```ts
// test/sync/pairing.test.ts —— 04-sync §3.3 带外 SAS + X25519
describe('多设备配对握手', () => {
  it('正常配对：双方 SAS 相等 → B 安全拿到 Gk → 名册新增 B 且经 A 签名', async () => {
    const a = makeDeviceWithGroup();      // 已有 Gk
    const b = makeFreshDevice();          // 待入组
    const ch = new InProcessSasChannel(); // 模拟带外信道（实际是 relay 中转 or 二维码）

    const [rA, rB] = await Promise.all([a.pairAsExisting(ch), b.pairAsNew(ch)]);
    expect(rA.sas).toEqual(rB.sas);                       // SAS 一致（无 MITM）
    expect(rB.groupKey).toEqual(a.groupKey);              // B 拿到同一个 Gk
    expect(verifyRosterSig(rB.rosterEntry, a.signPub)).toBe(true); // 名册条目由 A 签名（S3：不靠 relay 当权威）
  });

  it('MITM：中间人替换公钥 → 两端 SAS 不等 → 用户应被引导拒绝', async () => {
    const a = makeDeviceWithGroup(), b = makeFreshDevice();
    const ch = new MitmSasChannel();      // 篡改 a_pk/b_pk
    const [rA, rB] = await Promise.all([a.pairAsExisting(ch), b.pairAsNew(ch)]);
    expect(rA.sas).not.toEqual(rB.sas);   // SAS 暴露篡改（唯一 MITM 闸，04-sync §3.3）
  });

  it('Gk 明文绝不经信道：信道载荷里搜不到 Gk 字节', async () => {
    const a = makeDeviceWithGroup(), b = makeFreshDevice();
    const ch = new RecordingSasChannel(); // 记录所有经过的字节
    await Promise.all([a.pairAsExisting(ch), b.pairAsNew(ch)]);
    expect(containsBytes(ch.transcript, a.groupKey)).toBe(false);  // Gk 只以 wrapKey 加密后传输
  });
});
```

---

## §13.5 本地存储 / at-rest

Rust 侧、真 SQLCipher 文件 + keychain（CI 注入或模拟）。验证 06-local-storage 的全部不变量：无 key 打不开、DEK 存取、Argon2id 口令派生、.snbk 往返、WAL 崩溃恢复，以及 `doc_store` 字节进出无损 / compaction 等价。

### §13.5.1 SQLCipher 无 key 打不开 / 错 key 打不开

```rust
// src-tauri/tests/at_rest.rs
#[test]
fn sqlcipher_db_is_unreadable_without_key() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("store.db");
    {
        let kek = random_kek();
        let mut store = Store::create(&path, &kek).unwrap();   // PRAGMA key = HKDF(KEK,"sqlcipher")
        store.persist_update("note-1", &sample_update(), 42).unwrap();
    }
    // 1) 无 key：标准 rusqlite 打开应在第一次读时报 "file is not a database"
    let plain = rusqlite::Connection::open(&path).unwrap();
    assert!(plain.prepare("SELECT count(*) FROM doc_updates").is_err());

    // 2) 错 key：用另一把 KEK 派生的 db_key 解，应失败（HMAC 校验不过）
    let wrong = Store::open(&path, &random_kek());
    assert!(wrong.is_err());

    // 3) 正确 key：能读回
    // ...（用原 kek 重开，count == 1）
}

#[test]
fn ciphertext_on_disk_contains_no_plaintext_marker() {
    // I-明文不落盘：写入含已知 marker 的正文后，磁盘 store.db 原始字节中搜不到 marker
    let dir = tempdir().unwrap();
    let path = dir.path().join("store.db");
    let kek = random_kek();
    let mut store = Store::create(&path, &kek).unwrap();
    store.index_fts("n1", "MAGIC_TITLE_7Z9", "MAGIC_BODY_7Z9").unwrap();
    drop(store);
    let raw = std::fs::read(&path).unwrap();
    assert!(!contains_subslice(&raw, b"MAGIC_BODY_7Z9"));   // FTS 索引也在加密库内，磁盘无明文
}
```

### §13.5.2 DEK 存取 keychain + Argon2id 口令派生

```rust
#[test]
fn dek_roundtrips_through_keychain() {
    // CI 用 keyring crate 的真后端（macOS Keychain / Win Credential Manager）；
    // headless CI 无 keychain 时用 #[ignore]，本地/带凭据 runner 跑。
    let dek = random_dek();
    keychain_store_dek("stickynote-test", &dek).unwrap();
    let got = keychain_load_dek("stickynote-test").unwrap();
    assert_eq!(dek, got);
    keychain_delete_dek("stickynote-test").unwrap();
    assert!(keychain_load_dek("stickynote-test").is_err());
}

#[test]
fn unlock_via_password_when_dek_absent() {
    // 06-local-storage §4：KEK 双封装。DEK 被清后，口令路径仍能解 KEK。
    let kek = random_kek();
    let kek_file = wrap_kek(&kek, Some("correct horse battery"), &dek_for_test());
    // 模拟 keychain 被清空：只走 wrap_by_pw（Argon2id m=64MiB,t=3,p=1）
    let recovered = unwrap_kek_with_password(&kek_file, "correct horse battery").unwrap();
    assert_eq!(recovered, kek);
    // 错口令必失败
    assert!(unwrap_kek_with_password(&kek_file, "wrong").is_err());
}

proptest! {
    // Argon2id 派生确定性 + salt 隔离
    #[test]
    fn argon2id_kek_wrap_is_deterministic(pw in "[ -~]{4,40}", salt in any::<[u8;16]>()) {
        let k1 = argon2id_kek_wrap_key(&pw, &salt);
        let k2 = argon2id_kek_wrap_key(&pw, &salt);
        prop_assert_eq!(k1, k2);
    }
}
```

### §13.5.3 doc_store 字节往返 + compaction 等价（I-Rust 不解析）

```rust
#[test]
fn persist_then_load_returns_identical_bytes() {
    let (mut store, _g) = test_store();
    let updates: Vec<Vec<u8>> = (0..5).map(|i| make_update_bytes(i)).collect();
    for u in &updates { store.persist_update("note-x", u, u.len() as u32).unwrap(); }

    let loaded = store.load_doc("note-x").unwrap();   // 段密文 → 解密 → Yjs 字节
    // I1：Rust 没解析过内容，进出字节序列必须一致（顺序保持）
    assert_eq!(loaded, updates);
}

#[test]
fn compaction_preserves_document_state() {
    // compaction 把多段增量压成一个 snapshot 段；压实前后"回灌得到的 Y.Doc 状态"必须等价。
    // 字节合并语义在 JS（Y.mergeUpdates），故此测试跨 Rust 存储 + JS 校验：
    //   1. Rust: 写入 N 段、触发 compaction、读回 compacted 段
    //   2. 把 [compacted] 与 [原始 N 段] 各自交给 JS applyUpdate
    //   3. 断言两个 Y.Doc 的 encodeStateAsUpdateV2 相等
    // （用 node sidecar 或 napi 桥执行 JS 端断言；CI 中作为集成 case）
    let (mut store, _g) = test_store();
    let raw: Vec<Vec<u8>> = (0..250).map(make_update_bytes).collect(); // 越过段数阈值 200
    for u in &raw { store.persist_update("note-c", u, u.len() as u32).unwrap(); }
    store.maybe_compact("note-c").unwrap();
    let compacted = store.load_doc("note-c").unwrap();
    assert!(compacted.len() < raw.len());                       // 确实压实了
    assert_yjs_states_equal(&raw, &compacted);                  // JS 端校验状态等价
}
```

### §13.5.4 .snbk 加密导出 / 导入往返

```rust
#[test]
fn snbk_export_import_roundtrip_with_password() {
    // 06-local-storage §6.1：.snbk 是密文搬运，跨机依赖口令封装（DEK 不出 keychain）
    let (store, dir) = seeded_store_with_notes(3);
    let snbk = dir.path().join("backup.snbk");
    store.export_snbk(&snbk, Some("backup-pw")).unwrap();

    // 模拟换机：新机无原 DEK，只能走口令路径导入
    let new_dir = tempdir().unwrap();
    let restored = Store::import_snbk(&snbk, "backup-pw", new_dir.path()).unwrap();
    assert_eq!(restored.note_count(), 3);
    assert_eq!(restored.load_doc("note-0").unwrap(), store_original_bytes("note-0"));

    // 错口令导入失败
    assert!(Store::import_snbk(&snbk, "wrong-pw", tempdir().unwrap().path()).is_err());
}
```

### §13.5.5 崩溃恢复（WAL）

```rust
#[test]
fn wal_crash_recovery_no_partial_write() {
    // 模拟"写入事务进行中进程被杀"：WAL 应保证要么完整提交要么完全回滚，库不损坏。
    let (path, kek) = fresh_db();
    {
        let mut store = Store::open(&path, &kek).unwrap();
        store.persist_update("n1", &make_update_bytes(0), 10).unwrap(); // 已提交
        // 开一个未提交事务后"崩溃"（直接 drop 连接，不 commit）
        simulate_uncommitted_then_kill(&mut store, "n1");
    }
    // 重开：已提交的在、未提交的不在、库可正常打开（SQLCipher + WAL 自愈）
    let store = Store::open(&path, &kek).unwrap();
    assert_eq!(store.seq_count("n1"), 1);            // 只有那条已提交
    assert!(store.integrity_check().unwrap());       // PRAGMA integrity_check = ok
}
```

> at-rest 测试的平台矩阵注意：keychain 后端在 macOS / Windows 行为不同（§13.9 双平台 matrix）；`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`（macOS）与 DPAPI/Credential Manager（Windows）各自的"仅本机、不上云"语义需各跑一遍。SQLCipher 在 Windows MSVC/cargo-xwin 的链接是已知最大未验证假设（06-local-storage openIssue 1），CI 必须在真 Windows runner 上让 §13.5 全套通过，否则视为构建未就绪。

---

## §13.6 前端编辑器组件

jsdom 下用 vitest 测 Tiptap 扩展与 PM↔Yjs 绑定。重点不是"渲染像素对不对"（那归 E2E），而是**命令语义、schema 锁定、双向绑定无损**。

### §13.6.1 Tiptap 扩展与工具栏命令

```ts
// test/editor/commands.test.ts (vitest, environment: 'jsdom')
import { Editor } from '@tiptap/core';
import { buildExtensions } from '../../src/editor/extensions';   // 锁定的 schema 节点集
import { describe, expect, it } from 'vitest';

function mkEditor(content?: object) {
  return new Editor({ extensions: buildExtensions(), content });
}

describe('Tiptap 扩展 / 工具栏命令', () => {
  it('schema 锁定：节点集 = 03-data-model §2.2 约定（防漏配/误删）', () => {
    const ed = mkEditor();
    const nodes = Object.keys(ed.schema.nodes);
    expect(nodes).toEqual(expect.arrayContaining([
      'doc', 'paragraph', 'heading', 'bulletList', 'orderedList', 'listItem',
      'taskList', 'taskItem', 'image', 'file', 'codeBlock', 'horizontalRule', 'text',
    ]));
    const marks = Object.keys(ed.schema.marks);
    expect(marks).toEqual(expect.arrayContaining(['bold', 'italic', 'underline', 'strike', 'code', 'link', 'highlight']));
  });

  it('toggleBold / toggleTaskList / setHeading 命令产出预期 PM 结构', () => {
    const ed = mkEditor();
    ed.commands.setContent('<p>hello</p>');
    ed.commands.selectAll();
    ed.commands.toggleBold();
    expect(ed.getHTML()).toContain('<strong>');

    ed.commands.toggleTaskList();
    expect(ed.getJSON()).toMatchObject({ content: [{ type: 'taskList' }] });

    ed.commands.setNode('heading', { level: 2 });
    // taskList 内不能直接变 heading（schema 约束）→ 命令应无效而非崩溃
  });

  it('image node 的 src 永远是 stickynote-blob://，绝不内嵌 data-URL（D3 红线）', () => {
    const ed = mkEditor();
    ed.commands.setImage({ src: 'stickynote-blob://b7c3e1', blobId: 'b7c3e1', mime: 'image/png' });
    const img = findNode(ed.getJSON(), 'image');
    expect(img.attrs.src).toMatch(/^stickynote-blob:\/\//);
    expect(img.attrs.src).not.toMatch(/^data:/);   // 防回归到 base64 内嵌
  });
});
```

### §13.6.2 ProseMirror JSON ↔ Y.XmlFragment 绑定（y-prosemirror）

```ts
// test/editor/binding.test.ts
import * as Y from 'yjs';
import { ySyncPlugin, prosemirrorToYDoc, yDocToProsemirrorJSON } from 'y-prosemirror';

describe('PM JSON ↔ Y.XmlFragment 双向绑定无损', () => {
  it('PM JSON → Y.Doc → PM JSON 往返结构等价', () => {
    const pmJson = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: '买菜清单' }] },
        { type: 'taskList', content: [
          { type: 'taskItem', attrs: { checked: true }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '鸡蛋' }] }] },
        ]},
        { type: 'paragraph', content: [{ type: 'text', text: '重要', marks: [{ type: 'bold' }] }] },
      ],
    };
    const ydoc = prosemirrorToYDoc(pmSchema.nodeFromJSON(pmJson), 'content');
    const back = yDocToProsemirrorJSON(ydoc, 'content');
    expect(back).toEqual(pmJson);   // 结构、attrs、marks 全保真
  });

  it('编辑器命令产生的 Yjs update 能在另一个绑定的 doc 上重建出相同 PM 文档', () => {
    // 模拟"同 docId 两个便利贴窗口"：两个 EditorState 绑同一逻辑 doc 的两个副本
    const { editorA, docA } = mkBoundEditor('note-1');
    const { editorB, docB } = mkBoundEditor('note-1');
    editorA.commands.insertContent('<p>从 A 写</p>');
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));      // A 的改动同步到 B
    expect(editorB.getJSON()).toEqual(editorA.getJSON());  // B 窗口渲染出相同文档
  });
});
```

> 编辑器组件测试与 §13.2 的接口：§13.2 的随机并发收敛若想测"经真实命令的路径"，就用本节的 `mkBoundEditor` 替换手搓 `applyEdit`——两端各绑一个 Editor、跑随机命令、互相 `applyUpdate`、断言收敛 + JSON 相等。组合后即"真实 Tiptap 命令 × 随机并发 × 字节收敛"，是 D1 正确性的最强证据。

---

## §13.7 端到端（Playwright）

两个**真实 Tauri build**对一台**真 relay**，用 `tauri-driver`（WebDriver 后端）+ `@playwright/test`。E2E 数量少、慢、最真，只覆盖关键用户路径，不重复下层已覆盖的逻辑。

### 关键路径脚本

```ts
// e2e/two-clients.spec.ts
import { test, expect } from '@playwright/test';
import { launchTauri, startRelay, pairDevices } from './harness';

test('冷启动 → 热键记便签 → 贴图 → 第二端配对 → 勾选两端一致', async () => {
  const relay = await startRelay();                  // 真 relay 进程（含 blob 暂存端点）
  const A = await launchTauri({ relay, profile: 'A-fresh' });

  // 1) 冷启动：菜单栏/托盘图标在，无便签
  await expect(A.tray()).toBeVisible();

  // 2) 全局热键唤起记便签
  await A.pressGlobalHotkey('CommandOrControl+Shift+N');
  await A.editor().type('周末待办');
  await A.editor().pressEnter();
  await A.toolbar().click('taskList');
  await A.editor().type('买牛奶');

  // 3) 贴图（走 blob：加密上传 relay，doc 内只存 stickynote-blob:// 引用）
  await A.pasteImage('fixtures/cat.png');
  await expect(A.editor().image()).toHaveAttribute('src', /^stickynote-blob:\/\//);

  // 4) 第二端配对：B 启动，扫 A 的 SAS（二维码/数字串），比对一致后入组
  const B = await launchTauri({ relay, profile: 'B-fresh' });
  const sas = await A.showPairingCode();
  await B.enterPairingCode(sas);
  await pairDevices(A, B);                            // 断言两端 SAS 相等后确认

  // 5) B 同步到该便签，且图片能解密渲染（blob 从 relay 拉回本地解密）
  await B.openNote('周末待办');
  await expect(B.editor().image()).toBeVisible();

  // 6) 勾选框两端一致：A 勾"买牛奶"，B 端在 settle 后看到勾上
  await A.editor().clickTaskCheckbox('买牛奶');
  await expect(B.editor().taskItem('买牛奶')).toBeChecked();

  // 7) 反向：B 改文字，A 看到（双向收敛）
  await B.editor().type(' 和面包');
  await expect(A.editor()).toContainText('买牛奶 和面包');
});
```

> E2E 范围纪律：只测"跨进程 + 真 webview + 真 relay + 真 keychain"才暴露的问题（热键、托盘、自定义协议 handler 渲染解密图片、配对 UI、两真实端收敛）。CRDT 算法正确性、加密正确性已在 §13.2/§13.3 用成百上千个属性 case 覆盖，E2E **不**重复跑随机并发——它只确认"接好了、真能跑通一条"。

---

## §13.8 性能基准

性能是 D2 懒加载与 secsync Snapshot 模型的兑现条件。基准不进 PR 阻塞门禁（避免 flaky），但作为**回归看板**跟踪，并对几个硬阈值设软警戒线。阈值标注"占位待 profiling"的，必须在真机 profiling 后回填。

### §13.8.1 长便签加载耗时

```ts
// bench/load-long-note.bench.ts (vitest bench)
import { bench, describe } from 'vitest';

describe('长便签加载', () => {
  for (const ops of [100, 1000, 3000, 8000]) {
    bench(`回灌 ${ops} 个 op 的便签`, () => {
      const updates = synthesizeUpdates(ops);
      const doc = new Y.Doc({ guid: 'bench' });
      updates.forEach(u => Y.applyUpdateV2(doc, u));     // 模拟 Rust 回灌后 webview applyUpdate
    });

    bench(`从 [snapshot + 增量] 加载 ${ops} op（应显著快于全 replay）`, () => {
      const { snapshot, tail } = synthesizeSnapshotPlusTail(ops);
      const doc = new Y.Doc({ guid: 'bench' });
      Y.applyUpdateV2(doc, snapshot);
      tail.forEach(u => Y.applyUpdateV2(doc, u));
    });
  }
});
```

软警戒：`从 snapshot 加载 3000 op` 应明显快于 `全 replay 3000 op`（验证 Snapshot 优化真有效）。绝对耗时阈值待真机 profiling 回填。

### §13.8.2 Snapshot 阈值校准（占位 300/150 待 profiling）

```ts
describe('Snapshot 阈值经济性', () => {
  // 04-sync §1.3：note=300、index=150 是占位常量，需 profiling 确认是带宽/CPU 甜点
  bench('note doc 在阈值 300 下：单 snapshot 重算 + 网络字节', () => {
    measureSnapshotCost({ kind: 'note', threshold: 300 });
  });
  bench('index doc 在阈值 150 下：单 snapshot 重算 + 回放耗时', () => {
    measureSnapshotCost({ kind: 'index', threshold: 150 });
  });
});
```

> 校准方法：扫 threshold ∈ {100, 150, 200, 300, 500}，对每个测"重快照频率 × 单快照成本"vs"回放历史成本"的总开销曲线，取谷底回填到 `SNAPSHOT_THRESHOLD` 常量。在此之前 300/150 是合理默认，不提前优化（对照 04-sync §1.3 的"别做自适应启发式"）。

### §13.8.3 compaction 不阻塞编辑

```ts
it('compaction 期间编辑器主线程不卡顿（compaction 跑在 worker，06-local-storage §3.1）', async () => {
  const ed = mkBoundEditor('note-big');
  fillWithOps(ed, 250);                       // 越过段数阈值 200
  const before = performance.now();
  const compactionPromise = triggerCompactionInWorker('note-big');
  // compaction 进行中持续敲字，测主线程每帧响应延迟
  const inputLatencies: number[] = [];
  for (let i = 0; i < 50; i++) inputLatencies.push(await typeOneCharAndMeasure(ed));
  await compactionPromise;
  // 主线程输入延迟 P95 不应被 compaction 显著抬高（worker 隔离生效）
  expect(p95(inputLatencies)).toBeLessThan(INPUT_LATENCY_BUDGET_MS); // 预算待 profiling 回填
});
```

> 这条直接验证 06-local-storage openIssue 4（"compaction 跑 webview worker 是否影响编辑流畅度"）。若 P95 超预算 → 拆 update 区间增量压实或移独立 Web Worker。

### §13.8.4 Rust 侧 at-rest 吞吐（criterion）

```rust
// benches/at_rest.rs (criterion)
fn bench_persist_update(c: &mut Criterion) {
    c.bench_function("persist_update 1KB (AEAD seal + SQLCipher insert)", |b| {
        let (mut store, _g) = test_store();
        let u = vec![0u8; 1024];
        b.iter(|| store.persist_update("n", black_box(&u), 1024).unwrap());
    });
}
```

---

## §13.9 CI 测试门禁

呼应第 9 章（gating）。CI 用 **双平台 matrix（macOS + Windows）** —— stickynote 是双平台桌面 app，任何只在单平台验证的东西都不算验证（SQLCipher 链接、keychain 后端、自定义协议在两侧各有坑）。

### §13.9.1 Job 拓扑

```yaml
# .github/workflows/ci.yml （结构示意，落地以第 9 章为准）
jobs:
  unit-fast:                 # 必过门禁，最快，PR 每次跑
    strategy: { matrix: { os: [macos-latest, windows-latest] } }
    steps:
      - run: cargo test --lib            # Rust 单元 + proptest（§13.2 Rust 侧 / §13.3.4 / §13.5 纯函数）
      - run: npm run test:unit           # vitest 单元 + fast-check（§13.2 CRDT / §13.3 E2EE / §13.6 编辑器）

  integration:               # 必过门禁
    strategy: { matrix: { os: [macos-latest, windows-latest] } }
    steps:
      - run: cargo test --test at_rest   # §13.5 真 SQLCipher（含 Windows MSVC 链接验证）
      - run: npm run test:integration    # §13.4 multi-client + mock relay

  e2e:                       # 必过门禁（关键路径），可较慢
    strategy: { matrix: { os: [macos-latest, windows-latest] } }
    steps:
      - run: npm run test:e2e            # §13.7 Playwright + tauri-driver + 真 relay

  bench:                     # 非阻塞，看板回归，main 分支 + 定时跑
    steps:
      - run: npm run bench && cargo bench
```

### §13.9.2 合并门禁（必过才允许 merge）

| 门禁 | 内容 | 阻塞 merge？ |
|---|---|---|
| `unit-fast`（macOS + Windows） | 全部 Rust/前端单元 + 属性测试绿（含 **§13.2.3 Peritext 回归**、**§13.3.3 nonce 不变量**、**§13.3.4 密钥分离**） | **是** |
| `integration`（macOS + Windows） | §13.4 同步收敛/离线重连/Snapshot 等价/配对、§13.5 SQLCipher 无 key 打不开 / WAL 恢复 / .snbk 往返 | **是** |
| `e2e`（macOS + Windows） | §13.7 关键路径脚本通过 | **是** |
| lint / typecheck / `cargo clippy -D warnings` | 静态检查 | **是** |
| secret-hygiene 扫描 | 无硬编码密钥（密码学测试只用临时随机密钥，禁固定真密钥入库） | **是** |
| `bench` | 性能看板 | 否（非阻塞，仅记录 + 超阈告警） |

### §13.9.3 发布门禁（merge 之上，发版才查）

呼应第 9 章 release gating 与全局发版纪律：

- **双平台 E2E 全绿**，且 **Windows runner 上 §13.5 SQLCipher 全套通过**（消化 06-local-storage openIssue 1 —— 这是发版的硬前置，未验证不发版）。
- **关键回归 case 永不被跳过**：Peritext 重叠格式（§13.2.3）、Snapshot 等价（§13.4.4）、nonce 不变量（§13.3.3）、I-本地库可丢弃的"删库重配对重建"集成测试。CI 检测 `it.skip`/`#[ignore]` 命中这些标签名即 fail。
- **secsync pin 校验**：secsync 是 beta（04-sync openIssue 1），CI 校验 lockfile 锁到已 vendor 的具体 commit，防上游 force-push/停更悄悄改变同步行为；版本号一致性走 release-cut。
- **覆盖率底线**：CRDT 收敛、E2EE、KeyHierarchy 三个模块要求行覆盖 ≥ 90%（正确性命门，不容侥幸）；UI/工具栏等可较低。覆盖率为辅，**不变量测试存在性**（上面那批命名 case 必须在）为主。

---

## crossRefs（与其它章节的依赖）

- **第 3 章 数据模型 / CRDT schema（`03-data-model.md`）**：§13.2 的收敛/格式不丢/taskItem/index doc 测试直接验证其 §2.2 schema 节点集、§2.4 index doc Y.Map 并发语义、§3 墓碑约定；§13.6 的 schema 锁定测试是该章节点集的契约守卫；新增 block 类型时该章与 §13.6 的节点集断言同步更新。
- **第 4 章 同步与 E2EE（`04-sync-e2ee.md`）**：§13.3 验证其 §2 加密构造（XChaCha20-Poly1305 / ED25519 / AAD）；§13.4 验证 §1 Snapshot+Update、§3 SAS/X25519 配对、§5 离线重连无 LWW、§7 relay 只见密文；§13.9 的 secsync pin 校验消化其 openIssue 1。
- **第 6 章 本地存储 / at-rest（`06-local-storage.md`）**：§13.5 验证其 §2 schema、§3 doc_store 字节往返 + compaction、§4 密钥层级 + Argon2id、§5 FTS 不落明文、§6 .snbk/迁移；§13.8.3 直接消化其 openIssue 4（compaction 阻塞）；§13.9 发布门禁消化其 openIssue 1（SQLCipher × Windows MSVC）。
- **第 8 章（性能/容量，若存在）**：§13.8 的基准为其提供数据；Snapshot 阈值 300/150 的 profiling 回填结果回写第 8 章与 04-sync §1.3。
- **第 9 章 构建 / 发布 gating**：§13.9 的 job 拓扑与门禁清单是该章 CI gating 的测试侧落地；双平台 matrix、secsync pin、版本一致性（release-cut）与该章一致。

## openIssues（本章遗留待决）

1. **`tauri-driver` 在 Windows 的稳定性未验证**：§13.7 E2E 依赖 `tauri-driver`（WebDriver）。其 Windows（WebView2/Edge driver）链路成熟度需在真 runner 实测；若不稳，E2E 在 Windows 可能需降级为"半自动冒烟"，但 §13.5 的 Windows SQLCipher 仍必须全自动过。
2. **跨语言 compaction 等价断言的执行载体未定**：§13.5.3 的 compaction 状态等价需要"Rust 存储 + JS 字节合并语义"协同断言。用 node sidecar、napi 桥、还是把 compaction 全部留在 JS worker 由 Rust 仅做存储——需与第 6 章共同拍板执行形态，避免测试基础设施过重。
3. **属性测试的 case 数 vs CI 时长预算**：§13.2/§13.3 的 fast-check/proptest `numRuns` 越高越能逮住稀有并发 bug，但拖慢 PR 门禁。需定"PR 门禁用中等 numRuns（如 200）+ nightly 用高 numRuns（如 5000）+ 固定种子重放失败"的分层策略，并落地"失败种子归档"。
4. **keychain 在 headless CI 的可用性**：§13.5.2 的真 keychain 测试在无图形会话的 CI runner 可能不可用（macOS Keychain 需解锁的登录会话）。需决定用"带 GUI 会话的自托管 runner"还是"keychain 后端 mock + 真 keychain 仅本地/nightly 跑"，避免该类测试在 CI 长期 `#[ignore]` 形同虚设。
5. **E2E 真 relay 的 blob 暂存与 secsync-server 是否同进程**（继承 04-sync openIssue 3）：§13.7 需要 relay 同时提供文档房间 + blob 端点；二者同进程/同端口还是分离，影响 E2E harness 的 relay 启动方式，待 relay 章定。
6. **Snapshot 阈值 profiling 的真机环境**：§13.8.2 的 300/150 校准需在代表性硬件（低端 Windows 笔记本 + Apple Silicon）上测，CI 的 GitHub runner 性能不代表真用户机，校准数据来源需另定（自托管或人工真机跑一轮回填）。
