# 00 — 架构决策记录 (Architecture Decision Record)

> stickynote — macOS + Windows 富文本便签 app（菜单栏/托盘常驻 + 桌面便利贴）。
> 跨设备同步 = 自托管 VPS relay + 强制 E2EE。单人开发者，避免过度设计。
>
> 本文档是全项目的"宪法"：下游各章（外壳/编辑器/CRDT/同步/存储/打包）必须遵守此处拍板的全局分叉与次级决策。任何与本文档冲突的章节实现都视为 bug。
>
> 已锁定栈（不在本文档重新论证，只在其上做决策）：**Tauri 2** 外壳（macOS WKWebView / Windows WebView2）、**tauri-nspanel + ActivationPolicy::Accessory**（macOS 菜单栏）/ **tray + 无边框窗口**（Windows）、**Tiptap (ProseMirror)** 编辑器内核、**secsync** 作为 E2EE 同步胶水（XChaCha20-Poly1305-IETF AEAD + ED25519 签名，Snapshot+Update 模型，自带 tiptap-extension-y-awareness）。
>
> 引用的既定约束（来自用户已有 clipsync 项目，不复用代码、只复用结论）：无状态 Go WebSocket relay 只见密文、按 account 分房广播（含发送者）、X25519 配对握手、HKDF 派生子密钥、`stash add/chunk/del` 分块续传先例。**clipsync 的 HLC last-writer-wins 显式不可照搬**——便签是长生命周期文档，LWW 会丢并发编辑（Peritext/Kleppmann CSCW 2022 已证纯文本 CRDT 会让重叠格式标记错误合并）。

---

## 决策摘要表

| # | 分叉 | 选择 |
|---|---|---|
| D1 | CRDT 选型 | **Yjs**（webview 内运行，Rust 端仅持久化字节）|
| D2 | 便签数据模型粒度 | **每条便签一个独立 Yjs doc**（+ 一个轻量 index doc 管理便签清单元数据）|
| D3 | 图片/附件同步 | **content-addressed 加密 blob，CRDT 内只存引用**（relay 提供 blob 暂存）|
| D4 | at-rest 密钥层级 | **分层密钥**：per-device 解锁密钥（DEK）→ 解开本地 master key（KEK）→ 派生内容密钥；与传输层 E2EE group key 分离但同源于一次配对 |
| S1 | note 唯一 ID | UUIDv7（时间有序）作 Document ID，对 relay 可见、不含明文 |
| S2 | folder / tag 模型 | tag 优先（多对多，存 index doc），folder 作为单层"特殊 tag"；不做嵌套树 |
| S3 | device 身份与配对 | ED25519 设备身份 + 带外配对码（SAS/数字串）走 X25519 ECDH 建 group key，复用 clipsync 握手范式 |
| S4 | 同步抽象层 | 自定义 `SyncProvider` trait/接口隔离 secsync，便于日后替换 |
| S5 | 本地持久化形态 | SQLite（单文件）存每个 doc 的 Yjs update 字节流 + index doc + blob 元数据；DB 文件用 OS keychain 保护的 key 加密 |

---

## 背景：四个分叉互相耦合，必须一起拍

这四个分叉不是独立的。CRDT 选型（D1）决定持久化在哪一侧（Rust vs webview），从而牵动 at-rest 密钥怎么落（D4）；数据模型粒度（D2）决定 Document ID 怎么映射到 relay 的房间与 secsync 的 snapshot 单元；附件方案（D3）决定 relay 除了 WS 中转外要不要承担 blob 暂存。因此本文档先定 **D1（CRDT）**——它是地基——再依次推导其余三个。

---

## D1 — CRDT 选型：Yjs（webview 内运行）

> ### 🔬 D1-FINDING（2026-06-19 S-0 实测，`packages/core` 已验证）
>
> S-0 纯 TS 收敛测试（`packages/core/test/convergence.test.ts`）跑通，对 D1 给出三个实测布尔：
> - ✅ **收敛性成立**：随机并发编辑序列（200 runs property test）+ index doc 并发增删/墓碑，所有副本**最终收敛**（observable `toDelta` + state vector 一致），重投递幂等。**无分叉、无数据损坏**——D1/D2 正确性地基锁住。
> - ✅ **taskItem 勾选并发** 确定性收敛（U3 命门）。
> - ⚠️ **已证实 Yjs 富文本格式合并是 LOSSY（已知限制）**：并发"加粗 The fox"/"加粗 fox jumped"合并后，**只保住 A 的 [0,7)，B 的非重叠延伸"jumped"丢失加粗**（重叠的"fox"仍在）。这是 Peritext 论文证实的纯文本 CRDT 不正确性。已用 `it.fails` 钉成 **TRIPWIRE**（Yjs 若修复会变红逼我们重估）。
>
> **结论（不推翻 D1）**：单人 app 下"两台设备同时对同一文本段落并发改格式"极罕见，且**收敛本身成立（不损坏）**，故接受此限制。**升级为 D1-openIssue**：若未来重叠格式正确性变重要 → 在 CRDT seam（`SyncProvider`/编辑器绑定）后换 **Loro / crdt-richtext**（Peritext-correct），栈其余不动。
>
> **附带工程发现**：byte 级 `encodeStateAsUpdateV2` 相等**不是**可靠的 Yjs 收敛判据（并发格式下两个逻辑收敛的 doc 可能编码出不同字节）→ 测试一律用 `toDelta` + state vector 作收敛 oracle。索引 doc 1000 便签实测 encoded=166KB / reload+list=34ms（远低于 M5"秒开"300ms 预算，P2-3 解除）。

### 背景

secsync 两者皆支持（Yjs 与 Automerge）。真正的分叉是**在 Tauri 这种"Rust 外壳 + webview 前端"的架构下，CRDT doc 应该活在哪一侧**：

- **Yjs**：纯 JS，天然活在 webview。Tiptap 的协同绑定（`y-prosemirror`）、secsync 的 `tiptap-extension-y-awareness` 都是为 Yjs-in-JS 设计的一等公民。Rust 端只看到不透明的 update 字节（`Uint8Array`）。
- **Automerge**：有 `automerge-rs`，理论上可把 doc 跑在 Rust 端，离编辑器一层。但 Tiptap 没有官方 Automerge 绑定（社区方案不成熟），block 并发正确性是后补的，Rust↔webview 之间要自己搭文档桥。

### 选择

**Yjs**，doc 活在 webview。Rust 端只负责：(a) 把 Yjs update 字节做 at-rest 加密后持久化进 SQLite；(b) 把字节交给/收回 secsync 客户端；(c) 不解析 CRDT 内部结构。

### 理由

1. **与已锁定栈零摩擦**。Tiptap = ProseMirror，`y-prosemirror` 是官方一等绑定，secsync 自带 `tiptap-extension-y-awareness`。选 Yjs 意味着编辑器/CRDT/光标 awareness/E2EE 同步是一条预接好的链。选 Automerge 要给 Tiptap 自己写绑定 + 验证 block 并发——这是一个单人开发者养不起的额外子项目。
2. **block 并发正确性已被 Yjs 的 XML 树原生覆盖**。便签需要 block 结构（标题/清单/勾选框）。Yjs 的 `Y.XmlFragment` 直接是树，block 是一等公民。Peritext 论文指出的"纯文本 CRDT 让重叠 inline 格式错误合并"问题，在 Yjs+ProseMirror 的成熟绑定里已被工程化处理（marks 落在 ProseMirror schema 上，由 `y-prosemirror` 做映射），实战验证远多于任何 Automerge+block 组合。
3. **"Rust 端跑 Automerge"的理论优势在本架构下兑现不了**。Automerge-in-Rust 的卖点是"离 webview 持久化、原生 at-rest"。但只要编辑器在 webview（已锁定 Tiptap），文档的真值源就必须在 webview；让 Rust 端也持有一份 Automerge doc 等于维护双份真值 + 一座文档桥，复杂度爆炸。Yjs 把真值留在 webview、Rust 只存字节，反而更干净。

### 被放弃方案（Automerge）的代价

- 失去"doc 可在 Rust 端原生持久化、不依赖 webview"的能力。**缓解**：D5 让 Rust 端持久化 Yjs 的 update 字节流（不透明 blob），at-rest 加密照样在 Rust 端做，不需要理解 CRDT 内部。我们要的是"加密落盘"，不是"Rust 理解文档"——Yjs 字节流完全够。
- 失去 automerge 的"富历史/分支"语义。**评估**：便签不需要 git 式分支历史；Yjs 也有 snapshot/undo。代价可接受。

### 对各章的约束

- **编辑器章**：用 `y-prosemirror` 绑定 Tiptap ↔ `Y.XmlFragment`；勾选框/清单/标题用 Tiptap 标准节点，落在 ProseMirror schema。
- **CRDT/同步章**：每个 note 一个 `Y.Doc`（见 D2）；通过 `Y.encodeStateAsUpdate` / `Y.applyUpdate` 在 webview 与 Rust 之间传字节。
- **存储章**：Rust 持久化的是 Yjs update 字节（append-only update log 或周期性 state vector + compaction），不解析内容。

---

## D2 — 便签数据模型粒度：每条便签一个独立 Yjs doc + 一个 index doc

### 背景

- **每条便签一个独立 CRDT doc**：利于按便签同步、权限/泄露隔离、懒加载（只打开正在看的便签）。代价是要单独管理"便签清单"这层元数据，配对/同步逻辑要按 doc 多路复用。
- **单个大 doc 装所有便签**：实现简单（一个 doc、一个 snapshot）。代价是同步粒度粗（动一条便签整库重传/重放）、元数据集中暴露、长期增长后单 doc 回放成本上升、无法做按便签的懒加载或将来分享单条。

### 选择

**每条便签一个独立 Yjs doc**（Document ID = 该 note 的 UUIDv7，见 S1）。外加**一个轻量 `index` doc**（也是 Yjs doc，固定/特殊 Document ID），只装"便签清单"的元数据：note id 列表、标题摘要、tag 关联、folder、排序、置顶、便利贴窗口位置/颜色、软删除墓碑。**正文不进 index doc**。

### 理由

1. **同步粒度对长生命周期文档至关重要**。改一条便签的一个字，只产生那条 note doc 的一个小 update，relay 只在该 Document ID 的房间广播。单大 doc 会让"任一便签的任一改动"都搅动整库的 snapshot/update 链，与 secsync 的 Snapshot+Update 性能模型相悖。
2. **懒加载 = 启动快 + 便利贴窗口轻**。菜单栏点开 → 先只同步/解密 index doc 渲染清单；用户打开某便签时才拉该 note doc。便利贴是"很多个小窗口常驻桌面"的形态，按 doc 懒加载是这个形态的刚需。
3. **泄露/权限隔离面更小**，且为未来"分享单条便签"留门（每条是独立 Document ID + 独立内容密钥，天然可单独授权）。
4. **index doc 也是 CRDT** → 两台设备并发新建/删除/打标便签不会互相覆盖（这正是 clipsync LWW 会丢的那类并发，必须用 CRDT 合并）。

### 被放弃方案（单大 doc）的代价

- 放弃了"一个 doc、一套配对、最简实现"的诱惑。**评估**：多 doc 带来的复杂度被 D4 的密钥层级 + S4 的同步抽象层吸收（每个 doc 拿同一 group key 派生 per-doc 子密钥，配对只做一次）。对单人开发者，多 doc 的增量复杂度主要在"index doc 维护 + 按 doc 路由"，是有界的、值得的。
- 单大 doc 的"所有便签一起原子快照"能力丢失。**评估**：便签不需要跨便签事务，无损失。

### 对各章的约束

- **存储章**：SQLite 一行一 doc（`docs(doc_id, kind['note'|'index'], encrypted_update_blob, state_vector, updated_at, tombstone)`）。
- **同步章**：relay 房间 = Document ID 粒度（不是 account 粒度）。一个 account/group 下有 N 个 note 房间 + 1 个 index 房间。secsync 每个 doc 独立跑 snapshot/update 流。
- **元数据暴露**：relay 能看到 Document ID 列表与各 doc 的活跃度（这是 secsync"relay 不隐藏元数据"的既定事实），必须纳入威胁模型（见风险登记册）。**正文标题等敏感串绝不进 Document ID**——ID 用随机 UUIDv7（S1）。
- **index doc 的内容（标题摘要/tag）本身是机密**，照样 E2EE，relay 只见密文；relay 看得到的仅是"有这么个 index doc 在动"。

---

## D3 — 图片/附件：content-addressed 加密 blob，CRDT 内只存引用

> ### ⚠️ D3-AMENDED（2026-06-19 两方评审修正 — 覆盖下文 convergent-encryption 部分）
>
> **两方评审（Codex + Claude architecture-critic）一致判定原 D3 的 blob 密钥派生不可实现**：原文写 `Kblob = HKDF(Gk, plainHash)` 且 `plainHash` 不出本机 → 第二台设备只拿到 `blobId` + 密文，**无法派生 Kblob，图片永远解不开**；并且第 8 章/§4.2 还残留自相矛盾的 `Kblob = HKDF(Gk, blobId)`。这是一个会让"贴图同步"在第二台设备上彻底坏掉的真 bug，必须在编码 blob 模型前修。
>
> **修订后的 canonical 设计（random blob envelope，MVP 采纳）**：
> - 每个 blob 加密时**随机生成 `blobKey`(32B) + `nonce`(24B)**：`ciphertext = XChaCha20-Poly1305(blobKey, nonce, plaintext)`。
> - `blobId = BLAKE2b-256(ciphertext)`（仍是 content-addressed 不可变，relay 仍只见密文 + blobId）。
> - 把解密材料 `{ blobId, blobKey, nonce, mime, size, w, h }` 存进 **note doc 的 image 节点 metadata**——note doc 本身经 secsync E2EE 同步，所以 blobKey 随便签密文走，第二台设备拿到 note doc 即可解密图片。**relay 永远看不到 blobKey**。
> - **放弃**"跨设备对同一张图字节级去重"（convergent/deterministic encryption）。收益对单人多设备极小，代价是引入全项目唯一的"确定性 nonce"密码学特例（§8.6）。删掉它 → 没有确定性 nonce、没有循环依赖、没有"解密材料缺失"。
> - 组内去重（可选，later）：在 index/note doc 维护 `plaintextHash → blobId` manifest，同一设备第二次贴同图时查表复用引用、不重新加密；不依赖跨设备确定性。
>
> **被本修订覆盖的原文**：下文「理由 2（content-addressed = 天然去重）」中的"去重"部分降级为组内可选；「理由 4」与「对各章的约束·加密章」里 `per-blob key 从 group key 派生 / blobId=hash(ciphertext)` 改为上述 random envelope；BUILD_PLAN §3.4 / §8.x / §4.2 中所有 `Kblob = HKDF(Gk, ...)` 写法以本块为准作废。`@stickynote/core` 的实现以本修订为准。

### 背景

- **CRDT 内嵌 base64**：实现最简，图片随便签的 update 一起 E2EE 同步。代价是把二进制塞进 CRDT，doc 体积爆炸，每次 update/snapshot 回放都拖着大 base64，违背 Yjs"小 op 流"假设，且 relay 的单条 WS 消息会变巨大。
- **单独 content-addressed 加密 blob + CRDT 内存引用**：图片加密后按内容寻址（hash）成独立 blob，上传到 relay 的 blob 暂存区，便签 doc 里只存 `{blobId, key 派生信息, mime, size, 宽高}`。代价是要实现 blob 上传/下载/暂存 + 引用计数/GC。

### 选择

**单独 content-addressed 加密 blob + CRDT 内只存引用**。relay 增加一个最小 blob 暂存能力（PUT/GET by blobId，只存密文，分块续传复用 clipsync `stash chunk` 范式）。

### 理由

1. **保住 Yjs 的性能假设**。便签 doc 必须维持"小文本 op 流"，否则 D2 的懒加载/快速同步全失效。把图片塞进 CRDT 会让每个 snapshot 都背着几 MB base64，长文档回放卡顿——这正是 secsync 的 Snapshot 模型想解决的问题，不能用 base64 再把它毁掉。
2. **content-addressed = 天然去重 + 不可变**。同一张图贴进多条便签只存一份；blob 不可变意味着不需要为 blob 跑 CRDT 合并（CRDT 只合并那条引用记录）。
3. **与既定 relay 约束自洽**。clipsync 的 relay 已有 `stash add/chunk/del` 分块续传先例 + 只见密文原则，blob 暂存是它的自然扩展，不引入新范式。
4. **E2EE 不打折**。blob 用 per-blob 内容密钥（从 group key 派生，见 D4）加密后再上传；relay 见到的 blobId = 密文的 hash（不是明文 hash，避免已知图片指纹攻击）。

### 被放弃方案（base64 内嵌）的代价

- 失去"零额外组件、图片纯随 CRDT 走"的极简。**评估**：极简的代价是性能债 + relay 巨消息，对一个"图片是一等功能"的便签 app 不可接受。blob 路径的实现成本（上传/下载/引用/GC）是一次性的、有界的。
- 需要处理 **blob 生命周期**（孤儿 GC、引用计数、relay 暂存配额）。**缓解**：引用计数放在 webview 端基于 CRDT 内容计算；relay 侧 blob 设 TTL + 客户端定期"keepalive 仍被引用的 blobId"，过期清理。GC 策略保守（宁可晚删不可错删）。

### 对各章的约束

- **数据模型**：便签 doc 内的图片节点 = ProseMirror image node，其 `src` 不是 data-URL，而是 `stickynote-blob://<blobId>`；webview 用自定义协议 handler（Tauri `register_uri_scheme_protocol`）从本地 blob 缓存解密后喂给 `<img>`。**绝不把解密后的图片写进可被 webview 缓存到磁盘的明文路径**。
- **relay 章**：新增 blob 端点（PUT/GET/分块），只存密文 + blobId，设 TTL + 引用 keepalive。
- **加密章**：per-blob key 从 group key 派生（D4/S3）；blobId = `hash(ciphertext)`。
- **离线**：本地先存 blob 明文缓存（受 at-rest 加密保护，见 D4/D5），联网后上传；引用先进 CRDT，图未上传完时 UI 显示占位。

---

## D4 — at-rest 静态加密密钥层级：分层密钥

### 背景

- **与传输层 E2EE 同一身份密钥**：本地 SQLite/blob 的 at-rest 加密直接用同步 group key。实现最简。代价是密钥职责耦合——换设备/轮换/锁屏/单设备撤销都牵一发动全身，且 group key 一旦泄露同时丢传输与静态两层。
- **分层密钥**（per-device 解锁密钥 + 内容密钥）：本地有独立的密钥层级，与传输 group key 解耦。代价是密钥管理代码更多。

### 选择

**分层密钥**：

```
配对一次 → X25519 ECDH → Group Key (Gk)   ← 传输层 E2EE，secsync 用
                                              （每个 doc 用 HKDF(Gk, doc_id) 派生 per-doc 子密钥；
                                               每个 blob 用 HKDF(Gk, blob_ctx) 派生 per-blob 子密钥）

本地 at-rest（与传输解耦）：
  Device Encryption Key (DEK)   ← 存 OS keychain（macOS Keychain / Windows DPAPI 或 Credential Manager）
        │ 解开
        ▼
  Local Master Key (KEK)        ← 随机生成、per-install，加密存本地；用 DEK 解封
        │ 派生
        ▼
  内容密钥（SQLite DB key / blob 缓存 key） ← 用于 SQLCipher DB key 与本地 blob 明文缓存加密
```

`Gk`（传输）与 `KEK`（本地 at-rest）**分离**，但**同源于一次配对**（配对后各自落地，不互相导出）。

### 理由

1. **职责分离 = 单点泄露不双杀**。OS keychain 里的 DEK 泄露 → 攻击者能解本地库，但拿不到传输 group key 去顶替成一个同步设备（仍需配对）；group key 泄露（relay 侧不可能，因 relay 只见密文，但假设端点被攻）→ 不直接等于本地全盘明文。两层独立可独立轮换。
2. **OS keychain 托管 DEK = 不发明密码学**。单人开发者最大的风险是自己搓密钥派生/存储出错。把"设备级根密钥"交给 macOS Keychain / Windows DPAPI（OS 已绑用户登录态、可选生物识别/TouchID 解锁），是成熟、低自研风险的做法。KEK 用 DEK 封装存本地，避免每次都打 keychain。
3. **撤销/换机有干净边界**。丢设备 → 撤销该设备的同步授权（group 层），本地库随设备走；重装 → 重新配对拿 Gk、新生成本地 KEK。两层各管各的生命周期。
4. **与 secsync/clipsync 既定握手自洽**。group key 经 X25519 ECDH + HKDF 派生子密钥的范式，正是 clipsync `crypto.rs`（GroupKey→HKDF→子密钥）已验证的路子，直接沿用。

### 被放弃方案（同一身份密钥）的代价

- 放弃了"只有一把 key、最少代码"的极简。**评估**：省下的代码很少（HKDF 派生本就要写），换来的是密钥职责混淆——这是安全设计里典型的省小钱亏大钱。分层的增量代码主要是"DEK 存 keychain + KEK 封装"，几十行，值得。
- 分层有更多"密钥丢了怎么办"的状态。**缓解**：定义清楚的恢复矩阵——DEK 丢（keychain 清空）= 本地库不可解但可重配对重拉云端密文重建；KEK 丢 = 同上；Gk 丢 = 重配对。本地库始终是"可丢弃的缓存"，真值在云端密文 + 任一在线设备，降低密钥丢失的灾难性。

### 对各章的约束

- **存储章**：SQLite 用 SQLCipher，DB key = 从 KEK 派生；KEK 用 keychain 里的 DEK 封装存 `key.enc`。
- **加密章**：实现一个 `KeyHierarchy`：`unlock()`（打 keychain 拿 DEK→解 KEK）、`db_key()`、`per_doc_key(doc_id)`、`per_blob_key(ctx)`。传输 group key 与本地 KEK 走两套生命周期 API。
- **离线编辑后冲突合并 + 本地持久化**：离线编辑只动本地 Yjs doc（webview 内），Rust 端把每个 update 字节 at-rest 加密后 append 到 SQLite；联网后 secsync 拉缺失 update、Yjs CRDT 自动合并（无 LWW 丢数据）。**持久化形态见 D5**。
- **Rust 端如何 persist Yjs/Automerge doc**：Rust 不持有活的 CRDT，只持久化 **webview 发来的 update 字节**（`Y.encodeStateAsUpdate` 增量）。启动时 Rust 把该 doc 的所有 update 字节解密后回灌 webview，webview `Y.applyUpdate` 重建。Rust 永不解析 CRDT 结构——这是 D1 选 Yjs 后能成立的关键简化。

---

## 次级决策（牵动多章一致性）

### S1 — note 唯一 ID = UUIDv7（时间有序），作 Document ID

**背景**：Document ID 对 relay 可见（secsync 不隐藏元数据），所以 ID 既要全局唯一、可离线生成、又**绝不能含明文语义**。
**选择**：UUIDv7（毫秒时间戳前缀 + 随机），客户端离线生成，作为 note doc 的 Document ID，同时是 SQLite 主键。index doc 用一个固定派生 ID（如 `HKDF(Gk, "index")` 的稳定串）或保留常量 ID。
**理由**：UUIDv7 时间有序 → 便于按创建时间排序/分页、SQLite 索引局部性好；随机尾部保证不可枚举；离线可生成（多设备并发新建不撞）。**代价/约束**：时间前缀会向 relay 泄露"便签大致创建时刻"——可接受（已在威胁模型里承认 relay 见元数据）；若要更严可改 UUIDv4（牺牲排序局部性），默认不改。**对各章约束**：所有把 note 写入 relay 房间、secsync snapshot、SQLite 行的地方都以此 UUIDv7 为键。

### S2 — folder / tag 模型 = tag 优先（多对多），folder 作单层特殊 tag，不做嵌套树

**背景**：Apple Notes 有 folder；但嵌套 folder 树是 CRDT 合并的噩梦（并发移动子树会产生环/孤儿，需要专门的 move-tree CRDT 算法）。
**选择**：以 **tag（多对多标签）**为主组织方式，存在 index doc 里（note↔tag 关联 + tag 列表）。folder 作为"单层、互斥性可选的特殊 tag"实现，**不支持嵌套**。
**理由**：tag 是集合关系，CRDT 合并平凡（并发加同一 tag 幂等，加不同 tag 取并集，删 tag 用墓碑），完全避开嵌套移动的 CRDT 难题。单人开发者绕开 move-tree 算法是巨大的复杂度节省，且 tag 模型对"很多便签"的检索体验不输 folder。**代价**：放弃多级 folder 层级的视觉组织——多数便签用户用不到深层级；将来真要可在 tag 上叠"分组视图"。**对各章约束**：index doc schema 含 `tags: Y.Map`、`noteTags: Y.Map<noteId, Y.Array<tagId>>`；UI 章按 tag 过滤；删除走墓碑不真删。

### S3 — device 身份与配对 = ED25519 设备身份 + 带外 SAS 码 → X25519 ECDH 建 group key

**背景**：E2EE 系统的薄弱点几乎总在"首次配对/信任建立"。relay 不可信（只中转），所以配对的信任锚必须带外。
**选择**：每台设备生成 ED25519 长期身份密钥（签名用，对应 secsync 的 ED25519 签名身份）。新设备入组走**带外配对**：已有设备显示一个短码（SAS，数字串/二维码），新设备输入；双方用 X25519 ECDH 协商共享密钥并用 SAS 做认证（防中间人），由此封装/传递 group key（Gk）。复用 clipsync `crypto.rs` 的 X25519 配对握手范式。
**理由**：带外 SAS 把信任锚移出 relay，relay 即使恶意也无法静默加入新设备（看不到也改不了 SAS 比对）。ED25519 身份直接喂给 secsync 的签名层（每个 snapshot/update 签名 → 可验证是哪台授权设备产出，relay 伪造不了）。**代价**：用户首次配对要手动比对/输入短码（一次性摩擦）——这是 E2EE 的固有代价，可接受。**对各章约束**：同步章在 secsync 之上接 ED25519 身份；配对 UI 章实现 SAS 流；group 成员名册（设备列表）类似 clipsync 由可信端维护，但**成员变更需现有设备签名授权**，不让 relay 当权威（与 clipsync"relay 权威名册"在此处不同——便签的安全模型更严）。

### S4 — 同步抽象层 = 自定义 `SyncProvider` 接口隔离 secsync

**背景**：secsync 是 beta（单作者，~230 stars，生产成熟度未经第三方大规模验证）。锁定它但必须能换。
**选择**：定义一个最小 `SyncProvider` 接口，secsync 是其首个实现。接口面向"per-doc 同步"，不泄露 secsync 内部类型：

```ts
interface SyncProvider {
  // 打开一个文档的同步会话；ydoc 由调用方持有（Yjs in webview）
  openDoc(docId: string, ydoc: Y.Doc, keys: PerDocKeys, events: SyncEvents): DocSession
  // 上传/获取加密 blob（D3）
  putBlob(blobId: string, ciphertext: Uint8Array): Promise<void>
  getBlob(blobId: string): Promise<Uint8Array>
}
interface DocSession {
  close(): void
  status(): 'offline' | 'connecting' | 'online'
}
interface SyncEvents {
  onAwareness(states: AwarenessState[]): void
  onError(e: SyncError): void
}
```

**理由**：把"secsync 怎么把 Yjs update 切成 snapshot/update、怎么签名加密、怎么连 relay"全藏在实现后面。日后若 secsync 停更或出问题，可换成"自建 Yjs-on-VPS"（marklite 已有该经验）或别的方案，只重写一个 provider，编辑器/存储/UI 不动。**代价**：多一层接口的抽象成本（很薄）。**对各章约束**：除 provider 实现文件外，**任何章节代码都不得直接 import secsync 的类型**；blob 的 put/get 也走这层（便于 relay 实现替换）。

### S5 — 本地持久化形态 = SQLite 单文件（SQLCipher）存 Yjs update 字节 + index + blob 元数据

**背景**：已锁定栈说"SQLite（SQLCipher 候选）"，需定具体形态。
**选择**：单个 SQLite 文件（SQLCipher 整库加密，DB key 来自 D4 的 KEK 派生）。表：`docs(doc_id, kind, encrypted_update_log/state, updated_at, tombstone)`、`blobs(blob_id, mime, size, refcount_hint, local_path_enc, ttl)`、`meta(group_key_wrapped, device_id, schema_version, ...)`。Yjs doc 以"周期性 full state snapshot + 增量 update 段"持久化（避免 update log 无限增长，定期 compaction 成新 state）。
**理由**：单文件 SQLite = 备份/迁移/原子性都简单，SQLCipher 让 at-rest 加密"整库"一刀切（配合 D4 分层密钥），不用逐字段加密。Yjs 的 `encodeStateAsUpdate`/`applyUpdate` 天然契合"存字节、回灌重建"。**代价**：SQLCipher 是 native 依赖，要进 Tauri 的 Rust 构建（Windows 走 MSVC/cargo-xwin 时要确认 SQLCipher 能交叉编译——列为构建章的验证项）。**对各章约束**：存储章实现 compaction 策略；blob 明文缓存文件单独加密（per-blob key），不进 SQLCipher 库（避免大二进制撑爆 DB）；构建章必须在 Windows MSVC 目标上验证 SQLCipher 链接。

---

## 与已锁定栈/既定约束的自洽性检查

| 锁定项 | 本决策如何自洽 |
|---|---|
| Tauri 2 / WKWebView / WebView2 | CRDT 在 webview（D1），Rust 端只做字节持久化 + blob 协议 handler；自定义 `stickynote-blob://` 用 Tauri `register_uri_scheme_protocol`（D3）。 |
| tauri-nspanel + Accessory / tray | 形态决策不在本文档范围；D2 的 index doc 懒加载使菜单栏清单与桌面便利贴小窗都能快速、轻量起。 |
| Tiptap (ProseMirror) | D1 选 Yjs → `y-prosemirror` 官方绑定；勾选框/清单/标题 = ProseMirror schema 节点（D1 约束）。 |
| secsync（XChaCha20-Poly1305 + ED25519，Snapshot+Update） | D2 每 doc 一个 secsync 流；S3 ED25519 设备身份喂签名层；S4 把 secsync 藏在 `SyncProvider` 后；D3 blob 走 relay 暂存（secsync 之外的旁路，但同一 group key 派生密钥）。 |
| clipsync 既定约束（无状态 relay 只见密文 / X25519 握手 / HKDF 子密钥 / stash chunk） | D3 blob 暂存复用 stash chunk 范式；S3 配对复用 X25519 握手；D4 子密钥派生复用 HKDF 范式。 |
| **clipsync HLC LWW 显式不照搬** | 全程用 Yjs CRDT 合并（D1/D4），离线并发编辑由 CRDT 收敛，无 LWW 丢数据。index doc 的并发新建/删除/打标也走 CRDT（D2）。 |
| 构建：MSVC via cargo-xwin + crt-static / WebView2 bootstrap / 签名 notarization / 版本规范 | S5 标注 SQLCipher 需在 Windows MSVC 目标验证；其余构建事实由构建章承接，本文档不重复，仅作为约束记录。 |

---

## 风险登记册（本决策引入或继承的）

| 风险 | 等级 | 缓解 |
|---|---|---|
| secsync 是 beta（单作者、未经大规模第三方验证） | 高 | S4 的 `SyncProvider` 抽象层让其可替换；生产前对 secsync 做独立稳定性/维护持续性评估；保留"自建 Yjs-on-VPS（marklite 经验）"作 fallback。 |
| relay 暴露元数据（Document ID 列表 / 各 doc 活跃度 / 客户端公钥 / clock） | 中-高 | 纳入威胁模型；ID 用随机 UUIDv7 不含明文（S1）；正文/标题/tag 全 E2EE，relay 只见密文 + 活跃度；接受"relay 知道有 N 个便签在动"为已知泄露面。 |
| blob 生命周期（孤儿/GC/relay 配额） | 中 | 引用计数在 webview 端基于 CRDT 算；relay blob 设 TTL + 客户端 keepalive；GC 保守（晚删不错删）（D3）。 |
| 嵌套 folder 的 move-tree CRDT 复杂度 | 中 | S2 直接规避：tag 多对多 + 单层 folder，不做嵌套树。 |
| SQLCipher 在 Windows MSVC/cargo-xwin 交叉编译 | 中 | S5/构建章必须在真实 Windows 目标验证链接通过 + crt-static 自包含。 |
| 密钥丢失（DEK/KEK/Gk） | 中 | D4 恢复矩阵：本地库视为可丢弃缓存，真值在云端密文 + 任一在线设备；任一密钥丢失走重配对/重拉重建，不灾难性丢数据。 |
| 配对 SAS 比对的用户摩擦 / 中间人 | 低-中 | S3 带外 SAS + X25519 ECDH 认证防 MITM；一次性摩擦可接受。 |

---

## 给下游各章的"宪法条款"速查

1. CRDT = Yjs，活在 webview；Rust 只存不透明字节，永不解析 CRDT 结构。（D1）
2. 每条便签 = 一个独立 Yjs doc（Document ID = UUIDv7）；另有一个 index doc 管清单元数据，正文不进 index。（D2/S1）
3. 图片/附件 = content-addressed 加密 blob，doc 内只存 `stickynote-blob://<blobId>` 引用；relay 提供 blob 暂存，只见密文。（D3）
4. 密钥分两层：传输 group key（secsync）与本地 at-rest KEK（OS keychain 托管 DEK 封装）分离、同源于一次配对；per-doc/per-blob 用 HKDF 派生。（D4/S3）
5. 本地持久化 = 单 SQLite（SQLCipher）存 Yjs update 字节 + index + blob 元数据；blob 明文缓存单独加密、不进库。（S5）
6. 组织模型 = tag 多对多优先，folder 单层不嵌套（避开 move-tree CRDT）。（S2）
7. 同步必须走 `SyncProvider` 抽象层；除 provider 实现外任何代码不得直接 import secsync。（S4）
8. clipsync 的 HLC LWW 绝不照搬；所有并发（正文/清单/打标/新建删除）由 Yjs CRDT 收敛。（全局）
9. relay 见元数据是已知威胁面：ID 不含明文，正文/标题/tag 全 E2EE。（S1/D2）
