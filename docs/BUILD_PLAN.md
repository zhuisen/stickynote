# stickynote — 完整软件建构方案 (BUILD PLAN)

> macOS + Windows 富文本便签 app（菜单栏/托盘常驻 + 桌面便利贴）。
> 跨设备同步 = 自托管 VPS relay + 强制 E2EE。单人开发者，避免过度设计。
>
> 本文档是 11 个章节 + 架构决策记录（ADR）合并后的单一真值源，已应用全部评审修正。
> 任何与本文档冲突的实现都视为 bug。

---

## 【执行摘要】

**一句话定位**：一个常驻系统托盘/菜单栏、随手就能记、所见即所得富文本、跨自己多台桌面设备端到端加密同步的便签 app——把 Apple Notes 的轻富文本体验做成 macOS + Windows 都有、且数据只属于自己（relay 看不见明文）的便利贴。目标用户是「一个人 + 他的多台桌面设备」，不是多人协同。

### 最终技术栈表

| 层 | 选型 | 锁定理由 |
|---|---|---|
| 桌面外壳 | **Tauri 2**（macOS WKWebView / Windows WebView2） | 已锁定 |
| macOS 菜单栏常驻 | **tauri-nspanel + ActivationPolicy::Accessory**（无 Dock） | 已锁定 |
| Windows 托盘常驻 | **tray + 无边框 always-on-top 窗口** | 已锁定 |
| 富文本编辑器内核 | **Tiptap (ProseMirror)** + `y-prosemirror` 官方绑定 | 已锁定 |
| 富文本 CRDT | **Yjs**（webview 内运行，`Y.XmlFragment` 树原生支持 block） | D1 拍板 |
| 同步 E2EE 胶水 | **secsync** v0.5.0（XChaCha20-Poly1305-IETF AEAD + ED25519 签名，Snapshot+Update 模型，自带 `tiptap-extension-y-awareness`），藏在 `SyncProvider` 抽象层后 | 已锁定（beta，可替换） |
| 同步 relay | **官方 Node `secsync-server`**（MVP）+ 独立 blob 暂存小服务；Go 复刻是 later 选项，非默认 | **D7 拍板（评审修正）** |
| 本地存储 + at-rest | **SQLite + SQLCipher 整库加密**（DB key 从本地 KEK 派生）；blob 缓存独立加密不进库 | S5 |
| 哈希函数（内容寻址） | **BLAKE2b-256**（全网唯一，与 secsync 一致） | **S6 拍板（评审修正）** |
| 打包 | macOS: Developer ID + notarization；Windows: cargo-xwin + MSVC + crt-static + NSIS | 已锁定 |

### 4 个全局决策结论

- **D1 — CRDT 选型**：**Yjs**，doc 活在 webview，Rust 端只持久化不透明字节、永不解析 CRDT 结构。
- **D2 — 便签数据模型粒度**：**每条便签一个独立 Yjs doc**（Document ID = UUIDv7）+ 一个轻量 index doc 管清单元数据（正文不进 index）。
- **D3 — 图片/附件**：**content-addressed 加密 blob，CRDT 内只存 `stickynote-blob://<blobId>` 引用**；relay 提供 blob 暂存只见密文。blobId = **BLAKE2b-256(ciphertext)**。
- **D4 — at-rest 密钥层级**：**分层密钥**——本地 at-rest 链（OS keychain 托管 DEK → 解 KEK → 派生 SQLCipher DB key / blob 缓存 key）与传输 group key (Gk) **分离但同源于一次配对**。at-rest 侧**只保留 SQLCipher 整库一把 key，不再派生 per-doc/per-blob at-rest AEAD**（评审修正：删冗余层）。

### MVP 范围（冷启动唯一关键路径）

装好 → 全局热键 → 记一条带勾选框和一张图的便签 → 钉到桌面 → 在第二台设备 SAS 配对后看到这条便签并继续编辑且勾选状态一致、离线并发改不丢数据 → relay 全程只见密文。打通即 MVP 成立。**MVP 不含**：recovery key 助记词、单便签锁、awareness、应用锁、回收站 UI、正文全文搜索、Gk 轮换矩阵（均降级 later / v1）。

### 最大风险

**R-1 secsync beta 不可用**（单作者、~230 stars、无正式 release、自建签名名册支持未核实）→ 由 **S-2 spike** 在 M6 投入前给出 go/no-go，`SyncProvider` 抽象层保底可换自建 Yjs-on-VPS。次大风险 **R-4 SQLCipher × cargo-xwin 交叉编译**（06 章自评「最大未验证假设」）→ 由 **S-4 spike** 提前击穿。

---

## 【总目录】

- 执行摘要 / 总目录
- **第 0 章 — 架构决策记录（ADR / 宪法）**：D1–D4 / S1–S6 / D7 + 单一常量表
- **第 1 章 — 产品定义 / 功能规格 / MVP 切分**
- **第 2 章 — 系统架构与组件拓扑**
- **第 3 章 — 数据模型与 CRDT schema**
- **第 4 章 — 同步协议与 E2EE**
- **第 5 章 — 客户端应用架构（Tauri + 编辑器 + 系统集成）**
- **第 6 章 — 本地存储与静态加密（at-rest）**
- **第 7 章 — 安全与威胁模型**
- **第 8 章 — 加密规约（密钥派生 / HKDF 常量表 / SAS / nonce 策略）★新增（评审修正）**
- **第 9 章 — 构建 / 打包 / 签名 / 发布**
- **第 10 章 — 实施路线图 / 里程碑 / spikes**
- **第 11 章 — 风险登记册 / 建议先做的 spikes / 未决问题**
- **第 12 章 — UI/UX 设计规格（对标 Apple Notes）** ★补写（原 S08 失败后补齐）
- **第 13 章 — 测试策略** ★补写（原 S10 失败后补齐）
- **附录：评审采纳记录**

> 章节编号已收口：原 sections/ 缺 08、10，且多处 crossRef 指向「待写的加密章（约 05-crypto）/编辑器章（约 03-editor）」造成编号冲突。本合并文档把**加密规约独立为第 8 章**作为所有密钥派生/哈希/nonce/SAS 的单一真值源；编辑器细节并入第 5 章。所有「待写章」crossRef 在本文档内已就地解析。
>
> 补记：**UI/UX 设计规格**与**测试策略**两章因首轮并行生成时 agent 流式超时缺位，现已补齐为**第 12 / 13 章**追加于附录前——编号续接而非重排，以保护正文中 80+ 处既有「第 N 章」crossRef 不被打乱（第 8 章被引 31 次，重排风险过高）。阅读顺序上，第 12 章(UI/UX)逻辑承接第 1/5 章，第 13 章(测试)承接第 3/4/6 章。

---

# 第 0 章 — 架构决策记录（ADR / 宪法）

> 本章是全项目的"宪法"：下游各章必须遵守此处拍板的全局分叉与次级决策。任何冲突视为 bug。

已锁定栈（不在此重新论证）：Tauri 2 外壳、tauri-nspanel + Accessory / tray + 无边框窗口、Tiptap (ProseMirror) 编辑器、secsync E2EE 同步胶水。

引用的既定约束（来自 clipsync，只复用结论不复用代码）：无状态 Go/Node WebSocket relay 只见密文、X25519 配对握手、HKDF 派生子密钥、`stash chunk` 分块续传先例。**clipsync 的 HLC last-writer-wins 显式不照搬**——便签是长生命周期文档，LWW 会丢并发编辑（Peritext/Kleppmann CSCW 2022 已证纯文本 CRDT 会让重叠格式标记错误合并）。

## 决策摘要表

| # | 分叉 | 选择 |
|---|---|---|
| D1 | CRDT 选型 | **Yjs**（webview 内运行，Rust 端仅持久化字节） |
| D2 | 便签数据模型粒度 | **每条便签一个独立 Yjs doc** + 一个轻量 index doc 管清单元数据 |
| D3 | 图片/附件同步 | **content-addressed 加密 blob，CRDT 内只存引用**（relay 提供 blob 暂存）；blobId = **BLAKE2b-256(ciphertext)** |
| D4 | at-rest 密钥层级 | **分层密钥**：传输 Gk 与本地 at-rest KEK 分离同源；**at-rest 只用 SQLCipher 整库一把 key，不派生 per-doc/per-blob at-rest AEAD** |
| S1 | note 唯一 ID | UUIDv7（时间有序）作 Document ID；**index doc ID = 建组时随机生成的 UUIDv7（存 meta），与 Gk 解耦** |
| S2 | folder / tag 模型 | tag 优先（多对多，存 index doc），folder 作单层"特殊 tag"；不做嵌套树 |
| S3 | device 身份与配对 | ED25519 设备身份 + 带外 SAS → X25519 ECDH 建 Gk；成员变更需现有设备签名授权（不让 relay 当名册权威） |
| S4 | 同步抽象层 | 自定义 `SyncProvider` 接口隔离 secsync，便于替换 |
| S5 | 本地持久化形态 | SQLite（SQLCipher 整库加密）存 Yjs update 字节 + index + blob 元数据；blob 缓存独立加密不进库 |
| **S6** | **blobId 哈希函数（评审修正）** | **BLAKE2b-256(ciphertext)，全网全设备唯一；hex 编码；见第 8 章常量表** |
| **D7** | **relay 语言/形态（评审修正，从 openIssue 升为硬决策）** | **MVP 用官方 Node `secsync-server`；blob 暂存为独立小服务；Go 复刻 wire format 明确否决（除非走 fallback）** |

### 评审修正后的 4 处关键收口（写进宪法）

1. **blobId 哈希统一为 BLAKE2b-256**（S6）。原 03 章写 BLAKE3、04 章写 BLAKE2b、02/06 章未指定——三处不一致会断同步（去重失效 + relay 防伪校验只能选一种）。统一钉死，少引一个哈希依赖（secsync 本就用 BLAKE2b）。所有章引用第 8 章常量表。
2. **at-rest 不再派生 per-doc / per-blob AEAD 密钥**（D4 修订）。原 06 章 `per_doc_key` 与 04/07 章传输 `perDocKey/Kdoc` 同名指两把语义不同的密钥，直接威胁 D4「两条密钥线分离」。收口：at-rest 侧只保留 SQLCipher 整库 `db_key`（HKDF(KEK,"a:sqlcipher")）+ blob 缓存 key（HKDF(KEK,"a:blobcache:"||id)）；**webview 交给 Rust 的是 Yjs update 明文字节**，仅靠 SQLCipher 整库加密落盘，不引入字段级 AEAD、不耦合 secsync 密文格式（SyncProvider 可换）。传输侧密钥统一前缀 `t:`，at-rest 侧统一前缀 `a:`（第 8 章常量表显式区隔）。
3. **index doc ID 与 Gk 解耦**（S1 修订）。原 `HKDF(Gk,"index")` 作 ID 会让 Gk 轮换后 index 房换身份、断房。收口：index doc ID = 建组时随机生成的 UUIDv7，存进 meta，随 group 元数据走；Gk 轮换只换密钥不换 ID，relay 房间/Snapshot 链/订阅关系全部稳定（与 note doc 的 ID 派生策略统一）。
4. **relay 语言拍板**（D7）。MVP 直接用官方 Node `secsync-server`，不为「栈一致性」逆向复刻 Go wire format（典型 resume-driven 过度工程）。02 章「复用 clipsync Go hub」的复用叙事仅在走自建 Yjs-on-VPS fallback 时成立，已就地标注。

---

## D1 — CRDT 选型：Yjs（webview 内运行）

**选择**：Yjs，doc 活在 webview。Rust 端只负责 (a) 把 Yjs update 字节 at-rest 加密后持久化进 SQLite；(b) 把字节交给/收回 secsync 客户端；(c) 不解析 CRDT 内部结构。

**理由**：(1) 与已锁定栈零摩擦——Tiptap=ProseMirror，`y-prosemirror` 是官方一等绑定，secsync 自带 `tiptap-extension-y-awareness`，选 Yjs = 编辑器/CRDT/光标 awareness/E2EE 是一条预接好的链；选 Automerge 要给 Tiptap 自写绑定 + 验证 block 并发，单人养不起。(2) block 并发正确性被 Yjs XML 树原生覆盖——`Y.XmlFragment` 直接是树，block 一等公民；Peritext 论文指出的「纯文本 CRDT 让重叠 inline 格式错误合并」在 Yjs+ProseMirror 成熟绑定里已工程化处理（marks 落 ProseMirror schema，由 `y-prosemirror` 映射）。(3)「Rust 跑 Automerge」的理论优势在本架构下兑现不了——编辑器在 webview，文档真值源必须在 webview；让 Rust 也持有 Automerge doc = 双份真值 + 文档桥，复杂度爆炸。

**被放弃方案（Automerge）的代价与缓解**：失去「doc 可在 Rust 端原生持久化」→ 缓解：Rust 持久化 Yjs update 字节流（不透明 blob），at-rest 加密照样在 Rust 端做，不需理解 CRDT。失去 automerge 的富历史/分支 → 便签不需要 git 式分支，Yjs snapshot/undo 够用。

---

## D2 — 便签数据模型粒度：每条便签一个独立 Yjs doc + 一个 index doc

**选择**：每条便签一个独立 Yjs doc（Document ID = 该 note 的 UUIDv7）。外加一个轻量 index doc（Yjs doc，Document ID = 建组随机 UUIDv7，存 meta），只装便签清单元数据：note id 列表、标题摘要、tag 关联、folder、排序、置顶、便利贴窗口位置/颜色、软删除墓碑。**正文不进 index doc**。

**理由**：(1) 同步粒度对长生命周期文档至关重要——改一条便签的一个字只产生那条 note doc 的一个小 update，relay 只在该 Document ID 房间广播。(2) 懒加载 = 启动快 + 便利贴窗口轻：先只同步/解密 index doc 渲染清单，打开某便签才拉该 note doc。(3) 泄露/权限隔离面更小，为未来「分享单条便签」留门。(4) index doc 也是 CRDT → 两台设备并发新建/删除/打标不互相覆盖。

---

## D3 — 图片/附件：content-addressed 加密 blob，CRDT 内只存引用

**选择**：单独 content-addressed 加密 blob + CRDT 内只存引用。relay 增加最小 blob 暂存（PUT/GET by blobId，只存密文，分块续传复用 clipsync `stash chunk` 范式）。blob 用 per-blob 内容密钥（传输线 HKDF(Gk,"t:blob:"||blobId)）加密后上传，**blobId = BLAKE2b-256(ciphertext)**（密文哈希，避免已知图片指纹攻击）。

**理由**：(1) 保住 Yjs「小文本 op 流」假设，否则 D2 懒加载/快速同步全失效。(2) content-addressed = 天然去重 + 不可变（blob 不需 CRDT 合并）。(3) 与既定 relay 约束自洽（`stash chunk` 自然扩展）。(4) E2EE 不打折。

**对各章的约束**：便签 doc 内图片节点 = ProseMirror image node，`src = stickynote-blob://<blobId>`（绝不 base64/data-URL）；webview 用 Tauri `register_uri_scheme_protocol` 从本地 blob 缓存解密后喂 `<img>`，解密后明文绝不写进 webview 可缓存到磁盘的路径（`Cache-Control: no-store`）。blob 生命周期：引用计数权威 = 扫 CRDT（webview 端）；relay 侧 blob 设 TTL + 客户端 keepalive；GC 保守（晚删不错删）。

---

## D4 — at-rest 静态加密密钥层级：分层密钥（评审修订：删 at-rest per-doc/per-blob 层）

**选择**：

```
配对一次 → X25519 ECDH → Group Key (Gk)   ← 传输层 E2EE，secsync 用
                                              （per-doc 传输密钥 Kdoc = HKDF(Gk, "t:doc:"||docId)，喂 secsync）
                                              （per-blob 传输密钥 Kblob = HKDF(Gk, "t:blob:"||blobId)，加密 blob 上传）

本地 at-rest（与传输解耦，只此一层派生）：
  Device Encryption Key (DEK)   ← 存 OS keychain（macOS Keychain / Windows DPAPI/Cred Manager）
        │ AEAD-unwrap
        ▼
  Local Master Key (KEK)        ← 随机 per-install，加密存 keys/kek.enc；用 DEK 解封（可选 Argon2id 口令第二封装）
        │ HKDF
        ├─ db_key      = HKDF(KEK, "a:sqlcipher")          → SQLCipher 整库 PRAGMA key
        └─ blob_cache(b)= HKDF(KEK, "a:blobcache:"||blobId) → blobs/<id>.enc 本地缓存加密
```

`Gk`（传输）与 `KEK`（本地 at-rest）**分离**，但**同源于一次配对**。

**评审修订要点（删一整层 at-rest 派生）**：原方案 at-rest 侧也派生 `per_doc_key`，与传输 `perDocKey` 同名、源不同（一个 HKDF(Gk)、一个 HKDF(KEK)），实现时极易混用、击穿 D4「单点泄露不双杀」。收口：**at-rest 侧不再有 per-doc / per-blob AEAD**。`doc_updates.payload` 字段存的就是 webview 交来的 **Yjs update 明文字节**（Rust 不解析），整库由 SQLCipher 一把 `db_key` 加密。好处：少一条密钥链、SyncProvider 可换（at-rest 不耦合 secsync 密文格式）、彻底消除命名歧义。HKDF info 串以前缀 `t:`（transport）/ `a:`（at-rest）显式区隔，见第 8 章常量表。

**理由**：(1) 职责分离 = 单点泄露不双杀。(2) OS keychain 托管 DEK = 不发明密码学。(3) 撤销/换机有干净边界。(4) 与 secsync/clipsync 既定握手自洽。

**恢复矩阵**：本地库始终是「可丢弃缓存」，真值在云端密文 + 任一在线设备。DEK 丢（keychain 清空）/ KEK 丢 / Gk 丢 → 均走重配对重拉云端密文重建，不灾难性丢数据。

---

## 次级决策

### S1 — note ID = UUIDv7；index doc ID = 建组随机 UUIDv7（与 Gk 解耦，评审修正）

note doc 的 Document ID = UUIDv7（48-bit 毫秒时间戳前缀 + 随机尾部，客户端离线生成），同时是 SQLite 主键。**index doc 的 Document ID 也是一个建组时随机生成的 UUIDv7，存进 `meta`，随 group 元数据走**——不再用 `HKDF(Gk,"index")` 派生（原派生方案在 Gk 轮换时会改变 ID、导致 relay 房间迁移噩梦）。Gk 轮换只换密钥、不换任何 doc ID。UUIDv7 时间前缀向 relay 泄露「大致创建时刻」，已在威胁模型接受。

### S2 — folder / tag 模型 = tag 优先（多对多），folder 单层特殊 tag，不做嵌套树

以 tag（多对多）为主组织方式，存 index doc。folder 作为「单层、互斥性可选的特殊 tag」，不支持嵌套。tag 是集合关系，CRDT 合并平凡（加同 tag 幂等、加不同 tag 取并集、删 tag 用墓碑），避开嵌套移动子树的 move-tree CRDT 难题。folder 互斥不在 CRDT 层强制（CRDT 不做约束求解），并发冲突由读侧取「最后一个 folder」展示。

### S3 — device 身份与配对 = ED25519 设备身份 + 带外 SAS → X25519 ECDH 建 group key

每台设备生成 ED25519 长期身份密钥（签名用，喂 secsync 签名层）。新设备入组走带外配对：已有设备显示短码（SAS，数字串/二维码），新设备输入；双方 X25519 ECDH 协商共享密钥并用 SAS 认证（防 MITM），由此封装传递 Gk。**成员变更需现有设备 ED25519 签名授权，不让 relay 当名册权威**（与 clipsync 在此刻意不同）。

> ⚠️ **评审标注（gap）**：secsync 是否原生支持「非 relay 权威的设备签名名册」**未核实**——这是方案最强安全承诺（relay 塞不进新设备）的前提。已加进 S-2 spike 必答清单（第 11 章）。若 secsync 默认信任 relay 名册，自建签名名册层的工作量须在 M6 工期显式计入（可能 +1~2 周）。

### S4 — 同步抽象层 = 自定义 `SyncProvider` 接口隔离 secsync

定义最小 `SyncProvider` 接口（见第 2/4 章），secsync 是首个实现。除 `secsyncProvider.ts` 一个实现文件外，任何章节代码不得直接 import secsync 类型。日后 secsync 停更/出问题，只重写一个 provider（fallback：自建 Yjs-on-VPS，marklite 经验），编辑器/存储/UI 不动。

### S5 — 本地持久化形态 = SQLite 单文件（SQLCipher）

单个 SQLite 文件（SQLCipher 整库加密，DB key 来自 KEK 派生）。表：`doc_updates`（每 doc 的 Yjs 字节段）、`docs_meta`、`note_index` / `tags` / `note_tags`（index doc 的 SQL 投影）、`blobs`（附件元数据）、`note_fts`（FTS5）、`meta`、`devices`。Yjs doc 以「周期性 full-state snapshot 段 + 增量 update 段」持久化，定期 compaction。blob 明文缓存文件单独 per-blob-cache key 加密，不进库。

### S6 — blobId 哈希函数 = BLAKE2b-256(ciphertext)（评审新增，硬性全局常量）

全网全设备唯一哈希函数。content-addressed 去重 + relay `blobId == BLAKE2b-256(收到的完整密文)` 防伪校验都依赖它一致。输出 256-bit，hex 编码。详见第 8 章常量表。

### D7 — relay 语言/形态 = MVP 官方 Node secsync-server + 独立 blob 服务（评审新增）

见本章开头「评审修正后的 4 处关键收口」第 4 条。MVP 用官方 Node `secsync-server`；blob 暂存作为独立小服务（可 Go 可 Node）并列；Go 复刻 secsync wire format 明确否决（除非走自建 Yjs-on-VPS fallback）。S-2 spike 必须输出此决策的最终确认（含 blob 服务与 secsync-server 是否同进程/同端口）。

---

## 给下游各章的"宪法条款"速查

1. CRDT = Yjs，活在 webview；Rust 只存不透明字节，永不解析 CRDT 结构。（D1）
2. 每条便签 = 一个独立 Yjs doc（Document ID = UUIDv7）；另有一个 index doc（ID = 建组随机 UUIDv7，存 meta）管清单元数据，正文不进 index。（D2/S1）
3. 图片/附件 = content-addressed 加密 blob，doc 内只存 `stickynote-blob://<blobId>` 引用；blobId = **BLAKE2b-256(ciphertext)**；relay 提供 blob 暂存只见密文。（D3/S6）
4. 密钥分两层：传输 group key（secsync，前缀 `t:`）与本地 at-rest KEK（OS keychain DEK 封装，前缀 `a:`）分离、同源于一次配对；**at-rest 只到整库 db_key + blob 缓存 key，不派生 per-doc/per-blob at-rest AEAD**。（D4/S3）
5. 本地持久化 = 单 SQLite（SQLCipher）存 Yjs update 明文字节 + index 投影 + blob 元数据；blob 明文缓存单独加密、不进库。（S5）
6. 组织模型 = tag 多对多优先，folder 单层不嵌套（避开 move-tree CRDT）。（S2）
7. 同步必须走 `SyncProvider` 抽象层；除 provider 实现外任何代码不得直接 import secsync。（S4）
8. clipsync 的 HLC LWW 绝不照搬；所有并发（正文/清单/打标/新建删除）由 Yjs CRDT 收敛。（全局）
9. relay 见元数据是已知威胁面：ID 不含明文，正文/标题/tag 全 E2EE。（S1/D2）
10. 所有密钥派生、HKDF info 串、blobId 哈希、nonce 策略、SAS 算法的单一真值源 = **第 8 章**。任何其它章不得另立定义。

---

# 第 1 章 — 产品定义 / 功能规格 / MVP 切分

> 本章是"做什么"的真值源。所有功能边界与切分与第 0 章宪法一致；涉及数据模型/同步/加密/存储的取舍，本章只声明"功能要什么"，"怎么实现"由对应技术章承接。

## 1.1 产品愿景

**一句话**：常驻系统托盘、随手就能记、所见即所得富文本、跨自己多台设备端到端加密同步的桌面便签 app——把 Apple Notes 的轻富文本体验做成 macOS + Windows 都有、数据只属于自己（relay 看不见明文）的便利贴。

**差异化锚点**：

| 维度 | 现状痛点 | stickynote 立场 |
|---|---|---|
| 跨平台 | Apple Notes 锁 Apple 生态，Windows 无原生对等物 | macOS + Windows 同一 app、同一数据模型、同一同步协议 |
| 形态 | 多数笔记 app 是"大窗口文档库"，重 | 托盘常驻 + 桌面便利贴小窗，"随手记"优先于"管理库" |
| 隐私 | 主流同步把明文交给厂商云 | 自托管 VPS relay 只见密文，强制 E2EE，数据主权在用户 |
| 富文本 | 便利贴类 app 多为纯文本或弱格式 | 标题/加粗/清单/勾选框/图片的轻富文本，体验对标 Apple Notes |

**产品原则（裁决依据）**：(1) 记录摩擦最小——全局热键 → 立即出现可输入的便签。(2) 常驻而非占据——默认隐于托盘/菜单栏，不抢 Dock/Alt-Tab。(3) 隐私是默认而非选项——同步即 E2EE。(4) 便签不是文档处理器——主动拒绝表格/KaTeX/复杂排版。(5) 本地优先——离线全功能可用，本地库视为可丢弃缓存。

## 1.2 目标用户与使用场景

- **主画像 P1 — 跨平台个人重度记录者**：同时用 macOS 和 Windows，需碎片笔记/待办/灵感两端一致，对隐私有基本意识。
- **次画像 P2 — 隐私敏感的单机用户**：可能只用一台机器，要求数据 at-rest 加密、不上传明文云；同步是加分项。
- **明确不服务**：团队协作（多人实时编辑）、移动端优先、需要 Web 访问的用户。

> 本 app 同步设计为**单人多设备**（一个用户的若干台机器组成一个 group），不是多人协同。

核心使用场景（驱动 MVP 优先级）：

| # | 场景 | 触发 | 期望体验 | 牵动功能 |
|---|---|---|---|---|
| U1 | 快速记一条 | 全局热键 | <300ms 出现空白便签可立即打字，关闭即存 | 全局热键、快速记、CRUD |
| U2 | 写带格式的笔记 | 在便签里编辑 | 标题/加粗/清单/勾选框/贴图所见即所得 | 富文本格式集、勾选框、图片 |
| U3 | 管理待办 | 打开某便签 | 勾选框可点击切换，跨设备同步勾选状态 | 勾选框、多设备同步 |
| U4 | 桌面便利贴常驻 | 把某便签钉到桌面 | 小窗常驻、可置顶、可设颜色、记住位置 | 便利贴窗口、Pin、位置持久化 |
| U5 | 找一条旧便签 | 在面板搜索/翻列表 | 按标题/正文搜，按最近编辑排序，按 tag 过滤 | 搜索、排序、tag |
| U6 | 换台设备继续 | 在另一台机器打开 | 清单先到（懒加载），打开某条才拉正文 | 多设备同步、index doc 懒加载 |
| U7 | 首次接入新设备 | 装好 app | 扫码/输码完成 E2EE 配对，开始同步 | 设备配对、锁定加密 |
| U8 | 锁定敏感便签 | 标记某便签私密 | 单便签锁=**纯 UI 隐藏，不提供独立密码学保证**（见 §1.4.9 诚实边界） | 锁定加密 |

**冷启动唯一关键路径**：装好 → 全局热键 → 记一条带勾选框和一张图的便签 → 钉到桌面 → 在第二台设备配对后看到这条便签并继续编辑且勾选状态一致。打通即 MVP 成立。

## 1.3 产品形态

```
┌──────────────────────────────────────────────────────────────────┐
│  macOS 菜单栏图标 / Windows 系统托盘图标  (常驻，无 Dock / 不抢 Alt-Tab) │
└───────────────┬──────────────────────────────────────────────────┘
                │ 点击 / 全局热键
                ▼
   ┌───────────────────────────┐        ┌──────────────────────────┐
   │  A. 主面板 (Panel)          │        │  C. 设置 / 配对 窗口        │
   │  ─ 搜索框                   │        │  ─ 设备配对 (SAS / QR)     │
   │  ─ tag 过滤条               │        │  ─ 同步状态 / relay 地址    │
   │  ─ 便签清单 (最近编辑排序)    │        │  ─ 热键 / 主题 / 锁设置     │
   │  ─ [+ 新建]  [全局热键提示]   │        └──────────────────────────┘
   │  (点某条 → 在便利贴窗打开)    │
   └───────────────────────────┘
                │ 打开某便签 / "钉到桌面"
                ▼
   ┌───────────────────────────┐
   │  B. 便利贴窗口 (Sticky)      │   ← 可多开，桌面常驻
   │  ─ 标题行 / 富文本正文(Tiptap)│      置顶 / 颜色 / 折叠 / 记住位置
   │  ─ 勾选框 · 清单 · 图片       │
   │  ─ 底部: tag · 锁 · 同步态    │
   └───────────────────────────┘
```

| 窗口 | 技术实现 | 行为约束 |
|---|---|---|
| **A 主面板** | macOS: `tauri-nspanel` + `Accessory`；Windows: tray + 无边框窗口 | 失焦自动收起（可选）；只渲染 index doc，不加载任何便签正文（懒加载，D2） |
| **B 便利贴窗口** | 普通 Tauri WebviewWindow，每窗一个 Tiptap 实例绑一个 note 的 `Y.Doc` | 打开时才拉该 note doc；always-on-top；位置/尺寸/颜色存 index doc（CRDT 同步） |
| **C 设置/配对窗口** | 普通 Tauri WebviewWindow | 承载 SAS/QR 配对、relay 地址、热键、主题、锁设置 |

**形态相关产品决策**：菜单栏单击展开面板 A；面板内点便签 → 在便利贴窗 B 打开。同一便签可同时存在于面板列表项与一个打开的便利贴窗（两者数据同源）。用户可同时钉多张便利贴在桌面，每张独立窗口/Tiptap/note doc 会话。托盘图标状态反映全局同步态（offline/connecting/online）。

> **评审修正（跨窗口同 doc 双开升为 must）**：便利贴是「撕下来贴桌面常驻」的语义，用户极可能同时开着便利贴 A + 在面板里又点了 A 的预览。原 05 章用「同一 doc 同一时刻只有一个可编辑实例」绕过，与多窗常驻卖点直接冲突。本方案改为：每个窗口各自持有 Y.Doc 且都经 `persist_update` 落盘，Rust 在收到某窗 persist_update 后 emit 给同 docId 的其它窗口做 `applyUpdate`（同进程、字节级、CRDT 幂等）。这条是 **M5/M6 的 must**，不再用「单活动实例」绕过。详见第 5 章 §5.6。

## 1.4 完整功能清单

### §1.4.1 便签生命周期（CRUD）

| 功能 | 说明 | 阶段 |
|---|---|---|
| 新建便签 | 离线生成 UUIDv7 作 Document ID，创建空 note doc + index 登记 | must |
| 打开便签 | 懒加载：拉该 note doc 字节 → webview `applyUpdate` 重建 | must |
| 编辑便签 | Tiptap → Yjs update → Rust at-rest 持久化 | must |
| 关闭便签 | 关窗即存（无显式保存按钮） | must |
| 软删除（墓碑） | index doc 标墓碑，不真删；可恢复 | must（删）/ should（回收站 UI） |
| 永久删除 + GC | 真删 note doc + 解除 blob 引用 | should |
| 复制 / duplicate | 复制正文为新 UUIDv7 doc | later |

### §1.4.2 富文本格式集（便签级精简集）

| 功能 | Tiptap/PM 节点或 mark | 阶段 |
|---|---|---|
| 段落 / 标题 H1–H3 | paragraph / heading(1–3) | must |
| 加粗 / 斜体 | bold / italic marks | must |
| 无序 / 有序清单 | bulletList / orderedList + listItem | must |
| **勾选框清单(todo)** | taskList + taskItem(`checked`) | must |
| 删除线 / 行内代码 | strike / code mark | should |
| 链接 / 代码块 | link mark / codeBlock | should |
| 引用块 / 分割线 / 高亮 | blockquote / horizontalRule / highlight | later |
| **表格 / KaTeX** | — | **明确排除（§1.6）** |

### §1.4.3 图片 / 附件

| 功能 | 说明 | 阶段 |
|---|---|---|
| 贴图（粘贴/拖入） | 图片 → content-addressed 加密 blob，doc 内只存 `stickynote-blob://<blobId>` 引用 | must |
| 图片本地显示 | 自定义协议 handler 解密喂 `<img>`（绝不写明文到 webview 可缓存路径） | must |
| 图片跨设备同步 | blob 上传 relay 暂存（密文，分块续传）；另一端按 blobId 拉取解密 | must |
| 上传中占位 | 引用先进 CRDT，blob 未传完时 UI 显示占位 | should |
| 通用附件 / 图片缩放对齐 | 同 blob 机制 / 编辑器内图片属性 | later |

### §1.4.4 组织（tag / folder）

| 功能 | 说明 | 阶段 |
|---|---|---|
| 打 tag（多对多） | index doc `noteTags` | must |
| 创建/重命名/删除 tag | index doc `tags`；删用墓碑 | must |
| 按 tag 过滤清单 | 面板顶部 tag 条 | must |
| folder（单层特殊 tag） | 互斥性可选的单层分组，不支持嵌套 | should |
| **嵌套 folder 树** | — | **明确排除（move-tree CRDT，S2）** |

### §1.4.5 Pin / 排序 / 便利贴属性

| 功能 | 说明 | 阶段 |
|---|---|---|
| 置顶便签（Pin to top） | index doc `pinned`，置顶排清单前 | must |
| 钉到桌面（便利贴常驻） | 打开为便利贴窗 + always-on-top | must |
| 最近编辑排序 | index doc `updatedAt` 倒序（默认） | must |
| 便利贴位置/尺寸持久化 | 存 index doc（CRDT 同步） | should |
| 便利贴颜色 | index doc `color` | should |
| 自定义排序（拖拽） | index doc `sortKey`（fractional index） | later |

### §1.4.6 搜索

| 功能 | 说明 | 阶段 |
|---|---|---|
| 标题搜索 | 在 index doc 标题摘要里搜（无需解密所有正文） | must |
| 正文全文搜索 | 本地解密正文建 FTS5 索引（仅本地，不上传） | should |
| tag 过滤 + 搜索组合 | tag 条 + 搜索框联用 | should |

> 全文索引**仅存本地、受 at-rest 加密保护、绝不上传 relay**。

### §1.4.7 快速记 / 全局热键

| 功能 | 说明 | 阶段 |
|---|---|---|
| 全局热键唤起面板 | 系统级热键展开主面板 A | must |
| 全局热键"快速记" | 另一热键直接新建空便签并聚焦（跳过面板） | must |
| 热键可自定义 | 设置窗 C 改热键 | should |
| 从剪贴板/选区快速记 | 热键把当前剪贴板/选中文本灌入新便签 | later |

### §1.4.8 多设备同步

| 功能 | 说明 | 阶段 |
|---|---|---|
| 设备配对（首次接入） | 带外 SAS/QR + X25519 ECDH 建 group key | must |
| index doc 同步 | 换设备先同步 index → 渲染清单 | must |
| note doc 同步（按需） | 打开某便签才同步其 note doc | must |
| blob 同步 | 图片随便签同步 | must |
| 离线编辑后自动合并 | 联网后 secsync 拉缺失 update，Yjs CRDT 收敛（无 LWW） | must |
| 同步状态指示 | 托盘图标 + 便利贴底部 | should |
| 设备列表/撤销设备 | 查看 group 成员、撤销某设备（需现有设备签名授权） | should |
| 实时光标 awareness（自看） | secsync `tiptap-extension-y-awareness` | **later（评审修正：MVP 默认关闭，见下）** |
| 分享单条便签（对外） | 单 doc 独立授权 | later |

> **评审修正（awareness 降级 later）**：原方案在 §6 当既定能力保留，理由「secsync 自带零成本」。实际它牵出 E2EE 验证（是否明文中转光标/选区）、counter 跨会话重放存储等真实成本，且单人多设备场景多半只有自己。**MVP 默认关闭 awareness，列 later**；其 E2EE 与否作为 S-2 spike 的硬验收项（第 11 章），不悬置。

### §1.4.9 锁定 / 加密

| 功能 | 说明 | 阶段 |
|---|---|---|
| 本地 at-rest 加密（DB） | SQLCipher 整库加密，DB key 从 KEK 派生 | must（随存储默认开） |
| OS keychain 托管 DEK | macOS Keychain / Windows DPAPI 存 DEK，封装 KEK | must |
| 传输 E2EE（同步即加密） | secsync XChaCha20-Poly1305 + ED25519，relay 只见密文 | must |
| 应用锁（打开 app 需解锁） | TouchID/Windows Hello/口令，解锁后取 DEK | should |
| **单便签锁** | **纯 UI 隐藏，不提供独立密码学保证**（见下诚实边界） | later |
| 密钥轮换 | group key / KEK 独立轮换 | later |

> **评审修正（单便签锁诚实边界）**：原 §4.9 把「单便签锁」标 later 且声称「D4 已支撑」，但 D4 并不支撑它——所有 note doc 的 at-rest 密文被同一把 SQLCipher DB key 整库加密，unlock 后整库全解，没有 per-note 独立的二次解锁密钥。**本方案诚实定义**：MVP/v1 范围内的「单便签锁」= **UI 隐藏（列表显占位，需点解锁才显示内容，但内存里数据已随库解密——不构成密码学意义的锁）**。若未来要真正的 per-note 密码学锁，需扩展一条 per-note passphrase 派生的独立密钥层（类似第 8 章口令双封装但作用到单 doc），标注为「超出当前 D4 模型、需扩展」，不在当前承诺内。
>
> **评审修正（recovery key 助记词降级 later）**：原 07 §5.2 引入强制的 24 词 BIP39 助记词 recovery key（建组强制抄写、不许跳过、recovery_blob 上传 relay），但产品规格/MVP/配对场景 U7 与路线图都没有它，且会让本已很重的首配 UX 雪上加霜。**单人开发者务实决策（采纳评审建议 b）**：**MVP 不做 recovery key 助记词**。单设备用户的唯一恢复路径 = 本地 `.snbk` 加密导出（第 6 章 §6.1）+ 多设备冗余。BIP39 + 根签名授权那套从 MVP 砍掉，降级为 later（若做，须补进产品定义/U7/排期，且 recovery 路径必须向所有在线设备发通知、不绕过名册签名——见第 7 章 §7.5 的 later 约束）。

## 1.5 Non-goals（明确不做）

| Non-goal | 理由 | 将来钩子 |
|---|---|---|
| **移动端（iOS/Android）** | Tauri 是桌面外壳；移动是另一套外壳/分发/后台同步，近乎再造一个 app | 同步协议平台无关，移动端只需新外壳接同一 `SyncProvider` |
| **Web 版** | 浏览器里密钥托管/at-rest 无 OS keychain 等价物，安全模型大打折扣 | 不规划 |
| **实时多人协同（团队）** | 目标用户是「一个人多设备」 | Yjs/secsync 技术上支持多写者；「分享单条便签」是受控第一步 |
| **表格 / KaTeX / 复杂排版** | 便签级精简集主动拒绝 | 不规划 |
| **嵌套 folder 树** | move-tree CRDT 噩梦 | tag 多对多 + 单层 folder 已覆盖 |
| **第三方云同步** | 与自托管 relay + E2EE 原则冲突 | 不规划；自托管 relay 即答案 |
| **富历史/版本分支（git 式）** | 便签不需要分支历史 | Yjs snapshot/undo 足够 |
| **插件系统 / 公开 API** | 单人维护负担 | 不规划 |
| **AI 功能（摘要/续写）** | 与隐私原则张力大 | 不规划；若做须端侧 + 用户显式开启 |

## 1.6 富文本能力：基线对标与上界参照

```
  Apple Notes (功能基线)         便签级精简集 (stickynote 目标)        Joplin (能力上界, 不照搬)
  ────────────────────          ──────────────────────────────       ──────────────────────────
  ✓ 标题/小标题/正文              ✓ H1–H3 + 段落                       ✓ H1–H6
  ✓ 加粗/斜体/下划线/删除线        ✓ 加粗/斜体/删除线/行内代码           ✓ bold/italic/strike/inline code
  ✓ 项目符号/编号/勾选清单         ✓ 无序/有序/勾选框清单               ✓ lists + checkboxes
  ✓ 内嵌图片                      ✓ 内嵌图片(blob 引用, D3)            ✓ images
  ✓ 表格                          ✗ 不做表格                          ✓ tables
  (无数学公式)                    ✗ 不做 KaTeX                        ✓ KaTeX 数学
  ✓ 链接                          ✓ 链接(should)                      ✓ links
  (Notes 无代码块)                ✓ 代码块(should)                     ✓ code block
```

**精简集结论**：标题(H1–H3) + 加粗/斜体/删除线/行内代码 + 无序/有序/勾选框清单 + 图片 + 链接 + 代码块。引用块/分割线/高亮列 later。砍掉 table 与 KaTeX（「文档/笔记库」才需要的重型能力，且 table 的 CRDT 并发正确性是额外大坑）。这套与 Yjs + Tiptap/ProseMirror 零摩擦（节点/mark 全是 ProseMirror schema 一等公民）。

## 1.7 MVP / v1 / later 切分

切分原则：MVP = 让冷启动关键路径成立的最小集。**must** = MVP 必交付；**should** = v1 体验完善；**later** = 价值低或成本高，明确延后。安全基础设施（at-rest 加密、E2EE、配对）即使工作量大也进 must。

MVP 交付清单（验证标准）：

1. 全局热键 <300ms 弹出可输入的空便签（U1）。
2. 便签支持 H1–H3 / 加粗 / 斜体 / 三种清单（含勾选框）/ 内嵌图片，所见即所得（U2/U3）。
3. 贴图走 D3 blob 路径（doc 内是 `stickynote-blob://` 引用，非 base64），本地能解密显示。
4. 便签可钉为桌面便利贴（always-on-top），关窗即存。
5. 打 tag、按 tag 过滤、标题搜索、最近编辑排序可用。
6. 两台设备经 SAS/QR 配对后：index 清单先同步可见，打开某便签拉正文，**勾选框状态在两端一致**，离线各改一处后联网 CRDT 合并不丢数据。
7. 本地库 SQLCipher 加密 + DEK 在 OS keychain；同步全程 relay 只见密文。
8. macOS 菜单栏常驻（无 Dock）+ Windows 托盘常驻，均能跑通上述路径。

> **MVP 范围警戒线**：以下绝不混入 MVP——回收站 UI、正文全文搜索、应用锁、便利贴颜色/位置同步、同步状态精细指示、单层 folder、awareness、recovery key 助记词、单便签锁、Gk 轮换矩阵。它们是 v1/later。

阶段顺序建议（降低风险的实现序，细化排期见第 10 章）：(1) 外壳骨架；(2) 本地单机闭环（Tiptap + Yjs + SQLCipher + KeyHierarchy，不接同步）；(3) 富文本 must 集 + 勾选框 + 贴图 blob 本地路径；(4) 组织/搜索/Pin/便利贴 must 集；(5) 同步层（`SyncProvider` + secsync + relay + 配对）；(6) 打包/签名/分发。把同步放最后是因为它依赖外部组件；前 4 步做完已是一个可用的单机加密便签 app（MVP 的安全中间态，有独立价值）。

---

# 第 2 章 — 系统架构与组件拓扑

> **一句话定位**：真值源活在 webview 的 Yjs doc（每条便签一个 doc + 一个 index doc）；Rust 外壳只做不透明字节的 at-rest 持久化、密钥托管、blob 协议与系统集成；自托管 VPS relay 只见密文，按 Document ID 路由 + 暂存加密 blob。

## 2.1 总体架构（设备 ↔ relay ↔ 设备）

```
┌──────────────────────────── Device A (macOS, Tauri 2) ────────────────────────────┐
│   ┌─────────────────────── webview (WKWebView) ───────────────────────┐            │
│   │  UI 层  (便签清单 / 桌面便利贴小窗 / 设置 / 配对)                    │            │
│   │  编辑器层  Tiptap (ProseMirror)  ── y-prosemirror ──┐               │            │
│   │  CRDT 层  Y.Doc(note=UUIDv7)  +  Y.Doc(index)       │ Y.XmlFragment │            │
│   │  同步层  SyncProvider(secsync 实现) + Awareness      │               │            │
│   │  加密胶水  secsync: Snapshot/Update 切分 + AEAD + ED25519 签名       │            │
│   └───────────┬──────────────────────────────┬────────────────────────┘            │
│   IPC (Tauri invoke / event / custom scheme)  │  WebSocket (密文帧)                  │
│   ┌───────────┴──────────────┐                │                                     │
│   │  Rust 核心 (tauri::App)   │                │                                     │
│   │  存储层  SQLite+SQLCipher │                │                                     │
│   │  加密层  KeyHierarchy     │                │                                     │
│   │  系统集成 nspanel/tray/   │                │                                     │
│   │          keychain/blob 缓存│                │                                     │
│   └──────────────────────────┘                │                                     │
└───────────────────────────────────────────────┼────────────────────────────────────┘
                                                 │  ws(s)://relay  (只有密文 + 路由元数据)
                                                 ▼
                         ┌───────────────────────────────────────────────┐
                         │   VPS relay  (Node secsync-server, stateless) │  ← D7
                         │  + 独立 blob 暂存小服务 (PUT/GET by blobId)    │
                         │  • 按 Document ID 分房广播 (含发送者回执)      │
                         │  • secsync snapshot/update 帧中转 (不解密)     │
                         │  • 只 peek 路由字段 (docId/seq/len)，永不读 ct │
                         │  无密钥 · 无明文 · 可见元数据=docId列表+活跃度  │
                         └───────────────────────┬───────────────────────┘
                                                 │  广播密文帧
                  ┌──────────────────────────────┼──────────────────────────────┐
                  ▼                                                              ▼
   ┌──────────────────────────────┐                          ┌──────────────────────────────┐
   │ Device B (Windows, WebView2) │   …… 同结构 ……            │ Device C (macOS/Win)          │
   │ tray + 无边框窗口 / DPAPI     │                          │                               │
   └──────────────────────────────┘                          └──────────────────────────────┘
```

> **评审修正（relay 语言标注）**：relay = **Node `secsync-server`**（D7），不是确定的 Go。原 02 章把 relay 画成确定的 Go(stateless) 并给 Go 房间/blob 结构体骨架——那是核心组件语言未决却被当已决。本方案：MVP 走 Node secsync-server + 独立 blob 服务；下文 §2.4 的「复用 clipsync Go hub」骨架**仅当走自建 Yjs-on-VPS fallback 时成立**，已就地标注为伪复用警示。

**信任边界**：虚线左侧（webview + Rust 核心，同一进程内的同一台设备）是可信明文域；跨过 WebSocket 进入 relay 即进入零信任域，relay 之后看到的一切都是密文 + 不可避免的路由元数据。配对信任锚走带外 SAS（S3），不经过 relay。

## 2.2 数据流：本地编辑 → 加密 → relay → 应用到对端

```
[本地编辑] 用户在便利贴里打字 / 勾选 / 贴图
   │
   ▼ (webview)
[编辑器层] Tiptap 产生 ProseMirror transaction
   │  y-prosemirror 把 tr 映射成 Y.XmlFragment 变更
   ▼
[CRDT 层] Y.Doc(noteId) 触发 'update' 事件 → 增量 Uint8Array (小 op)
   │
   ├──────────────────────────────────────────────► [存储层/at-rest]  (并行旁路)
   │   invoke('persist_update', {docId, update})         Rust: 不解析,把 Yjs update
   │                                                      明文字节存进 SQLCipher 整库
   │                                                      (整库 db_key 加密, 无字段级 AEAD)
   ▼ (同步层)
[secsync] 把 Yjs update 累积 → 切成 Update(增量) 或周期 Snapshot(全量压缩)
   │  每帧: XChaCha20-Poly1305-IETF AEAD 加密 (per-doc 传输 key, HKDF(Gk,"t:doc:"||docId))
   │         + ED25519 签名 (本设备身份, S3)
   ▼
[传输] WebSocket 发送密文帧 {type, docId, seq, ct, sig, pubkey}
   │
   ▼  ════════════ 信任边界 ════════════
[relay] peek 路由字段 (docId/seq/ct_len) → 分配房间游标 → 广播到 docId 房间
   │      ★ 永不解密 ct，永不读签名内容，只 atomic 递增 cursor + fan-out
   ▼  广播密文帧 (含发送者回执 ack)
   │  ════════════ 信任边界 ════════════
[对端 secsync] 收密文帧 → ED25519 验签 → AEAD 解密 → 得到 Yjs update 字节
   ▼
[对端 CRDT 层] Y.applyUpdate(ydoc, update)  ★ CRDT 自动合并, 无 LWW 丢数据
   ├──────────────────────────────────────────────► [对端存储层] 同样 persist_update 落盘
   ▼ (y-prosemirror)
[对端编辑器层] Y.XmlFragment 变更 → ProseMirror transaction → 重渲染
   ▼
[对端 UI] 便利贴/清单实时更新
```

**图片走旁路（D3）**：贴图时正文 doc 里只写入一个 ProseMirror image node，`src = stickynote-blob://<blobId>`；二进制本体不进 CRDT，而是本地 per-blob 传输 key 加密 → `blobId = BLAKE2b-256(ciphertext)` → 经 `SyncProvider.putBlob` 分块上传到 relay blob 暂存。对端拿到引用后按需 `getBlob` 拉密文、本地解密、经自定义 scheme handler 喂给 `<img>`。

**离线编辑**：断网时链路在 `[secsync]` 处中断，但 `[CRDT 层] → [存储层]` 旁路照常工作。复网后 secsync 拉取缺失的 snapshot/update，Yjs CRDT 自动合并，不照搬 HLC LWW。

## 2.3 client 内部分层（职责 + 接口）

| 层 | 域 | 职责 | 不做什么 |
|---|---|---|---|
| UI 层 | webview | 便签清单、便利贴小窗、配对 SAS 流、设置、tag 过滤视图 | 不直接碰密钥、不直接连 relay |
| 编辑器层 | webview | 富文本编辑；ProseMirror schema 定义 block 节点 | 不自己做并发合并 |
| CRDT 层 | webview | 每条便签一个 `Y.Doc` + 一个 index `Y.Doc`；产出/应用 update 字节 | 不做加密、不连网、不落盘 |
| 同步层 | webview | 打开/关闭 per-doc 同步会话；awareness；blob put/get；**唯一接触 secsync 的层** | 不暴露 secsync 类型给上层（S4） |
| 加密胶水 | webview（secsync 内） | Snapshot/Update 切分、AEAD、ED25519 签名 | 不管 at-rest |
| 存储层 | Rust | 把 webview 发来的 Yjs update 明文字节存进 SQLCipher 整库；启动时回灌；compaction | 不解析 CRDT、不做网络 |
| 加密层（at-rest） | Rust | `KeyHierarchy`：keychain 取 DEK → 解 KEK → 派生 db_key / blob 缓存 key | 不碰传输 group key 生命周期 |
| 系统集成层 | Rust | nspanel/Accessory、tray、`stickynote-blob://` scheme handler、blob 缓存、单实例/自启 | 不渲染、不编辑 |

### 2.3.1 关键 IPC 接口（Rust ↔ webview 契约）

```rust
// 存储层 —— Rust 永不解析 update 内容，只整库加密落盘 / 解密回灌
#[tauri::command] async fn persist_update(doc_id: String, kind: DocKind, update: Vec<u8>) -> Result<()>;
#[tauri::command] async fn load_doc(doc_id: String) -> Result<Vec<Vec<u8>>>; // 段密文已解密成 Yjs 字节
#[tauri::command] async fn list_docs() -> Result<Vec<DocMeta>>;
#[tauri::command] async fn compact_doc(doc_id: String, full_state: Vec<u8>) -> Result<()>;

// blob 缓存（at-rest 加密，不进 SQLCipher 库）
#[tauri::command] async fn blob_cache_put(blob_id: String, ciphertext: Vec<u8>) -> Result<()>;
#[tauri::command] async fn get_blob_plain(blob_id: String) -> Result<Vec<u8>>; // 只喂 scheme handler

// 加密层 —— 解锁 + 配对（密钥永不过 webview 边界明文）
#[tauri::command] async fn unlock(password: Option<String>) -> Result<UnlockState>;
#[tauri::command] async fn pairing_begin() -> Result<PairingOffer>;
#[tauri::command] async fn pairing_join(sas: String, offer: PairingOffer) -> Result<()>;
```

`DocKind = "note" | "index"`。传输用的 group key (`Gk`)、per-doc 传输 key 派生发生在 webview 内 secsync（同步层），at-rest 的 db_key 在 Rust 加密层——两套密钥分离同源（D4），不互相导出明文。

### 2.3.2 同步抽象层接口（S4，唯一接触 secsync 处）

除 `secsyncProvider.ts` 一个实现文件外，任何文件不得 `import` secsync。同步层对上只暴露：

```ts
const session = provider.openDoc(docId, ydoc, perDocKeys, { onAwareness, onError });
session.status();   // 'offline' | 'connecting' | 'online'
session.close();
await provider.putBlob(blobId, ciphertext);
const ct = await provider.getBlob(blobId);
```

## 2.4 relay 部署拓扑与便签新增能力

**MVP 部署（D7）**：单台 VPS 跑官方 Node `secsync-server`（无状态，per-document 房间）+ 一个独立的 blob 暂存小服务（PUT/GET by blobId + 分块续传 + TTL/keepalive）。TLS 终止复用 clipsync 的 Caddy/nginx 反代。鉴权用 shared device token（hello/连接校验）。

> **⚠️ 评审标注（伪复用警示）**：下面这套「复用 clipsync Go hub 骨架」**仅当 S-2 spike 判定 secsync 不可用、转走自建 Yjs-on-VPS fallback 时才成立**。MVP 走 Node secsync-server 时，房间/blob 由 secsync-server 与独立 blob 服务承担，不复刻 Go hub。保留此骨架是为 fallback 留设计，不是 MVP 路径。

```go
// 【仅 fallback：自建 Yjs-on-VPS 时】房间从 account 单房 → (group, docId) 多房
type room struct {
    mu       sync.Mutex
    cursor   uint64
    subs     map[*conn]bool
    snapshot []byte    // 最近一个 Snapshot 帧 (密文), 新订阅者补
}
type group struct {
    mu    sync.Mutex
    rooms map[string]*room          // docId -> room
    blobs map[string]*blobEntry     // blobId -> 暂存密文 + TTL
}
```

**blob 暂存（D3，独立服务）**：内容寻址 `blobId = BLAKE2b-256(ciphertext)`，relay 上传时校验 hash 一致性（防伪），仍不读明文。TTL + `blob_keep` keepalive，引用计数在 webview 端基于 CRDT 算，relay 侧保守 GC（晚删不错删）。GET 是「按 blobId 拉取」（懒加载图片），不是连接即全量补发。

**relay 元数据暴露（已知威胁面）**：relay 能看到 `docId` 列表（UUIDv7，泄露大致创建时刻）、各 doc 活跃度/帧数、`blobId`（密文 hash，不泄露明文图）、`ct` 长度、客户端 ED25519 公钥、secsync clock。正文/标题/tag/图片本体全 E2EE。

## 2.5 复用 vs 新增 一览

| 部件 | 复用既定结论 | 便签新增 |
|---|---|---|
| CRDT | Yjs 选型（D1）、`y-prosemirror` | 每条便签独立 doc + index doc 编排（D2） |
| 同步胶水 | secsync（AEAD + ED25519 + Snapshot/Update）、`tiptap-extension-y-awareness` | `SyncProvider` 抽象层（S4） |
| 加密原语 | clipsync `crypto.rs`：HKDF 派生、XChaCha20-Poly1305、X25519 配对 | per-doc/per-blob 传输 HKDF info（`t:` 前缀）；DEK→KEK→db_key 层级（D4） |
| 配对 | clipsync X25519 握手、SAS 防 MITM | ED25519 身份喂 secsync 签名层；成员变更需现有设备签名（S3） |
| relay | **官方 Node secsync-server（D7）**；fallback 才用 clipsync Go hub | 独立 blob 暂存服务（内容寻址 + TTL + keepalive） |
| 存储 | SQLite 单文件 + SQLCipher（S5） | per-doc update 字节 + compaction；blob 缓存独立加密不进库 |
| 外壳 | Tauri 2、nspanel/Accessory、tray、cargo-xwin/crt-static、签名 notarization | `stickynote-blob://` 自定义 scheme handler（D3） |

## 2.6 启动与运行时序

```
1. 进程起 → 系统集成层建 nspanel(macOS)/tray(Win)，注册 stickynote-blob:// scheme
2. Rust 加密层 unlock(): keychain 取 DEK → 解 KEK → 派生 db_key
3. 存储层用 db_key 开 SQLCipher 库 → list_docs()
4. webview 加载 → 先 load_doc(indexDocId) → applyUpdate 重建 index doc → 渲染便签清单
5. 同步层 provider.openDoc(indexDocId, ...) 上线 → secsync 拉 index 的缺失 snapshot/update
6. 用户打开某便签 → load_doc(noteId) 回灌该 note Y.Doc → 编辑器层挂 Tiptap
                  → provider.openDoc(noteId, ...) 订阅该 docId 房 → 实时协同
7. 便签里有图 → image node 的 stickynote-blob://<blobId> 触发 scheme handler
              → blob 缓存命中则解密喂 <img>；未命中则 provider.getBlob 拉密文→解密→缓存
8. 编辑产生 Yjs update → 并行: (a) secsync 加密上行 relay  (b) persist_update 落盘
9. 周期: webview 算 compact 全量 → compact_doc 替换 update log，控制 SQLite 增长
```

---

# 第 3 章 — 数据模型与 CRDT schema

> 宪法红线（逐条遵守）：CRDT=Yjs 活 webview，Rust 永不解析（D1）；每便签独立 doc + index doc，正文不进 index（D2/S1）；图片=content-addressed 加密 blob，doc 内只存引用，blobId=BLAKE2b-256(密文)（D3/S6）；tag 多对多 + 单层 folder，不做嵌套（S2）。

## 3.0 数据分层总览

| 层 | 真值源 | 是否 CRDT | 是否 E2EE 同步 | 落地形态 |
|---|---|---|---|---|
| **note 正文** | webview 内 `Y.Doc`（每便签一个） | 是（`Y.XmlFragment`） | 是（secsync per-doc 流） | SQLite `doc_updates` 行存 update 字节 |
| **便签清单元数据** | webview 内 index `Y.Doc`（全局一个） | 是（`Y.Map` 等） | 是（secsync 独立流） | SQLite `doc_updates` 行（kind=`index`） |
| **附件二进制** | content-addressed 加密 blob | 否（不可变，只引用进 CRDT） | 是（relay blob 暂存，只见密文） | 本地缓存（per-blob-cache key 加密）+ relay 暂存 |
| **本地纯派生态** | 由上面三层计算得出 | 否 | 否 | SQLite 物化视图/缓存表，可随时重建 |

关键原则：**凡是要在多设备间收敛的事实都进某个 Yjs doc；凡是能从 Yjs doc 计算出来的（全文搜索索引、tag 计数、列表排序结果）都是本地派生态**，存 SQLite 只为查询性能，丢了能重建，不参与同步。

```
                         ┌──────────────────────────────────────────┐
   webview (真值源)       │  index Y.Doc (1 个, ID=建组随机 UUIDv7)    │
                         │   ├ notes:   Y.Map<noteId, NoteMeta>      │  ← 清单元数据/排序/置顶/窗口
                         │   ├ tags:    Y.Map<tagId, TagMeta>        │  ← tag 定义 (含 folder 特殊 tag)
                         │   └ noteTags:Y.Map<noteId, Y.Array<tagId>>│  ← 多对多关联
                         └──────────────┬───────────────────────────┘
            ┌───────────────────────────┼───────────────────────────┐
            ▼                           ▼                           ▼
   ┌─────────────────┐        ┌─────────────────┐        ┌─────────────────┐
   │ note Y.Doc      │        │ note Y.Doc      │  ...   │ note Y.Doc      │   每便签一个
   │ id=UUIDv7       │        │ id=UUIDv7       │        │ id=UUIDv7       │
   │  └ "content":   │        │  └ "content":   │        │  └ "content":   │
   │     XmlFragment │        │     XmlFragment │        │     XmlFragment │  ← Tiptap/PM 文档
   └───────┬─────────┘        └─────────────────┘        └─────────────────┘
           │ image node src = stickynote-blob://<blobId>
           ▼
   ┌─────────────────────────────────┐
   │ blob (content-addressed)        │  本地缓存(加密) + relay 密文暂存
   │ blobId = BLAKE2b-256(ciphertext)│  不进 CRDT, 不可变, 天然去重
   └─────────────────────────────────┘
```

## 3.1 核心实体与关系

```
Workspace (隐式, 单一)
   ├──* Device ────────── 每设备 ED25519 身份 (S3), 进 group 名册
   ├──1 IndexDoc ───────── 全局清单元数据 (Yjs)
   │       ├──* Note (NoteMeta 在 index, 正文在独立 note doc)
   │       │      └──* Tag   (多对多, noteTags 关联)
   │       │      └──1..* Attachment (引用, src=blob://)
   │       └──* Tag (含 folder=单层特殊 tag, S2)
   └──* Blob (content-addressed, 被 Attachment 引用, 跨 note 去重)
```

逻辑模型（TypeScript interface）：

```ts
interface Workspace {
  schemaVersion: number;
  groupId: string;              // 一次配对产生的 group 标识 (对 relay 可见, 不含明文)
  indexDocId: string;           // ★ 建组随机 UUIDv7 (S1, 与 Gk 解耦), 存 meta
  createdAt: number;
}
interface Device {
  deviceId: string;             // UUIDv7, 对 relay 可见
  ed25519PublicKey: string;     // base64; secsync 签名身份, 进 group 名册
  name: string;                 // 用户可读名, E2EE
  addedAt: number;
  addedBySig: string;           // 现有设备对该成员加入的 ED25519 签名 (名册权威不靠 relay, S3)
  revoked: boolean;
}
interface NoteMeta {
  id: string;                   // UUIDv7, 同时是 note doc 的 Document ID 与 SQLite 主键
  titleSummary: string;         // 标题/首行摘要 (清单渲染用, 由正文派生回写)
  createdAt: number;
  updatedAt: number;            // 最近编辑 (CRDT 收敛后 max 合并, §3.2)
  pinned: boolean;
  color: NoteColor;
  window: NoteWindow | null;    // 桌面便利贴位置/尺寸
  trashedAt: number | null;     // 软删除墓碑
  sortKey: string;              // fractional-index 字符串
}
type NoteColor = 'yellow'|'pink'|'green'|'blue'|'purple'|'gray'|'white';
interface NoteWindow { x:number; y:number; w:number; h:number; display?:string; collapsed?:boolean; }
interface TagMeta {
  id: string; name: string;     // name E2EE
  kind: 'tag' | 'folder';       // folder = 单层、对 note 互斥的特殊 tag
  color?: NoteColor; createdAt: number; deletedAt: number | null;
}
interface AttachmentRef {       // note doc 内 image/file node 的 attrs 形状
  blobId: string;               // = BLAKE2b-256(ciphertext) (D3/S6)
  mime: string; size: number;   // size = 明文字节
  width?: number; height?: number; name?: string;
  keyCtx: string;               // per-blob 传输 key 派生上下文 (HKDF info, "t:blob:<blobId>")
}
interface BlobRecord {
  blobId: string; mime: string; size: number;
  localPathEnc: string | null;  // 本地加密缓存路径 (null = 仅 relay)
  uploaded: boolean; ttlAt: number | null; refcountHint: number;
}
```

实体到层的落点：`Workspace`→SQLite `meta`（不同步）；`Device`→index doc `devices` + 本地 `meta`（同步）；`NoteMeta`→index doc `notes`（同步）；note 正文→独立 note doc `content`（同步）；`TagMeta`/关联→index doc `tags`/`noteTags`（同步）；`AttachmentRef`→note doc 内 image/file node attrs（随正文同步）；`BlobRecord`→SQLite `blobs` + relay 暂存（二进制走 relay，元数据本地派生）。

## 3.2 CRDT 文档结构

**每便签一个 note doc**：

```ts
const ydoc = new Y.Doc({ guid: noteId /* UUIDv7 */ });
const fragment = ydoc.getXmlFragment('content');   // 固定 key "content"（y-prosemirror 默认绑定 key）
```

note doc **不**在内部存 NoteMeta——这些全在 index doc（清单渲染要在不解密正文的前提下完成，D2 懒加载刚需）。`updatedAt` 真值在 NoteMeta（index doc），由编辑 note doc 的那次操作同事务回写 index。

**`Y.XmlFragment` ↔ Tiptap 映射**（`y-prosemirror` 全自动，不手写）。锁定的 schema 节点集：

| Tiptap/PM node | nodeName | 子结构 | 备注 |
|---|---|---|---|
| `heading` | `heading` | inline* | attrs: `level:1\|2\|3` |
| `paragraph` | `paragraph` | inline* | 默认 block |
| `bulletList`/`orderedList` | 同名 | `listItem+` | orderedList attrs: `start` |
| `listItem` | `listItem` | `paragraph block*` | |
| `taskList` | `taskList` | `taskItem+` | 勾选清单 |
| `taskItem` | `taskItem` | `paragraph block*` | attrs: `checked:boolean` ← 勾选框状态 |
| `image` | `image` | atom | attrs: `src=stickynote-blob://...` |
| `file`（自定 atom） | `file` | atom | 非图片附件 |
| `codeBlock` | `codeBlock` | text* | attrs: `language?` |
| `horizontalRule` | `horizontalRule` | atom | 可选 |
| `text` | `Y.XmlText` | — | 文本叶子 |

inline marks（落 `Y.XmlText` formatting attributes，`y-prosemirror` 管理）：`bold`/`italic`/`underline`/`strike`/`code`/`link`(attrs `href`，随正文 E2EE)/`highlight`(可选)。

> **正确性事实**：marks 并发合并由 `y-prosemirror` + Yjs `Y.XmlText` formatting attribute 模型处理，不手搓。Peritext 论文指出的「并发加粗 `The fox`/`fox jumped` 让 `fox` 丢加粗」在 Yjs+ProseMirror 成熟绑定里已工程化覆盖——这是 D1 不选裸 Peritext / Automerge+自搓 block 的核心理由。

便签正文示例（`Y.XmlFragment` 伪 XML）：

```xml
<heading level="1">买菜清单</heading>
<paragraph>这周要买的：</paragraph>
<taskList>
  <taskItem checked="true"><paragraph>鸡蛋</paragraph></taskItem>
  <taskItem checked="false"><paragraph>牛奶</paragraph></taskItem>
</taskList>
<image src="stickynote-blob://b7c3...e1" mime="image/png" w="800" h="600" keyCtx="t:blob:b7c3...e1"/>
<paragraph>备注 <text bold="true">重要</text>：周日前买完</paragraph>
```

**index doc 的 CRDT schema**（用 `Y.Map` 套 `Y.Map`，不用普通 JS 对象，才能字段级 CRDT 合并）：

```ts
const idx = new Y.Doc({ guid: indexDocId });  // indexDocId = 建组随机 UUIDv7 (S1)
const notes    = idx.getMap<Y.Map<unknown>>('notes');     // noteId -> Y.Map(NoteMeta)
const tags     = idx.getMap<Y.Map<unknown>>('tags');      // tagId  -> Y.Map(TagMeta)
const noteTags = idx.getMap<Y.Array<string>>('noteTags'); // noteId -> Y.Array<tagId>
const devices  = idx.getMap<Y.Map<unknown>>('devices');   // deviceId -> Y.Map(Device)
const meta     = idx.getMap<unknown>('meta');             // schemaVersion 等
```

并发语义：新建 note=`notes.set(id, meta)`（并发新建不同 id 不冲突）；删除 note=设 `trashedAt`（墓碑，不 delete）；打标=`noteTags.get(noteId).push(tagId)`（读侧去重）；folder 互斥不在 CRDT 强制，读侧取「最后一个 folder」展示。

## 3.3 note 唯一 ID、索引维护与一致性

note ID = UUIDv7（离线生成、时间有序、不含明文）。**index doc ID = 建组随机 UUIDv7（S1，存 meta，与 Gk 解耦）**；blobId = BLAKE2b-256(ciphertext)（D3/S6）。

清单真值 = index Y.Doc（CRDT）；本地派生 = SQLite `note_index` 表（index doc 的物化投影，单向 CRDT→SQL 刷新，丢了可全量重建）。绝不反向（UI 改置顶→改 index doc→observe→更新 cache），杜绝双真值。

`updatedAt` 并发：`Y.Map` 同 key 并发写是 LWW——这里可接受（`updatedAt` 只是展示时间戳，正文真值由 note doc CRDT 收敛不丢）。读侧 `max(local, remote)` 兜底。

排序用 fractional index 字符串（`NoteMeta.sortKey`），插入只改一个字段、并发拖拽 update 极小。`window`（便利贴位置）整体替换即可（单设备语义、并发少）。

删除/墓碑统一约定：note 用 `trashedAt`（墓碑 >30 天 → 本地清 + blob GC，relay 让 TTL 过期）；tag 用 `deletedAt`（墓碑）；tag 关联从 `noteTags` 移除（Yjs Array 删除安全）；device 用 `revoked`（墓碑 + 撤销签名）；blob 靠引用计数 GC。**同步语义里只加不删（墓碑），物化删除是本地后台行为**。

## 3.4 附件数据模型（D3）

引用进 CRDT，二进制不进 CRDT。便签里的图片 = note doc 内 ProseMirror `image`/`file` atom node，attrs 携带 blob 引用（`src="stickynote-blob://<blobId>"`，绝不内嵌 base64/data-URL）。

blob 写入流程（webview 端组织）：

```
本地选图/粘贴 → plaintext bytes
   ▼
① 派生 per-blob 传输 key:  k_blob = HKDF(Gk, "t:blob:" || BLAKE2b-256(plaintext))   (第 8 章)
   ▼
② 加密:  ciphertext = XChaCha20-Poly1305-IETF(k_blob, nonce, plaintext)
   ▼
③ 寻址:  blobId = BLAKE2b-256(ciphertext)   ← 对【密文】hash (D3/S6, 防已知图片指纹)
   ▼
④ 本地缓存:  写加密缓存文件 (per-blob-cache key = HKDF(KEK,"a:blobcache:"||blobId), at-rest) + SQLite blobs 行
   ▼
⑤ 上传 relay:  putBlob(blobId, ciphertext)  经 SyncProvider (S4), 分块续传复用 stash chunk
   ▼
⑥ 引用进 CRDT:  note doc 插入 image node, src=stickynote-blob://<blobId>, 同事务
```

> **评审修正（确定性 nonce 限定 + 不变量）**：①②③ 要让「同图去重」，相同明文须产出相同密文 → per-blob key 派生须**确定性**（基于明文内容 hash 作 HKDF info），nonce 也从该 key 确定性派生。这与第 7 章「nonce per-key 不复用」表面冲突，实际安全——但必须显式声明不变量（写进第 8 章 §8.6）：
>
> **确定性 (key, nonce) 仅限 blob 这一条加密路径**，且其安全前提是「每个 per-blob key 在其生命周期内只加密唯一且固定的明文（该图本身）」——单个明文确定一个 key，永远只加密一份，不存在同 key 多 nonce。**doc update / snapshot / index / awareness 一律用随机 nonce**。实现者绝不可把确定性 nonce 推广到其它路径（否则真的 keystream 复用 + Poly1305 nonce-misuse 灾难）。
>
> 注：第 7 章 TM-13 的「已知图片指纹」威胁已由「blobId=hash(密文) 而非 hash(明文)」缓解；同组内同图去重 → relay 知「组内两条便签引用同一 blob」（弱关联，可接受）。

blob 读取（webview 渲染）：`<img src="stickynote-blob://...">` → Tauri `register_uri_scheme_protocol` 拦截 → Rust handler 查 SQLite blobs → 命中本地缓存则解密返回明文字节（内存流，不落明文磁盘，`Cache-Control: no-store`）；否则 `getBlob` 从 relay 拉密文 → k_blob 解密 → 写本地缓存 → 返回。

blob 生命周期/GC：引用计数权威 = 扫 CRDT（webview，离线可做）；`refcountHint` 只是缓存提示。本地 GC：某 blobId 在所有活跃 note doc 无引用且无墓碑可恢复 → 宽限期（7 天）后删本地缓存。relay GC：设 TTL + 客户端 keepalive 续期；保守晚删不错删。

> **评审标注（gap：跨设备 blob GC 安全删除判定）**：多设备并发删/贴同图时「引用归零」的全局确认协议未设计——「宁可晚删」缓解误删，但未解决「被引用却因某设备长期离线没 keepalive 而被删」的活性问题。列第 11 章未决问题；M8 实现 GC 时须定义保守阈值（如：仅当 TTL 远超所有设备最大离线窗口估计才真删）。

## 3.5 富文本 CRDT 三模型对比（选型落地）

| 维度 | **Yjs（XML 树）← 本项目** | Automerge（spans+blocks） | Peritext（inline-only，参考） |
|---|---|---|---|
| 文档表示 | `Y.XmlFragment` 原生树（block 一等公民） | 文本序列+格式 spans+block markers（后补） | 文本序列+inline 注解（不含 block） |
| block 结构 | 原生 | 需 markers 模拟 | **不覆盖** |
| 与 Tiptap 绑定 | **官方 `y-prosemirror`** | 无官方（社区不成熟） | 无 |
| 运行侧 | webview，Rust 只存字节 | 可 Rust，但要文档桥 | 实验性 |
| secsync 支持 | 是（自带 awareness 扩展） | 是 | 否 |
| 单人维护成本 | 低 | 中-高 | 不可用 |

选 Yjs。落地：Tiptap `Collaboration` 扩展接 `ydoc.getXmlFragment('content')`；正文真值在 webview；Rust 只存字节（compaction 的字节合并在 webview worker，Rust 不解析）；启动回灌 `Y.applyUpdate`；block 并发正确性免费拿。

## 3.6 schema 版本与迁移

`meta.schemaVersion`（index doc）+ SQLite `meta.schema_version` 双记。Tiptap schema 演进规则：新增节点/mark 必须向后兼容——旧客户端遇未知 `nodeName` 保留为不可编辑占位而非丢弃。破坏性变更（改字段含义/删节点类型）需 bump schemaVersion + 写迁移；CRDT doc 就地迁移成本高，节点集尽量一次锁定。

---

# 第 4 章 — 同步协议与 E2EE

> secsync 事实核验（2026-06，来自 secsync.com/docs 与 nikgraf/secsync）：**无正式 release（仍 beta，main 439 commits）**；AEAD=`xchacha20poly1305_ietf`（libsodium）；签名=ED25519；消息哈希用 BLAKE2b 后签名；四核心概念=Document/Snapshot/Update/EphemeralMessage；客户端入口=`useYjsSync` 状态机（无 React 时用 `createSyncMachine`）；服务端=`secsync-server` 的 `createWebSocketConnection`（5 个回调）。

## 4.0 本章在系统中的位置

职责切分（不可越界）：webview 持有活的 Y.Doc（真值源）、跑 secsync 状态机、awareness、引用计数（不直接 import secsync 类型到业务代码，只能在 `SyncProvider` 实现内）；Rust 外壳 at-rest 加密落盘 Yjs **明文** update 字节、blob 缓存加解密、keychain、配对 X25519 握手（永不解析 CRDT、永不持有第二份真值）；relay = **Node secsync-server**（D7），per-document 房间广播密文、blob 暂存（永不见明文、永不当成员名册权威）。

## 4.1 Snapshot + 增量 Update 模型

便签是长生命周期文档，一篇几页的便签可能累计上千个 Yjs op。secsync 的 Snapshot 把「某时刻整篇 CRDT 文档」压缩进一条密文：打开时下载 1 个 Snapshot + 它之后的少量增量 Update，而不是回放全部历史。这是 D2 懒加载形态的性能地基。

```
Document (= 一个 note doc 或 index doc, Document ID = UUIDv7, S1)
  └── Snapshot N         整篇 CRDT 的压缩密文 (Yjs.encodeStateAsUpdateV2)
        ├── Update N.0 ... Update N.k    (counter, k 达阈值 → 生成 Snapshot N+1)
  └── Snapshot N+1        以 N 的 proof 链接 (parentSnapshotProof)
  EphemeralMessage        不进文档历史，用于 awareness（光标/在线）
```

每条便签 = 一个独立 Document（D2），各自跑一条 Snapshot→Update 链。

**何时创建新 Snapshot**：`shouldSendSnapshot({ snapshotUpdatesCount })` 返回 `snapshotUpdatesCount >= 阈值`。

| doc 类型 | 阈值 | 理由 |
|---|---|---|
| note doc | **300** | 文档版改动多 |
| index doc | **150** | 清单元数据改动小而频繁，低阈值让单快照回放更快 |

> **评审修正（阈值论证措辞）**：300/150 是**未经本项目 profiling 的占位值**（300 源于 secsync 文档示例，secsync 是 beta，论据偏弱；150 是拍脑袋）。保留作初始常量，但 M6 后用 S-1 spike 拿到的回灌耗时数据回填校准。别提前优化——放进 provider 实现的一个 `const`，不外泄业务层。

**额外非计数触发**：成员变更后强制新 Snapshot（撤销设备 → 轮换 Gk → 旧 Snapshot 用旧 key，被撤设备无法解新 Snapshot）；key 轮换后强制新 Snapshot。

**长便签加载策略**：启动先只同步 index doc → 渲染清单；用户点开便签 X → 本地缓存先 `applyUpdate`（立即可编辑/可见）→ 联网并行 `SyncProvider.openDoc(X)` 拉 relay 最新 Snapshot+Update → Yjs CRDT 自动合并；便签内图片懒解密本地缓存，缺失则 `getBlob` 拉 relay，未到位时 UI 显示占位。**关窗即停**：`DocSession.close()` 退订该房间。

## 4.2 加密构造与密钥层级

加密构造（secsync 既定，与 D4/S3 对齐）：

| 项 | 构造 |
|---|---|
| 内容 AEAD | **XChaCha20-Poly1305-IETF**（libsodium）；与 clipsync E2EE 一致 |
| nonce | 24 字节随机，公开随消息走（**blob 路径例外见 §3.4 / 第 8 章 §8.6**） |
| 完整性绑定 | 加密前算 commitment tag = `HMAC(nonce‖ciphertext‖AAD, key)` |
| 消息哈希 | BLAKE2b（对整条消息） |
| 签名 | **ED25519** 对 BLAKE2b 哈希签名，公钥即设备身份（S3） |
| AAD | Snapshot: `{documentId, snapshotId, pubKey, parentSnapshotProof, parentSnapshotUpdateClocks}`；Update: `{documentId, snapshotId, pubKey, counter}` |

密钥层级（两条互不导出、同源于一次配对）：

```
          ┌─────────────── 一次带外 SAS 配对 (S3): X25519 ECDH + SAS 认证防 MITM ──────────┐
          ▼                                                                              ▼
传输线 (secsync E2EE)                                       本地 at-rest 线 (D4, 与传输解耦)
──────────────────────                                      ─────────────────────────────
Group Key  Gk                                                Device Encryption Key  DEK
  │ HKDF(Gk, "t:doc:"||docId)                                  │ 存 OS keychain
  ▼                                                            ▼ 解封
per-doc 传输 key  Kdoc   ◄── 喂 secsync getSnapshotKey       Local Master Key  KEK
  │ (整 doc 用稳定 documentKey)                                │ HKDF
  ▼                                                            ├─ db_key       = HKDF(KEK,"a:sqlcipher")
per-blob 传输 key  Kblob = HKDF(Gk, "t:blob:"||blobId)         └─ blob_cache(b)= HKDF(KEK,"a:blobcache:"||id)
  (加密 blob 密文后上传, D3)
```

> **评审修正（命名消歧 + at-rest 删层）**：传输侧 per-doc 密钥叫 **`Kdoc` / 传输 doc key**（HKDF(Gk,"t:doc:"...)）；at-rest 侧**不再有** per-doc 密钥（webview 交 Rust 的是 Yjs 明文字节，整库 SQLCipher `db_key` 加密）。原方案两者共用 `perDocKey` 标识符已删除。HKDF info 串前缀 `t:`（传输）vs `a:`（at-rest），见第 8 章常量表。

设计要点：`Gk` 与 `KEK` 分离但同源（泄露不双杀，可独立轮换）；secsync `getSnapshotKey`/`getNewSnapshotData` 返回 `Kdoc`（每条便签内容密钥独立，为「未来分享单条」留门）；per-blob key `Kblob=HKDF(Gk,"t:blob:"||blobId)`，`blobId=BLAKE2b-256(ciphertext)`；at-rest 与传输不共用 key（即便偷到本地 SQLCipher 库+db_key，也拿不到 Gk 去冒充同步设备）。

Rust 侧密钥接口（KeyHierarchy，完整规约见第 8 章）：

```rust
pub trait KeyHierarchy {
    fn unlock(&mut self, password: Option<&str>) -> Result<()>;  // keychain 取 DEK → 解 KEK
    fn db_key(&self) -> Zeroizing<[u8;32]>;                       // HKDF(KEK,"a:sqlcipher") → SQLCipher
    fn blob_cache_key(&self, blob_id: &str) -> Zeroizing<[u8;32]>;// HKDF(KEK,"a:blobcache:"||id)
    fn group_key(&self) -> Zeroizing<[u8;32]>;                    // 仅交给 SyncProvider (S4)
    fn rotate_kek(&mut self) -> Result<()>;                       // 独立轮换 (D4)
}
```

```ts
// 传输线，活在 webview（secsync 需 JS 端 key）。从配对得到的 Gk 派生。
interface TransportKeys {
  transportDocKey(docId: string): Uint8Array;   // Kdoc = HKDF(Gk,"t:doc:"+docId)，喂 getSnapshotKey
  transportBlobKey(blobId: string): Uint8Array;  // Kblob = HKDF(Gk,"t:blob:"+blobId)
}
```

> `Gk` 本体只存在 keychain 保护下的本地（Rust 侧封装），webview 启动时通过 Tauri command 取派生后的 per-doc/per-blob 传输 key，`Gk` 原值尽量不长驻 webview 内存。能否「Rust 派生 Kdoc 后只把 Kdoc 给 webview，Gk 全程不出 Rust」是 S-2 spike 必答项（第 11 章）。

## 4.3 多设备配对 / 身份引导（S3）

**设备身份**：每台设备首次启动生成 ED25519 长期身份密钥（私钥进 OS keychain，公钥即设备标识，喂 secsync 签名层）。

**首设备（创建 workspace）**：生成 ED25519 身份 → 生成随机 Gk（经 KEK 封装存本地）→ 生成本地 at-rest 链 DEK→KEK→db_key → 建 SQLCipher 库 → 建 index doc（**Document ID = 随机 UUIDv7，存 meta**，S1）→ 名册 = [id_pk]。

**新设备加入（带外 SAS + X25519 ECDH，复用 clipsync 握手）**：

```
 已有设备 A (有 Gk)                                   新设备 B
 生成临时 X25519 (a_sk,a_pk)                           生成临时 X25519 (b_sk,b_pk)
                          ── 交换 a_pk / b_pk ──►  (relay 中转或二维码; relay 看得到改不了)
 共享秘密 s = ECDH(a_sk,b_pk)                          s = ECDH(b_sk,a_pk)
 SAS = 截断(HKDF(s,"sas"||a_pk||b_pk))                 SAS' = 同式
   ▼  ── 用户带外比对 SAS_A == SAS_B (肉眼/二维码) ──  ▼   (MITM 改 epk → 两端 SAS 不等 → 中止)
 SAS 一致后:
   wrapKey = HKDF(s,"wrap"||a_pk||b_pk)
   A 把 Gk 用 wrapKey AEAD 加密 ── ciphertext(Gk) ──► B 解密得 Gk
   A 把 B 的 id_pk 加进名册, 用 A 的 id_sk 签名名册变更, 广播 (其他设备验签后接纳)
 B: 落地 Gk (经自己新生成的 KEK 封装) → 生成自己 at-rest 链 → openDoc(index) 拉清单 → 按需 openDoc(note)
```

不变量：`Gk` 明文绝不经 relay；SAS 是 MITM 唯一闸（不可跳过）；名册权威在设备端不在 relay（成员变更必须现有设备 ED25519 签名）。

**撤销设备 / 换机**：任一在线设备从名册移除 D.id_pk 签名广播 → 轮换 Gk→Gk'（重新派生所有 per-doc/per-blob 传输 key）→ 对每个 doc 强制新 Snapshot（用 Gk' 派生新 Kdoc）→ blob 新引用用 Gk' 派生新 Kblob（旧 blob D 已下载的可解，可接受，与文件分享语义一致）。撤销不追求「前向删除已被 D 下载的内容」（做不到），保证的是 D 此后无法解新内容、无法以授权设备身份产出被接纳的改动。

## 4.4 relay 协议

relay 无状态（**Node secsync-server**，D7）。连接：`wss://relay.example/doc/:documentId?sessionKey=...`（每个 Document ID 一个房间订阅）。

```
client → relay:  subscribe / snapshot / update / ephemeral (各带 documentId)
relay → client:  document(进房首发: 最新快照+增量+证明链) / snapshot / update / ephemeral / error
```

relay 校验责任（只看 AAD 明文元数据）：Update 只在「其 snapshotId 对应 Snapshot 已存在且同 client 前序 counter 已存在」时接受；Snapshot 只在「引用的 parentSnapshot 及其全部 Update 已存在」时接受。relay 不解密、不验内容，但转发 ED25519 签名供客户端验签。客户端落地前必须验签 + 验 `parentSnapshotProof` 链。

**blob 暂存接口（独立服务，D3，复用 stash chunk）**：

```
PUT  /blob/:blobId   body=密文分块；支持分块续传；relay 校验 blobId == BLAKE2b-256(收到完整密文) 后落地
GET  /blob/:blobId   返回密文分块（客户端用 Kblob 解密）
POST /blob/keepalive body=[blobId...]，刷新仍被引用 blob 的 TTL；未 keepalive 的按 TTL 过期清理
```

## 4.5 离线编辑 → 重连合并语义（CRDT 自动收敛，无 LWW）

```
离线编辑: webview Y.Doc 照常改 → update 字节
  ├─ Rust 立即 at-rest 加密 append 进 SQLCipher (本地不丢)
  └─ secsync 把未发送 update 收进 pendingChanges (onPendingChangesUpdated 持久化)
重连: openDoc → 拉远端[最新 Snapshot+缺失 Update] → Yjs 把远端与本地(含 pendingChanges)一起 applyUpdate
     → CRDT 自动收敛 → pendingChanges 作为新 Update 上报 (带递增 counter) → counter 达阈值生成新 Snapshot
```

并发正确性：两设备改不同段落都保留（Y.XmlFragment 树各 block 独立合并）；并发加粗/改标题格式正确合并不丢（y-prosemirror 映射 marks，避开 Peritext 缺陷）；index doc 并发新建/删除/打标都保留（tag 是集合，加同幂等、加不同取并集）；同位置并发插入都保留（Yjs YATA 确定性定序）。**没有冲突对话框**——CRDT 自动收敛。

删除/墓碑：便签内容删除走 Yjs tombstone；删整条便签软删除墓碑放 index doc；真删 GC 在墓碑 + 保留期后由本地后台做（联机确认所有设备都见过墓碑后才物理删）。

## 4.6 Awareness / 在线状态（EphemeralMessage）— MVP 关闭

光标位置/在线 = EphemeralMessage（不进文档历史、不持久化）。secsync 自带 `tiptap-extension-y-awareness`。EphemeralMessage 同样 E2EE + ED25519 签名，relay 只见密文。

> **评审修正（MVP 关闭 awareness）**：见第 1 章 §1.4.8。MVP 默认关闭 awareness（单人多设备多半只有自己，且牵出 E2EE 验证、counter 跨会话重放存储等真实成本，非零成本）。**「awareness 是否真走 E2EE」是 S-2 spike 硬验收项**（第 11 章）——若明文中转则光标/选区泄露超出已承认元数据面，须在 provider 自行加密或列 fallback。开启 awareness 列 later。

## 4.7 relay 暴露的元数据与威胁含义

relay 只见密文，但 secsync **不隐藏元数据**——已知、已接受的泄露面。

| relay 可见 | 威胁含义 | 缓解/接受理由 |
|---|---|---|
| Document ID 列表（UUIDv7） | 便签数量、各自大致创建时刻 | ID 不含明文（S1）；正文/标题/tag 全 E2EE |
| 各 doc Snapshot/Update 频率 | 流量分析（最近频繁改某条） | 接受；内容全 E2EE |
| 客户端 ED25519 公钥 | 几台设备、各产出多少改动 | 公钥是设备标识不是身份明文 |
| Update counter（clock） | 某 client 在某 snapshot 下改动次数 | 仅计数 |
| blobId + 大小 + GET/PUT 时序 | 贴了图、图多大、被几条便签引用 | blobId=密文哈希不泄露图像 |

**不可见**：便签正文、标题、tag 名、图片像素、设备间共享的 `Gk`。威胁边界：防住被动/主动恶意 relay；不防端点被攻陷、不防元数据流量分析。

## 4.8 同步抽象接口 `SyncProvider`（S4，应对 secsync beta 风险）

```ts
// 除本接口的 secsync 实现文件外，任何业务代码不得直接 import secsync 类型（S4 铁律）
interface SyncProvider {
  openDoc(docId: string, ydoc: Y.Doc, keys: PerDocKeys, events: SyncEvents): DocSession;
  putBlob(blobId: string, ciphertext: Uint8Array): Promise<void>;
  getBlob(blobId: string): Promise<Uint8Array>;
  pairNewDevice(sas: SasChannel): Promise<DeviceJoinResult>;
  revokeDevice(devicePubKey: string): Promise<void>; // 触发 Gk 轮换 + 强制新 Snapshot
}
interface DocSession { close(): void; status(): 'offline'|'connecting'|'online'; pendingCount(): number; }
interface PerDocKeys {
  snapshotKey: Uint8Array;  // Kdoc = HKDF(Gk,"t:doc:"+docId)，喂 getSnapshotKey
  signatureKeyPair: { publicKey: Uint8Array; privateKey: Uint8Array }; // 设备 ED25519
}
interface SyncEvents {
  onAwareness(states: AwarenessState[]): void;   // MVP 关闭
  onSynced(): void; onPendingChanged(count: number): void; onError(e: SyncError): void;
}
```

secsync 实现骨架（`secsyncProvider.ts`，唯一允许 import secsync 的文件）：用 `createSyncMachine`/`useYjsSync`，配 `getSnapshotKey: async () => keys.snapshotKey`（整 doc 用稳定 Kdoc）、`getNewSnapshotData` 返回 `Y.encodeStateAsUpdateV2(ydoc)` + `publicData:{}`（不放任何明文语义）、`isValidClient` 验设备在名册、`shouldSendSnapshot` 用阈值、`onDocumentUpdated` 交 Rust at-rest 落盘、`onPendingChangesUpdated` 映射离线缓冲。

替换 secsync 的边界（换 provider 须维持）：per-doc 同步语义、CRDT 自动收敛无 LWW、E2EE + 元数据最小暴露；blob put/get 与配对/撤销也在接口内；编辑器/存储/UI 不依赖具体 provider。

## 4.9 与存储层的衔接

```
webview onDocumentUpdated(docId, ydoc) → Y.encodeStateAsUpdate 增量字节
   └─ Tauri command → Rust: 用 SQLCipher db_key 整库加密 append 进 doc_updates 表 (Rust 永不解析 CRDT)
启动/打开便签: Rust 从 SQLCipher 解密该 doc 的[周期 full snapshot 字节 + 之后增量段]
   └─ 回灌 webview Y.applyUpdate 重建 → 再叠加 secsync 拉来的远端
```

Rust 持久化的是 **Yjs 的不透明 update 明文字节**（整库 SQLCipher 加密），与「传输线 secsync Snapshot 密文」是两回事。两条线密钥分离（D4），互不导出。compaction 策略归第 6 章。

## 4.10 实现优先级（务实排序）

| 优先级 | 内容 |
|---|---|
| P0（**仅 S-2 抛弃式 spike**） | 单 doc + **固定 documentKey** + 本地 relay，验证 secsync Snapshot/Update 往返 |
| P0 | `SyncProvider` 接口先行（业务代码只依赖接口） |
| P0 | 配对：单设备创建 workspace + 本地 KeyHierarchy（离线即可用） |
| P1 | 多设备 SAS 配对 + X25519 握手 + 名册签名；index+note 双 doc 路由 + 懒加载；blob 暂存 |
| P2 | awareness（later）；撤销设备 + Gk 轮换 + 强制 Snapshot；墓碑 GC + blob keepalive/TTL |

> **评审修正（P0 固定 documentKey 仅限抛弃式 spike）**：原 04 §10/M6 P0 用「固定 documentKey」（所有 doc 共用一把）与目标态 per-doc `Kdoc` 是两套不兼容密钥模型，且无迁移。本方案明确：**P0「固定 documentKey」仅存在于 S-2 抛弃式 spike，不进任何会保留数据的里程碑**。M6 正式实现第一行就用 per-doc `Kdoc`。M6 验收加一句「P0 spike 数据不保留、不迁移」。不要一上来实现 Gk 轮换矩阵（P2）。

---

# 第 5 章 — 客户端应用架构（Tauri + 编辑器 + 系统集成）

> Rust core ↔ webview 前端的职责划分与 IPC 边界、Tiptap 编辑器集成、macOS 菜单栏 NSPanel 与 Windows tray/无边框便利贴的等价实现、桌面便利贴多窗口模型、全局热键、开机自启、单实例、状态持久化与崩溃恢复。能用平台官方/成熟插件就不自研。

## 5.1 整体分层与职责边界

```
┌─────────────────────────────────────────────────────────────────────┐
│  Rust core (host process)                                            │
│  window/        系统集成            storage/         crypto/          │
│  ├ panel(nspanel)├ tray icon        ├ SQLite(SQLCipher)├ KeyHierarchy │
│  ├ sticky windows├ global-shortcut  │  (Yjs 明文字节,  │ (D4 分层)    │
│  ├ multi-window  ├ autostart        │   整库加密)      │ ├ keychain   │
│  └ position持久化├ single-instance  ├ blob cache(per- │ │  DEK/KEK   │
│                  └ blob:// protocol  │  blob 缓存加密)  │ └ HKDF子密钥 │
│                                      └ compaction      │              │
│  sync/  ── SyncProvider trait(S4): secsync 在 webview 侧, Rust 只代理  │
│            blob put/get(走 relay)                                     │
└───────────────────────▲──────────────────────────┬──────────────────┘
              IPC: invoke(command)    │   emit(event) │
┌─────────────────────────────────────────────────────────────────────┐
│  webview 前端 (TypeScript + 单一 bundle, 多路由)                      │
│  Tiptap(ProseMirror)  Yjs(Y.Doc per note + index doc)               │
│  ├ StarterKit         ├ y-prosemirror 绑定 Y.XmlFragment             │
│  ├ TaskList/TaskItem  ├ secsync provider(藏在 SyncProvider 后)       │
│  ├ Image(blob://)     ├ Y.encodeStateAsUpdate → 交 Rust 落盘          │
│  └ Collaboration      └ (awareness MVP 关闭)                         │
│  UI: 菜单栏清单 / 便利贴编辑器 / tag 过滤 / 配对 SAS                  │
└─────────────────────────────────────────────────────────────────────┘
```

职责分配契约：富文本编辑/CRDT 真值/合并/传输 E2EE 全在 webview；at-rest 加解密/密钥层级/keychain/窗口/tray/热键/blob 协议解密/配对 crypto 原语全在 Rust。**为什么这样切**：编辑器在 webview → 文档真值源必须在 webview；让 Rust 也持有一份 CRDT = 双份真值 + 文档桥，复杂度爆炸。Rust 只做两件机器活：把 webview 发来的 Yjs **明文** update 字节整库加密落盘；启动时解密回灌。

## 5.2 IPC 边界：command 与 event 清单

字节流（Yjs update / blob）通过 `Vec<u8>`/`Uint8Array` 传递，不走 JSON base64。

Command（前端→Rust，有返回值）：

```rust
// 解锁/密钥
#[tauri::command] async fn unlock(app: AppHandle, password: Option<String>) -> Result<UnlockState>;
#[tauri::command] async fn transport_blob_key(blob_id: String) -> Result<Vec<u8>>; // 从 Gk 派生的 per-blob 传输子密钥
// CRDT 持久化
#[tauri::command] async fn load_doc(doc_id: String) -> Result<Vec<Vec<u8>>>;
#[tauri::command] async fn persist_update(doc_id: String, update: Vec<u8>) -> Result<()>;
#[tauri::command] async fn list_doc_ids() -> Result<Vec<DocMeta>>;
// blob
#[tauri::command] async fn blob_put_local(blob_id: String, ciphertext: Vec<u8>) -> Result<()>;
#[tauri::command] async fn blob_get(blob_id: String) -> Result<BlobAvailability>;
#[tauri::command] async fn relay_blob_upload(blob_id: String) -> Result<()>;
#[tauri::command] async fn relay_blob_download(blob_id: String) -> Result<()>;
// 窗口管理
#[tauri::command] async fn open_sticky(doc_id: String) -> Result<()>;
#[tauri::command] async fn close_sticky(doc_id: String) -> Result<()>;
#[tauri::command] async fn save_window_state(doc_id: String, st: WinState) -> Result<()>;
#[tauri::command] async fn toggle_panel() -> Result<()>;
// 配对
#[tauri::command] async fn pairing_start() -> Result<SasCode>;
#[tauri::command] async fn pairing_join(peer_pub: Vec<u8>, sas: String) -> Result<()>;
```

返回 `Result<T, AppError>`，`AppError` 对前端只暴露稳定错误码 + 用户可读消息，绝不暴露内部细节/堆栈。

Event（Rust→前端，单向）：`global-hotkey://new-note`、`global-hotkey://toggle-panel`、`tray://open`、`blob://ready`、`sync://status`、`sticky://focus`、**`sticky://doc-updated`（评审新增，跨窗口同 doc 一致性，见 §5.6）**、`app://second-instance`、`lock://relock`。

IPC 三原则：字节流不走 JSON；**写操作幂等**（`persist_update` 重复提交安全，Yjs update 可重放）；**命令一律 `async`**（Tauri 2 在 Windows 同步 command 里创建窗口会死锁，WebView2 已知问题）。

## 5.3 Tiptap 编辑器集成

```ts
// editor/extensions.ts
export function buildExtensions(ydoc: Y.Doc) {
  return [
    StarterKit.configure({
      history: false,                  // ⚠️ 协同必须禁 StarterKit 内置 History（撤销/重做由 Yjs UndoManager 管）
      heading: { levels: [1, 2, 3] },
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    Image.configure({ inline: false, allowBase64: false }), // ⚠️ 禁 base64，只走 blob://
    Collaboration.configure({ document: ydoc, field: 'content' }),
    // CollaborationCursor / awareness：MVP 关闭，later 再接 tiptap-extension-y-awareness
  ]
}
```

硬约束：`Image.allowBase64:false` + 自定义 paste/drop handler → 图片落盘成 content-addressed blob，节点 `src="stickynote-blob://<blobId>"`（D3）；`StarterKit.history:false` 是协同必踩坑（用 `y-prosemirror` 的 `undo()/redo()` 基于 `UndoManager`）；每条便签第一个 H1 = 便签标题，前端从 `Y.XmlFragment` 抽首个 heading 文本写进 index doc 标题摘要字段。

文档生命周期（打开一条便签）：

```ts
async function openNote(docId: string) {
  const ydoc = new Y.Doc()
  const segs = await invoke<Uint8Array[]>('load_doc', { docId })  // Rust 解密返回各段 Yjs 字节
  segs.forEach(u => Y.applyUpdate(ydoc, u, 'local-load'))         // 离线即可编辑
  ydoc.on('update', (update, origin) => {
    if (origin === 'remote') return       // 远端 update 由 provider 落盘路径处理，避免双写
    invoke('persist_update', { docId, update })
  })
  const session = syncProvider.openDoc(docId, ydoc, perDocKeys, { onAwareness, onError: showSyncBanner })
  const editor = new Editor({ extensions: buildExtensions(ydoc) })
  return { editor, ydoc, session }
}
```

blob 协议 handler（Rust 侧）：

```rust
.register_uri_scheme_protocol("stickynote-blob", |ctx, req| {
  let blob_id = req.uri().path().trim_start_matches('/');
  // 严格校验 blob_id 格式（防路径穿越）；从本地加密缓存读密文 → per-blob-cache key 解密 → 返回明文(内存,不落盘)
  match blob_cache::decrypt_to_memory(blob_id) {
    Ok((bytes, mime)) => http::Response::builder()
      .header("Content-Type", mime).header("Cache-Control", "no-store")  // ⚠️ 禁明文图片落磁盘缓存
      .body(bytes).unwrap(),
    Err(_) => http::Response::builder().status(404).body(Vec::new()).unwrap(),
  }
})
```

## 5.4 macOS 菜单栏面板（tauri-nspanel + Accessory）

目标形态：无 Dock 图标/无 App Switcher 条目 → `ActivationPolicy::Accessory`；菜单栏 tray 图标点击弹出不抢焦点、悬浮、可跨 Space 的 NSPanel。

依赖：`tauri-nspanel = { git = "https://github.com/ahkohd/tauri-nspanel", branch = "v2.1" }`（**pin commit hash，非浮动 branch**，见第 11 章 R-7）。`app.set_activation_policy(ActivationPolicy::Accessory)` 或 `tauri.conf.json` 的 `app.macOS.activationPolicy: "accessory"`。

用 v2.1 macro + `PanelBuilder` 直接建面板（避免「先建窗口再转换」的中间态抖动）。已知粗糙边与对策：

| 粗糙边 | 对策 |
|---|---|
| raw conversion panic / 线程 | v2.1 用 `PanelBuilder` 直接建（库内部保证主线程）；所有面板操作走 `app.run_on_main_thread` |
| 窗口创建抢焦点 | PanelBuilder 创建期临时设 activation policy `Prohibited`，静默建好再呈现 |
| 焦点/key window | `can_become_key_window: true` + `panel.show_and_make_key()`（需编辑）/ `panel.show()`（只看清单） |
| 定位需手动 | 取 tray icon 屏幕坐标（`TrayIconEvent.rect`）+ 面板尺寸 → `panel.set_position` 贴菜单栏图标正下方 |
| 跨 Space / 全屏 | collection behavior `can_join_all_spaces().ignores_cycle()` |

tray 集成用 `TrayIconBuilder`，`icon_as_template(true)`（macOS 模板图标自适配明暗），左键点击 toggle 面板。

## 5.5 Windows tray + 无边框便利贴（等价实现）

Windows 没有 NSPanel，用 tray icon + 无边框 always-on-top 窗口。同一前端 bundle，行为对齐 macOS。

```rust
#[cfg(target_os = "windows")]
fn build_panel_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
  WebviewWindowBuilder::new(app, "menubar-panel", WebviewUrl::App("panel.html".into()))
    .decorations(false).always_on_top(true).skip_taskbar(true).resizable(false)
    .visible(false).inner_size(360.0, 520.0).build()
}
```

共享抽象：Rust 端定义 `PanelHost` trait，`#[cfg(macos)]` 用 nspanel、`#[cfg(windows)]` 用无边框窗口，上层 `toggle_panel` command 不感知平台差异。Windows 失焦自动收起监听 `WindowEvent::Focused(false)` → `hide()`。跨 Space：Windows 虚拟桌面默认每桌面独立，接受差异。

## 5.6 桌面便利贴多窗口模型（评审修正：跨窗口同 doc 一致性升 must）

每条便签可"撕下来"成独立桌面便利贴窗口。窗口 ↔ 便签 = `label = note-<docId>` 一一映射（UUIDv7 天然唯一）。

```rust
#[tauri::command]                  // ⚠️ 必须 async: Windows 同步 command 建窗会死锁
async fn open_sticky(app: AppHandle, doc_id: String) -> Result<()> {
  let label = format!("note-{doc_id}");
  if let Some(w) = app.get_webview_window(&label) { w.set_focus().ok(); return Ok(()); }
  let st = load_window_state(&doc_id).unwrap_or_default(); // 从 index doc 取位置/尺寸/颜色
  let mut b = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(format!("note.html?id={doc_id}").into()))
    .title("").decorations(!cfg!(windows)).inner_size(st.w, st.h)
    .min_inner_size(180.0, 160.0).always_on_top(st.pinned).skip_taskbar(true);
  if let (Some(x),Some(y)) = (st.x, st.y) { b = b.position(x,y); }
  b.build()?; Ok(())
}
```

多窗口管理：每个便利贴窗口的 webview 独立 `new Y.Doc()` + `load_doc` 回灌 + 独立 `SyncProvider.openDoc`；置顶/颜色/折叠写进 index doc（`windowState`，多设备同步布局）；关闭 ≠ 删除（关窗只销毁窗口，doc 仍在；删除走 index doc 墓碑）。

> **评审修正（跨窗口同 doc 一致性 = M5/M6 must，废弃「单活动实例」绕过）**：原 05 §6.3 用「同一 doc 同一时刻只有一个可编辑实例，面板预览转只读」绕过，但便利贴常驻是核心卖点，「面板里点 A 预览 + 桌面已开 A 便利贴」是高频路径，不是边角 case。**收口方案**：每个窗口本来就各自持有 Y.Doc 且都经 `persist_update` 落盘；Rust 在收到某窗 `persist_update` 后 `emit('sticky://doc-updated', {docId, update})` 给同 docId 的**其它**窗口，对方 `applyUpdate(update)`（同进程、字节级、CRDT 幂等）。这正是 Yjs 最擅长的。不再用「单活动实例」绕过。前端收到 `sticky://doc-updated` 时以 `origin='remote'` apply，避免回环再次落盘。

## 5.7 全局热键（tauri-plugin-global-shortcut）

handler 是**三参数闭包** `(app, shortcut, event)`（旧两参数写法编译报错）。注册在 `setup` 里，用 `event.state() == ShortcutState::Pressed` 区分按下/抬起（否则按下+抬起各触发一次）。

热键坑清单：macOS Accessibility 权限（全局热键需「辅助功能」授权，首次注册可能静默失败 → 检测后引导用户授权）；用户改键要先 `unregister` 再注册；capabilities JSON 放行 global-shortcut permission；注册返回 `Err`=被占用 → UI 提示换键。

## 5.8 开机自启 / 单实例 / 状态持久化 / 崩溃恢复

**单实例**（tauri-plugin-single-instance）**必须第一个注册**。二次启动时聚焦已有面板，`emit('app://second-instance')`。**开机自启**（tauri-plugin-autostart）默认不开，`--minimized` 参数让自启只起托盘。

状态持久化两层：文档/便签数据 → note/index doc → SQLite（同步）；便利贴布局 → index doc `windowState`（同步）；app 偏好（热键/主题/relay 地址）→ 本地 `settings.json`（不同步）；运行态会话（打开了哪些便利贴）→ 本地 `session.json`（不同步）。

崩溃恢复矩阵：编辑中崩（update 已落盘）→ 重启 `load_doc` 回灌无损；编辑中崩（未落盘）→ 丢最后几字符（`update` 事件即时 `persist_update`，落盘窗口亚秒，可加 debounce ≤200ms）；落盘半截 → SQLite 事务原子性保证不半截损坏；update log 单条损坏 → `applyUpdate` 抛错跳过该条加载其余（缺一条由 relay 重拉）；整库不可解（DEK/KEK 丢）→ 本地库可丢弃，重配对重拉重建。恢复期崩溃保护：某 doc 反复加载时崩 → 隔离进 quarantine、清本地缓存等 relay 重拉，不让一条坏便签拖垮启动。

持久化写入策略（compaction）：note doc 的 SQLite 行 = `[base_snapshot] + [update_1] + ... + [update_n]`。写=每个 update append 成新段（O(1)）；读=`load_doc` 解密 base + 顺序 applyUpdate；compaction（段数 > 阈值或体积超限）→ Rust 解密所有段 → **触发 webview 重算**（Rust 不解析 CRDT）→ webview `Y.encodeStateAsUpdate` 出新 full state → Rust 加密写成新 base、清旧段。

## 5.9 启动序列

```
进程启动
  ├─ single-instance 插件(最先)── 已有实例? → 通知聚焦, 本进程退出
  ├─ 注册插件: global-shortcut / autostart / store
  ├─ register_uri_scheme_protocol("stickynote-blob", ...)
  ├─ setup(): #[macos] set_activation_policy(Accessory) / 建 tray + PanelHost / 注册全局热键(检测辅助功能权限)
  ├─ 前端 panel.html 加载 → invoke('unlock') → Rust 打 keychain 拿 DEK → 解 KEK → 开 SQLCipher → 派生 db_key
  │    未配对? → 走配对 SAS 流(S3); keychain 无 DEK? → 首次安装, 生成
  ├─ 前端打开 index doc(load_doc(indexDocId)) → 渲染清单 → openDoc(index) 拉远端
  └─ 用户点某便签 → open_sticky → 便利贴窗口 → openNote(docId) → 编辑
```

---

# 第 6 章 — 本地存储与静态加密（at-rest）

> **一句话定位**：Rust 端持有一个 SQLCipher 单文件库，存的全是**不透明的 Yjs update 明文字节**（永不解析 CRDT）+ 便签索引投影 + blob 元数据；密钥分两层，根密钥托管在 OS keychain。本地库始终是「可丢弃的缓存」。

**不变量（违反即 bug）**：I1 — Rust 不理解文档（只做加密→存、读→解密→回灌、字节级 merge/diff 压缩用 Yjs 纯字节函数）；I2 — 明文不落盘（明文只在内存）；I3 — 本地库可丢弃（删整库 + 缓存 + keychain DEK，重配对后能从云端密文 + 在线设备重建）；I4 — 加密与同步密钥分离（at-rest 用 KEK 链，传输用 Gk，同源一次配对但各自落地、互不导出）。

## 6.1 目录布局

```
<app_data_dir>/                         # macOS ~/Library/Application Support/<bundle-id>/  Windows %APPDATA%\<bundle-id>\
├─ store.db                             # SQLCipher 单文件库（整库密文）
├─ store.db-wal / store.db-shm          # WAL（同样受 SQLCipher 加密）
├─ keys/kek.enc                         # KEK 被 DEK(AEAD) 封装后的密文（DEK 在 keychain）
├─ blobs/<blobId>.enc                   # per-blob-cache key 加密的图片密文（不进库，绝不写明文 PNG/JPG）
└─ export/                              # 导出落地（加密 .snbk / 明文 .md）
```

## 6.2 SQLCipher 库 schema

```sql
-- meta：单行配置 + 密钥材料
CREATE TABLE meta ( k TEXT PRIMARY KEY, v BLOB NOT NULL );
-- 关键键: 'schema_version' / 'device_id' / 'group_key_wrapped'(Gk 被 KEK 封装) / 'group_id'
--         / 'index_doc_id'(★ 建组随机 UUIDv7, S1) / 'created_at'

-- devices：组内设备名册（S3，ED25519 身份）
CREATE TABLE devices (
  device_id TEXT PRIMARY KEY, ed25519_pub BLOB NOT NULL, display_name TEXT,
  added_by_sig BLOB NOT NULL,            -- 现有设备对"新增此设备"的 ED25519 签名（不让 relay 当权威）
  added_at INTEGER NOT NULL, revoked_at INTEGER
);

-- doc_updates：每条便签/index 的 Yjs 字节持久化（D1/D2/S5）
-- 持久化形态 = 周期性 full-state snapshot 段 + 其后增量 update 段；定期 compaction。
CREATE TABLE doc_updates (
  doc_id TEXT NOT NULL, seq INTEGER NOT NULL, is_snapshot INTEGER NOT NULL DEFAULT 0,
  payload BLOB NOT NULL,                  -- ★ Yjs update 明文字节（整库由 SQLCipher 加密；无字段级 AEAD）
  byte_len INTEGER NOT NULL,             -- 明文字节数（compaction 阈值统计，不解密内容）
  created_at INTEGER NOT NULL,
  PRIMARY KEY (doc_id, seq)
);

CREATE TABLE docs_meta (
  doc_id TEXT PRIMARY KEY, kind TEXT NOT NULL, next_seq INTEGER NOT NULL DEFAULT 0,
  last_synced_clock BLOB,                -- secsync 进度游标（不透明，provider own）
  updated_at INTEGER NOT NULL, tombstone INTEGER NOT NULL DEFAULT 0
);

-- note_index / tags / note_tags：index doc 的【只读 SQL 投影】（真值在 index doc，单向 CRDT→SQL 刷新）
CREATE TABLE note_index (
  note_id TEXT PRIMARY KEY, title TEXT, preview TEXT, pinned INTEGER NOT NULL DEFAULT 0,
  color TEXT, sort_key TEXT, win_x INTEGER, win_y INTEGER, win_w INTEGER, win_h INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, tombstone INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_note_index_sort ON note_index(tombstone, pinned DESC, sort_key);
CREATE INDEX idx_note_index_updated ON note_index(tombstone, updated_at DESC);
CREATE TABLE tags ( tag_id TEXT PRIMARY KEY, name TEXT NOT NULL, is_folder INTEGER NOT NULL DEFAULT 0, tombstone INTEGER NOT NULL DEFAULT 0 );
CREATE TABLE note_tags ( note_id TEXT NOT NULL, tag_id TEXT NOT NULL, PRIMARY KEY (note_id, tag_id) );
CREATE INDEX idx_note_tags_tag ON note_tags(tag_id);

-- blobs：附件元数据（D3，本体在 blobs/ 缓存文件）
CREATE TABLE blobs (
  blob_id TEXT PRIMARY KEY,              -- = BLAKE2b-256(ciphertext) (S6)
  mime TEXT NOT NULL, plain_size INTEGER NOT NULL, width INTEGER, height INTEGER,
  local_state TEXT NOT NULL,             -- 'cached'|'remote_only'|'uploading'|'orphan'
  refcount_hint INTEGER NOT NULL DEFAULT 0, ttl_at INTEGER, created_at INTEGER NOT NULL
);

-- FTS5：全文搜索（明文倒排索引，库整体已 SQLCipher 加密）
CREATE VIRTUAL TABLE note_fts USING fts5(
  note_id UNINDEXED, title, body,
  tokenize = 'unicode61 remove_diacritics 2', content = ''   -- contentless
);
```

> **评审修正（删字段级 enc_ 前缀冗余层）**：原 03/06 章给 `doc_updates` 设 `enc_state`/`enc_update_log`/`state_vector` 三段且每段字段级 `enc_` 前缀 AEAD（库已 SQLCipher 整库加密，字段级再 AEAD 是双层加密的冗余复杂度，06 章注 1 自己也想砍）。**收口**：`doc_updates.payload` 存 **webview 交来的 Yjs update 明文字节**，整库由 SQLCipher 一把 db_key 加密，**无字段级 AEAD**。这样 SyncProvider 可换（at-rest 不耦合 secsync 密文格式）、at-rest 与传输彻底解耦、删掉整层 at-rest per-doc 密钥。`note_index`/`tags` 是 index doc 的 SQL 投影（非第二真值源，单向 index Y.Doc→webview 提取→IPC→刷新投影表），丢了可全量重建。标题/preview/tag 名明文存库**内**，但库整体 SQLCipher 加密，磁盘上仍是密文（I2 满足）。

## 6.3 落盘路径与回灌

```
落盘（一次编辑）:
  webview: ydoc 'update' (update: Uint8Array, origin) → invoke('persist_update', {docId, update, byteLen})
  Rust:  INSERT INTO doc_updates(doc_id, seq=next, is_snapshot=0, payload=update, byte_len)  -- 整库 SQLCipher 加密
         UPDATE docs_meta SET next_seq+=1, updated_at=now
         if 段数 > 200 或 累计 byte_len > 1 MiB: 触发 compaction
启动回灌（打开一便签）:
  webview: invoke('load_doc', {docId})
  Rust:  取该 doc 自最近 is_snapshot=1 之后全部段 payload → 返回 Uint8Array[]（Yjs 字节，没解析过内容）
  webview: const ydoc=new Y.Doc(); updates.forEach(u => Y.applyUpdate(ydoc, u))
```

> 澄清：Yjs 的 `mergeUpdates`/`diffUpdate` 是**纯字节函数**（输入输出 `Uint8Array`，不构建 `Y.Doc`），活在 `yjs` JS 包。compaction 跑在 webview 轻量 worker，Rust 只负责「解密喂进去 / 加密拿出来存」，不违反 I1。

**Compaction 策略**：段数 > 200 或累计明文字节 > 1 MiB 触发。Rust 读出该 doc 自上一 snapshot 起所有段 → 交 webview worker `Y.mergeUpdates(updates)`（纯字节去重压缩）→ Rust 事务内 INSERT 新段 (is_snapshot=1) + DELETE 被压实旧段。失败回滚（单事务、幂等、下次重试）。

> **评审标注（gap：冷 doc compaction 依赖 webview 在场）**：从未被打开的冷 note doc 的 update log 无法压实（compaction 需 webview 重算）。缓解：接受冷 doc 不 compaction，或 later 做后台隐藏 webview「静默打开-重算-关闭」。列第 11 章未决（R-9）。compaction 跑 Web Worker 防阻塞编辑（大 doc `mergeUpdates`/full-state 重算可能阻塞 JS，需 profiling）。

## 6.4 at-rest 密钥派生（落实 D4 分层 + Argon2id 口令解锁）

```
                          ┌─────────────────────────────────────────┐
配对一次 (S3)             │  传输链（secsync 用，与 at-rest 分离 I4） │
  X25519 ECDH ───────────┼─► Group Key (Gk)                          │
                          │     per-doc 传输 = HKDF(Gk, "t:doc:"||id) │
                          │     per-blob 传输= HKDF(Gk, "t:blob:"||id)│
                          └─────────────────────────────────────────┘
                          ┌─────────────────────────────────────────┐
本地 at-rest 链           │ DEK = 256-bit 随机，存 keychain          │
  OS keychain ─► DEK ─────┤   ▼ AEAD-unwrap                          │
                          │ KEK = 256-bit 随机 per-install           │  存 keys/kek.enc
                          │   ▼ HKDF                                  │
                          │ db_key     = HKDF(KEK, "a:sqlcipher")     │  → SQLCipher PRAGMA key
                          │ blob_cache = HKDF(KEK, "a:blobcache:"||id)│  → blobs/<id>.enc 缓存加密
                          └─────────────────────────────────────────┘
```

> **注意 Gk 与 KEK 边界**：传输链 `per-blob = HKDF(Gk,"t:blob:"||id)` 是**上传给 relay 的密文**用密钥（全组共享、可解密同步）；本地链 `blob_cache = HKDF(KEK,"a:blobcache:"||id)` 是**本机缓存文件**用密钥（per-install、不出本机）。同一张图在「传输态」和「本地缓存态」用不同密钥加密（I4 职责分离），换机后本地缓存作废（重下幂等）。

**DEK 的 keychain 托管**：macOS Security framework，`kSecClassGenericPassword`，`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`（仅本机、仅解锁后可读，不随 iCloud Keychain 上云）；Windows DPAPI 封装 DEK 存本地或 Credential Manager。**优先 `keyring` crate 统一两平台 API**。

**KEK 双封装（口令可选）**：`keys/kek.enc` = `{ version, wrap_by_dek: AEAD_seal(DEK, KEK), wrap_by_pw: Option<{argon2_salt, argon2_params(m=64MiB,t=3,p=1), AEAD_seal(HKDF(argon2id(pw,salt),"a:kek-wrap"), KEK)}> }`。任一可解（DEK 在时无感解锁，DEK 丢时口令解）。

恢复矩阵：keychain DEK 被清 → 设过口令则口令解 KEK，否则**重配对**；`kek.enc` 损坏 → 重配对；忘口令 → DEK 在仍能无感解锁并重设；Gk 丢 → 重配对（与 at-rest 无关，I4）。

## 6.5 全文搜索（明文 FTS 索引 vs 加密搜索的权衡）

采用 **A：SQLCipher 库内明文 FTS5**。FTS5 倒排索引落在 `store.db` 内，整库被 SQLCipher 加密 → 磁盘上不存在明文倒排索引，明文 token 只在「库已解锁、进程内存」存在，与正文本身暴露面相同（搜索不新增暴露面）。方案 B（加密倒排/盲化 token）只在「想让搜索服务端不可信」时需要，本项目搜索纯本地，B 是过度设计；方案 C（不建索引全量解密扫描）便签多了卡。

FTS 同步写入（debounce 800ms）：webview 从 Y.Doc 提取 `plainBody`+`title` → `invoke('index_fts', {noteId, title, plainBody})` → Rust contentless 表先删后插 + 更新 `note_index.preview`。搜索只读 index/fts，不打开任何 note doc。

> CJK：`unicode61` 对中文逐字切分（每汉字一 token），召回偏宽。默认接受（单人 app，便签多为短文）；若中文召回不佳，later 升级 `fts5-icu`（native 依赖，列 openIssue）。

## 6.6 备份 / 导出 / 迁移

**加密导出 `.snbk`（换机/冷备，保持密文不解密）**：`PRAGMA wal_checkpoint(TRUNCATE)` 合 WAL → 拷 `store.db`（密文）+ `blobs/*.enc`（密文）+ `kek.enc` → 单 zip/tar。关键：`kek.enc` 的 `wrap_by_dek` 用旧机 DEK（在旧机 keychain，不导出）→ **`.snbk` 跨机必须用口令封装路径**（导出时强制要求/已设应用口令 → `wrap_by_pw` 在场 → 新机用口令解 KEK）。无口令则只能同机恢复，UI 须明确警告。

> **评审注（recovery 路径）**：因 MVP 砍掉 recovery key 助记词（第 1 章 §1.4.9），单设备用户的唯一恢复路径 = `.snbk` 加密导出 + 多设备冗余。**`.snbk` 跨机依赖应用口令**，而应用口令是 should/可选——这构成单设备用户的真实恢复缺口，导出 UI 必须明确告知「无口令的 .snbk 只能同机恢复」，并在首次同步/配对前对「无 OS 登录密码且未设应用口令」的用户强提示设置应用口令（见第 7 章 §7.10）。

**明文 Markdown 导出（人读/迁出，解密→渲染）**：webview 端做（持有活 Y.Doc + Tiptap schema）：每 note `load_doc`→重建 Y.Doc→ProseMirror JSON→Markdown（`prosemirror-markdown` serializer + 自定义勾选框/清单规则：`- [ ]`/`- [x]`、`#`、`-`/`1.`）；图片 `stickynote-blob://<id>` → 从 `blobs/<id>.enc` 解密 → 写明文 PNG 到 `export/assets/`。这是**唯一**会产出明文图片到磁盘的路径（I2 例外），但是用户显式触发、落用户选定目录、UI 明确告知「导出为明文」。

**schema 迁移**：启动解锁后、业务读写前 `migrate()`，每步一事务、单调、幂等、失败回滚。`doc_updates` 的 Yjs 字节天然向后兼容（Yjs update 格式稳定），迁移只动 SQL 结构不碰字节（I1，D1 选 Yjs 的迁移红利）。

## 6.7 Rust 端模块骨架（store crate）

```
src-tauri/src/store/
├─ mod.rs            // StoreHandle：对外 Tauri command 入口
├─ keys.rs           // KeyHierarchy（keychain + Argon2id + HKDF + Zeroizing）— 实现引用第 8 章常量表
├─ db.rs             // SQLCipher 连接(PRAGMA key)、迁移、投影刷新
├─ doc_store.rs      // persist_update / load_doc / compaction（纯字节，I1）
├─ blob_cache.rs     // blobs/<id>.enc 读写（per-blob-cache key）
├─ fts.rs            // index_fts / search
└─ export.rs         // .snbk 加密导出 / 调度 md 导出（md 实际渲染在 webview）
```

## 6.8 自洽性回查（对照宪法条款）

| 宪法条款 | 本章如何满足 |
|---|---|
| 1. CRDT=Yjs，Rust 不解析字节 | I1；`doc_updates.payload` 存 Yjs 明文字节，compaction 字节合并在 webview worker |
| 2. 每便签独立 doc + index doc | `doc_updates.doc_id` 一行一 doc；`note_index`/`tags` 是 index doc SQL 投影 |
| 3. 图片=加密 blob+引用，blobId=BLAKE2b-256 | `blobs` 表存元数据，本体在 `blobs/<id>.enc`，不进库 |
| 4. 密钥两层、同源分离、**at-rest 只到 db_key/blob 缓存** | §6.4 DEK→KEK→{db_key, blob_cache}；Gk 与 KEK 分链；无 at-rest per-doc AEAD；I4 |
| 5. 单 SQLCipher 存 Yjs 字节+index+blob 元数据；blob 缓存独立加密不进库 | §6.1/§6.2/§6.4 |
| 6. tag 多对多、folder 单层 | `tags.is_folder` 单层，`note_tags` 多对多 |
| 8. 不照搬 LWW | 本地只持久化/回灌字节，合并由 Yjs CRDT 在 webview 完成 |
| 9. relay 见元数据 | 本章不向 relay 暴露任何东西；标题/tag 明文仅在已加密库内 |

---

# 第 7 章 — 安全与威胁模型

> **一句话定位**：信任锚在带外 SAS（不经 relay），明文域只在单台设备的进程内存（webview Yjs + Rust 临时 buffer），at-rest 由 OS-keychain 托管的分层密钥保护，传输由 secsync 的 AEAD + ED25519 双重保护；relay 是零信任、只见密文、但承认看得到元数据（显式纳入威胁模型、判定可接受）。所有密钥派生/哈希/nonce/SAS 的单一真值源是**第 8 章**。

## 7.1 安全目标与非目标

| 档 | 目标 | 承诺 |
|---|---|---|
| **必须 C0** | 便签正文/标题/tag/图片本体的机密性（relay、网络中间人、丢失设备磁盘拿不到明文） | ✅ E2EE + at-rest |
| **必须 C0** | 完整性/真实性（对端只接受授权设备、未被篡改的更新） | ✅ ED25519 验签 + AEAD tag |
| **必须 C0** | 配对抗 MITM（恶意 relay 不能静默加入设备） | ✅ 带外 SAS（S3） |
| **尽力 C1** | 设备丢失后前向控制（吊销 + 轮换 Gk） | ✅（旧密文若被该设备缓存，已读内容无法收回） |
| **尽力 C1** | 可用性/抗数据丢失（本地库可丢弃，真值在云端密文 + 在线设备） | ✅（恢复矩阵） |
| **放弃 N0** | 元数据隐私（relay 见 docId/活跃度/blobId/密文长度/公钥/clock） | ❌ 显式放弃（secsync 设计，§7.9 可接受性结论） |
| **放弃 N0** | 流量分析/时序匿名 | ❌（不引入 mixnet/cover traffic，过度设计） |
| **放弃 N0** | 抗被入侵设备的明文读取（已解锁运行中设备 root） | ❌（所有 E2EE 系统共同边界） |
| **放弃 N0** | 服务端托管的密钥恢复 | ❌（零知识取舍） |

## 7.2 信任边界

```
┌─────────────── 单台设备（同一进程）★ 可信明文域 ───────────────┐
│  webview (明文 Y.Doc/图片像素)   Rust 核心 (KEK/db_key 内存, SQLCipher 已解锁) │
│  信任假设: OS 进程隔离有效; 设备未被 root 级攻陷; 用户已认证登录            │
└──────────────────┬──────────────────────────────────────────────────────┘
                   │  ← OS keychain 边界
        ┌──────────┴──────────┐
        │ ☆ OS keychain        │  存 DEK (设备根密钥), 绑用户登录态, 不随 iCloud 上云
        └─────────────────────┘
═══════════ 信任边界（WebSocket 出口）═══════════
                   │  只有密文 + 不可避免的路由元数据
                   ▼
        ┌─────────────────────┐
        │ ✗ 不可信域            │  VPS relay (Node secsync-server) / 网络中间人 / ISP
        │  无密钥·无明文·可见元数据=docId/活跃度/blobId/ct长度/pubkey/clock │
        └─────────────────────┘
带外信任锚（不经 relay）：配对时 A 与 B 通过人眼比对 SAS 短码/扫二维码建立信任
```

三条信任假设：本地设备可信（OS 进程隔离、未 root、磁盘加密作额外纵深但不依赖）；OS keychain 可信（不把 DEK 泄露给其它本机进程、不随云外泄）；relay 不可信（永不持密钥、永不解密、可能恶意；成员变更必须现有设备 ED25519 签名，不让 relay 当名册权威）。

## 7.3 资产清单

| ID | 资产 | 敏感度 | 失守后果 |
|---|---|---|---|
| A1 | 便签正文/标题/tag 名 | 最高 | 私密内容泄露 |
| A2 | 图片/附件本体 | 最高 | 同上 |
| A3 | Group Key (Gk) | 最高 | 解全部传输密文 + 顶替成同步设备 |
| A4 | Local Master Key (KEK) | 最高 | 解本地整库 + blob 缓存 |
| A5 | Device DEK | 最高 | 解开 KEK 封装的钥匙 |
| A6 | 设备 ED25519 身份私钥 | 高 | 伪造该设备签名的 update |
| A7 | per-doc/per-blob 传输派生密钥 | 高 | 单 doc/单 blob 密文可解 |
| A9 | 设备名册（devices 表） | 中 | 名册被篡改 |
| A10 | 元数据（docId/活跃度/blobId/clock/pubkey） | 低-中 | 便签数量/改动节奏/创建时刻/设备数 |

> A8（recovery key/助记词）从 MVP 资产表移除——MVP 不做 recovery key（第 1 章 §1.4.9）。若 later 引入，再加回 A8 并按 §7.5 later 约束处理。

## 7.4 威胁矩阵（节选要点）

攻击者：T1 被动嗅探、T2 主动 MITM、T3 妥协/恶意 relay、T4 物理获得离线设备、T5 供应链、T6 端点入侵（N0 范围外）。

| # | 威胁 | 攻击者 | 缓解 | 残余风险 |
|---|---|---|---|---|
| TM-1 | relay 读正文/图片 | T3 | secsync 帧 = XChaCha20-Poly1305 AEAD 密文；blob=密文，blobId=BLAKE2b-256(ct)；relay 无 Gk/KEK 数学不可解 | 元数据（A10）→§7.9 |
| TM-2 | relay 篡改/注入伪造 update | T3 | 每帧 ED25519 签名；对端先验签再解密；AEAD tag 防篡改 | relay 可丢弃/重排（可用性） |
| TM-3 | relay 重放/回滚 | T3 | secsync clock 单调 + Snapshot 基线；对端拒绝过期/乱序；CRDT 幂等 | relay 可卡住某 doc（可用性） |
| TM-4 | relay 伪造名册/静默加新设备 | T3 | 成员变更需现有授权设备 ED25519 签名；relay 非名册权威；新设备非经带外 SAS 不持 Gk | relay 可隐藏「已撤销」广播 → 传播延迟 |
| TM-7 | 配对时 MITM | T2 T3 | X25519 ECDH + SAS 认证（双方人眼比对，MITM 改交换两端 SAS 不等 → 中止）；SAS 不可跳过 | 用户不比对就确认（社会工程）→ UI 强制 |
| TM-8 | 设备丢失读磁盘 | T4 | 整库 SQLCipher 加密；blob 缓存 per-blob-cache key 加密；KEK 被 DEK 封装，DEK 在 keychain（WhenUnlockedThisDeviceOnly，锁屏不可读）；磁盘无明文（I2） | 已解锁运行中被夺（T6，N0）；无 OS 登录密码则 keychain 防护弱 |
| TM-9 | 丢失设备事后仍能同步 | T4→T3 | 远程吊销 + 轮换 Gk（新 Gk 不发被撤设备）→ 此后新内容它解不了 | 已缓存的旧密文/旧 Gk 不可收回（C1 边界） |
| TM-10 | 暴力破解本地库（离线字典） | T4 | 口令封装走 Argon2id(m=64MiB,t=3,p=1)；DEK 封装路径靠 keychain 硬件级保护 | 弱口令仍可被暴破；无口令时安全依赖 keychain/OS 登录 |
| TM-11 | 供应链（secsync beta/CVE/恶意插件） | T5 | 依赖锁定 + 周期 audit；secsync 锁版本藏 SyncProvider 后可替换；Tauri 最小 capability；产物签名 notarization | secsync 未经第三方审计（§7.11） |
| TM-13 | 已知图片指纹（relay 比对已知图 hash） | T3 | blobId=BLAKE2b-256(密文) 而非明文 hash；不同组不同派生 key → 密文不同 → blobId 不同 | 同组内同图去重 → relay 知组内两条便签引用同一 blob（弱关联，可接受） |
| TM-14 | awareness 泄露光标/在线明文 | T3 | **MVP 关闭 awareness**；若 later 开启须走 secsync E2EE 路径，S-2 spike 核实是否明文中转 | 「某 doc 房有人在线」属 A10 元数据 |

## 7.5 密钥分发与配对（E2EE 最薄弱点）

配对流程（带外 SAS + X25519 ECDH）见第 4 章 §4.3 与第 8 章 §8.4。关键不变量：SAS 比对不可跳过（UI「确认配对」按钮在用户主动表示两端短码一致前禁用，不提供「跳过验证」）；Gk 只在 SAS 认证通过后才传；新设备 at-rest 密钥本地独立生成（配对只传传输层信任）。

**密钥恢复（评审修正：MVP 不做 recovery key）**：

| 方案 | 决策 |
|---|---|
| A. 服务端托管恢复 | ❌ 违反零知识 |
| B. recovery key（BIP39 助记词） | **降级 later**（原方案强制；现 MVP 砍掉，见第 1 章 §1.4.9） |
| C. .snbk 加密导出 + 多设备冗余 | ✅ **MVP 的唯一恢复路径** |

> **评审修正（recovery key 若 later 实现的硬约束）**：原 07 §5.2 的 recovery 路径「用 R 派生的恢复授权密钥作名册根，自签入组、recovery_blob 上传 relay」**绕过 SAS 带外认证与名册签名授权两个 E2EE 核心不变量**——任何持有 24 词助记词的人无需任何现有设备在线、无需 SAS 比对即可解 Gk 并自签成授权设备，把攻击面从「设备私钥+keychain」退化为一串助记词。**因此 MVP 不做**。若 later 引入，必须加约束：(1) recovery 入组后**必须向所有现有在线设备发通知**（不静默）；(2) 助记词 = 用户对数据可恢复性负全责的凭据，丢失「所有设备 + recovery key + 无在线设备」= 永久不可恢复（零知识固有代价，不接受任何后门）；(3) recovery_blob 上传 relay 须进 §7.9 元数据清单；(4) 在产品规格/U7/路线图显式排期并估工。

## 7.6 设备丢失/被盗的完整应对

```
设备丢失，攻击者拿到磁盘
  ├─ 锁屏/关机: store.db 密文 ✔ blobs/*.enc 密文 ✔ kek.enc 被 DEK 封装, DEK 在 keychain(WhenUnlockedThisDeviceOnly)
  │    → 锁屏/关机 keychain 不可读 → 无 DEK → 解不出 KEK → 解不出库 ✅ (前提: 用户有 OS 登录密码)
  └─ 已解锁运行中被夺(T6,N0): 内存明文可读 → 超出 E2EE 承诺
事后远程吊销:
  1. 现有设备签发名册变更 devices[X].revoked_at=now, 带 ED25519 签名
  2. 广播吊销 → 其它设备拒绝此后来自 X 签名的 update
  3. ★轮换 Gk★: 现有设备重协商 Gk', 只封装发给未撤销设备
  4. 此后新 snapshot/update 用 Gk' 派生 key → X 重连也解不了新内容
前向边界(C1诚实声明): X 被吊销前已缓存的旧密文+旧 Gk → 已读内容无法收回; 轮换只保护轮换之后
```

Gk 轮换 ≠ 重新全员配对：复用 X25519 协商，但在已互信现有设备间进行（已有彼此 ED25519 身份，可直接签名认证，无需再走 SAS）。

## 7.7 重放/篡改防护（验签顺序）

```
收到帧 {type, docId, seq, ct, sig, pubkey}
  1. 查名册: pubkey ∈ devices 且 revoked_at IS NULL? 否 → 丢弃 (TM-9)
  2. ED25519 verify(pubkey, sig, 帧规范化字节)? 失败 → 丢弃 (TM-2)
  3. clock/seq 检查: ≥ 该 doc 已知水位? 过期/重放 → 丢弃 (TM-3)
  4. AEAD_open(Kdoc=HKDF(Gk,"t:doc:"||docId), ct)? tag 失败 → 丢弃 (完整性)
  5. 得 Yjs update 字节 → Y.applyUpdate (幂等, CRDT 合并, 无 LWW)
```

**顺序不可调换**：先验签（廉价、挡掉伪造/撤销设备）再解密（较贵）。任何一步失败静默丢帧 + 记审计日志（不向 relay 回错误细节，避免 oracle）。

防护机制：真实性（ED25519 签名）、完整性（Poly1305 AEAD tag）、抗重放/回滚（secsync clock 单调 + Snapshot 基线 + 对端水位）、重复幂等（Yjs CRDT update 幂等）、**nonce 唯一**（XChaCha20 24-byte nonce per-key 不复用；**blob 确定性 nonce 是受限例外，见第 8 章 §8.6**）。

## 7.8 密钥生命周期（生成/派生/轮换/吊销/销毁）

| 密钥 | 派生来源 | 存储 | 轮换 | 销毁 |
|---|---|---|---|---|
| **Gk**（A3 传输） | 建组 X25519 ECDH → HKDF | `meta.group_key_wrapped`（KEK 封装）+ 内存 | 设备吊销时；可周期主动 | 轮换后 Zeroizing |
| **Kdoc 传输**（A7） | `HKDF(Gk,"t:doc:"||id)` | 不落盘，用时算 | 随 Gk | 用完 Zeroizing |
| **Kblob 传输**（A7） | `HKDF(Gk,"t:blob:"||id)` | 不落盘 | 随 Gk | 用完 Zeroizing |
| **KEK**（A4 本地 master） | 首启 CSPRNG | `keys/kek.enc`（DEK 封装+可选口令）+ 内存 Zeroizing | `rotate_kek()` 独立于 Gk | drop Zeroizing |
| **DEK**（A5 设备根） | 首启 CSPRNG | OS keychain（WhenUnlockedThisDeviceOnly，不上云） | 可重生成 | 删 keychain 条目 |
| **db_key** | `HKDF(KEK,"a:sqlcipher")` | 不落盘（喂 SQLCipher） | 随 KEK | Zeroizing |
| **blob_cache key** | `HKDF(KEK,"a:blobcache:"||id)` | 不落盘 | 随 KEK | Zeroizing |
| **ED25519 设备身份**（A6） | 首装生成长期 keypair | 私钥 keychain；公钥进名册 | 一般不轮换；泄露则吊销重生成 | 设备弃用删 keychain |

关键规则：所有内容密钥用时 HKDF 现派生不落盘（磁盘上只有 Gk/KEK/DEK 三个根/中间密钥的封装态）；Gk 与 KEK 两条链独立轮换（单点泄露不双杀）；销毁一律 `zeroize`/`Zeroizing`；DEK/ED25519 私钥用 `WhenUnlockedThisDeviceOnly` 绝不上云。

## 7.9 relay 元数据不隐藏的残余风险与可接受性结论

relay 能看到（精确清单）：Document ID 列表（便签数量 + UUIDv7 时间前缀大致创建时刻）；各 doc 活跃度/帧数/clock（编辑节奏）；blobId（=BLAKE2b-256(ct)，有多少图、同组内哪些便签共享同图，TM-13 残余）；ct 长度（便签/图片大致大小）；客户端 ED25519 公钥（几台设备）；连接 IP/时序（地理位置/在线时段，TLS 外层）。

**结论：可接受，但必须显式告知用户。** 理由：机密性（C0）完整保住（所有内容全 E2EE，relay 数学不可解，泄露的全是「有活动在发生」的元数据）；威胁模型匹配真实威胁（现实威胁是「VPS 被入侵/relay 提供方好奇」而非国家级流量分析）；缓解到位且无更优低成本方案（ID 随机、blobId=密文 hash、内容全加密已压到 secsync 模型理论下限）；可替换性兜底（SyncProvider 可换元数据更少的后端）。

**行动项**：在隐私说明诚实告诉用户——「我们的服务器看不到你便签的任何内容，但能看到你有多少条便签、何时编辑、有几台设备。」（不夸大成「零元数据」。）

## 7.10 at-rest 密码强度分析

| 防护层 | 强度 | 离线攻击成本 |
|---|---|---|
| 默认（无应用口令） | KEK 被 DEK(256-bit CSPRNG)封装，DEK 在 keychain | 攻击者拿不到 DEK（锁屏不可读）→ 整库不可解；安全锚定 OS keychain + OS 登录密码 |
| 可选（设了应用口令） | KEK 额外被 Argon2id(pw) 封装 | m=64MiB,t=3,p=1：每次猜测 ~64MiB 内存 + 数十 ms → GPU/ASIC 严重拖慢 |

> **评审修正（无 OS 登录密码时强提示，从 openIssue 升为产品决策）**：原 07 §10 诚实指出无 OS 登录密码时 keychain 防护退化到接近无，缓解只是「建议」（等于没有），与「隐私是默认」原则张力明显。**收口**：**检测到「无 OS 登录密码 且 未设应用口令」时，把「设置应用口令」从建议升级为首次同步/首次配对前的强提示**（可跳过但需用户显式确认承担风险）。这是一个明确产品决策，不是悬而未决的 openIssue。设应用口令时 UI 做强度提示（不强制，避免体验灾难）。

## 7.11 供应链安全

| 风险 | 缓解 |
|---|---|
| **secsync beta（最大单点）** | (1) `SyncProvider`(S4) 使可替换；(2) 锁死版本，升级前 review diff，pin commit hash + vendor；(3) 生产前对其加密路径（AEAD/签名/nonce/clock 单调）做定向 code review；(4) 当不完全可信组件——对端解密前的验签/clock 检查（§7.7）是我们自己的第二道防线 |
| 依赖 CVE | lockfile + CI/本地周期 `npm audit`/`cargo audit`/`dep-audit`；密码学依赖优先 RustCrypto/dalek 生态；不引非必要依赖 |
| Tauri 插件/capability | 最小 capability（关 shell/任意 fs/任意 http）；`stickynote-blob://` handler 严格校验 blobId 格式（防路径穿越）；IPC 输入在 Rust 边界验证 UUIDv7/hash 合法 |
| 构建产物完整性 | macOS Developer ID + notarization；Windows MSVC crt-static 自包含 + 签名（若有证书）；产物附 checksum |
| 构建机被攻陷 | 超出单人现实防护，诚实列残余；缓解靠开发机卫生 + secret-hygiene 扫描 |

## 7.12 自洽性回查（对照宪法条款）

逐条满足（与第 6 章 §6.8 对应，外加）：密钥两层、同源分离、**at-rest 只到 db_key/blob 缓存**（§7.8 全生命周期表，Gk(传输 `t:`)/KEK(at-rest `a:`)独立轮换，单点不双杀）；同步走 SyncProvider 抽象（secsync 藏 provider 后可替换降险）；relay 见元数据是已知威胁面（§7.9 精确清单 + 可接受性结论 + 用户告知）。

---

# 第 8 章 — 加密规约（密钥派生 / HKDF 常量表 / SAS / nonce 策略）★评审新增

> **本章是所有密钥派生、HKDF info 串、blobId 哈希、nonce 策略、SAS/X25519 握手的单一真值源。** 03/04/06/07 章涉及上述的任何描述若与本章冲突，以本章为准。本章存在是为收口原方案「待写加密章」造成的多处跨章不一致（blobId 哈希三处不同、`per_doc_key` 同名两义、nonce 策略自相矛盾——这些 Blocker 正是因为「留给加密章统一」而未统一）。

## 8.1 加密原语（全项目唯一选定）

| 用途 | 原语 | 库 |
|---|---|---|
| 内容 AEAD（传输 + at-rest blob 缓存） | **XChaCha20-Poly1305-IETF**（24-byte nonce） | libsodium / `chacha20poly1305` (RustCrypto) |
| 整库 at-rest | **SQLCipher 默认**（AES-256-CBC + HMAC-SHA512，SQLCipher 4 默认） | rusqlite `bundled-sqlcipher` |
| 签名 | **ED25519** | `ed25519-dalek` / libsodium |
| 密钥协商（配对） | **X25519 ECDH** | `x25519-dalek` / libsodium |
| 密钥派生 | **HKDF-SHA256** | `hkdf` (RustCrypto) |
| 内容寻址哈希（blobId） | **BLAKE2b-256**（S6） | `blake2` (RustCrypto) / libsodium |
| 消息哈希（secsync 签名前） | **BLAKE2b**（secsync 既定） | libsodium |
| 口令派生（应用口令） | **Argon2id**（m=64MiB, t=3, p=1） | `argon2` (RustCrypto) |
| 内存抹除 | **Zeroizing**（drop 即抹） | `zeroize` |

## 8.2 哈希常量表（S6，全网唯一）

| 名称 | 算法 | 输出长度 | 编码 | 用途 |
|---|---|---|---|---|
| **blobId** | **BLAKE2b-256(ciphertext)** | 256-bit (32 字节) | **hex 小写** | content-addressed 去重 + relay 防伪校验（`blobId == BLAKE2b-256(收到完整密文)`） |
| plainHash（仅本地） | BLAKE2b-256(plaintext) | 256-bit | hex | 仅本地去重判定 + per-blob key 派生 info（不出本机、不上 relay） |

> **铁律**：全网全设备**必须**用 BLAKE2b-256，否则跨设备 blobId 不一致 → 去重失效 + relay 校验拒收。原 03 章的 BLAKE3 全部按此改为 BLAKE2b-256。02/06 章的「hash(ciphertext)」即指此。

## 8.3 HKDF info 常量表（两条链显式前缀区隔）

**铁律**：传输链一律前缀 `t:`，at-rest 链一律前缀 `a:`，杜绝同名歧义（原 `per_doc_key` 同名两义已删）。所有 HKDF 用 HKDF-SHA256。

| 密钥 | 派生 | 链 | 用途 |
|---|---|---|---|
| `Kdoc`（per-doc 传输 key） | `HKDF(Gk, info="t:doc:" + docId)` | 传输 | 喂 secsync `getSnapshotKey`，加密 Snapshot/Update |
| `Kblob`（per-blob 传输 key） | `HKDF(Gk, info="t:blob:" + plainHash)` | 传输 | 加密 blob 密文后上传 relay（确定性派生，§8.6） |
| `db_key` | `HKDF(KEK, info="a:sqlcipher")` | at-rest | SQLCipher 整库 PRAGMA key |
| `blob_cache(b)` | `HKDF(KEK, info="a:blobcache:" + blobId)` | at-rest | 本机 `blobs/<id>.enc` 缓存加密 |
| `kek_pw_wrap` | `HKDF(Argon2id(pw, salt), info="a:kek-wrap")` | at-rest | KEK 的可选口令封装 |
| SAS 种子 | `HKDF(ss, info="sas" + a_pk + b_pk)` | 配对 | 截断成 SAS 短码 |
| wrapKey（配对传 Gk） | `HKDF(ss, info="wrap" + a_pk + b_pk)` | 配对 | AEAD 封装 Gk 传给新设备 |

> **at-rest 侧没有 per-doc / per-blob AEAD 密钥**（D4 修订）：`doc_updates.payload` 是 Yjs 明文字节，靠 `db_key` 整库加密，不再派生 `a:doc:` 之类。`blob_cache` 是本机缓存文件加密用，与传输 `Kblob` 是两把不同密钥（I4）。

## 8.4 配对握手规约（SAS + X25519 ECDH）

```
设备 A（已在组，持 Gk）                      设备 B（新设备，有长期 ED25519 身份 idB）
  1. 各自生成 ephemeral X25519 keypair (eA/eB)
  2. 经 relay 中转或二维码交换 ephemeral 公钥 epkA ←→ epkB  (relay 可见但改不了——SAS 会暴露篡改)
  3. 双方 ECDH: ss = X25519(e_self, epk_peer)
  4. ★带外认证★: 双方各算 SAS = 截断(HKDF(ss, "sas" + epkA + epkB))  (6 位数字 / 二维码)
     A 显 SAS_A, B 显 SAS_B, 用户人眼比对 / B 扫 A 二维码确认相等
     (MITM 改 epk → 两端 SAS 不同 → 用户中止, TM-7 防护核心; "确认"按钮在用户表示一致前禁用, 无跳过选项)
  5. 一致后: wrapKey = HKDF(ss, "wrap" + epkA + epkB)
     A 把 Gk 用 wrapKey AEAD 封装 → 发 B → B 解出 Gk
  6. A 把 B 的 idB.pub 加进名册, 用 A 的 idA.sk 签名名册变更, 广播 (其他设备验签后接纳)
  7. B 解出 Gk → 派生 per-doc/per-blob 传输 key → 开始同步; B 本地独立生成 KEK/DEK (at-rest 独立, I4)
```

不变量：`Gk` 明文绝不经 relay（relay 只见 epk + wrapKey 封装的密文，解不开）；SAS 是 MITM 唯一闸（不可跳过）；新设备 at-rest 密钥本地独立生成（配对只传传输层信任）；名册权威在设备端（成员变更必须现有设备签名）。

> **评审标注（gap，S-2 spike 必答）**：secsync 是否原生支持「非 relay 权威的设备签名名册」未核实。若不支持，步骤 6 的签名名册层须在 secsync 之上自建（工作量 +1~2 周，计入 M6）。SAS 公钥交换走 relay 中转 vs 二维码：二维码更安全（不经 relay）但要求物理同场，**默认二维码优先、relay 中转兜底**。

## 8.5 KeyHierarchy 最终接口签名（单一真值，06/02 章引用此处）

```rust
pub trait KeyHierarchy {
    /// 打 OS keychain 取 DEK → AEAD_open(kek.enc 的 wrap_by_dek) → KEK；
    /// keychain 无 DEK 时：有 password 走 wrap_by_pw，否则要求重配对（I3）。
    fn unlock(&mut self, password: Option<&str>) -> Result<(), KeyError>;
    /// at-rest 链（HKDF(KEK, "a:...")）
    fn db_key(&self) -> Zeroizing<[u8; 32]>;                       // HKDF(KEK, "a:sqlcipher")
    fn blob_cache_key(&self, blob_id: &str) -> Zeroizing<[u8; 32]>;// HKDF(KEK, "a:blobcache:"||blob_id)
    /// 传输链根（仅交给 SyncProvider，webview 拿派生后的 per-doc/per-blob key）
    fn group_key(&self) -> Zeroizing<[u8; 32]>;
    /// at-rest 链独立轮换（不动 Gk，D4）
    fn rotate_kek(&mut self) -> Result<(), KeyError>;
}
```

> **注**：`KeyHierarchy` **不含** `per_doc_key`（原 06 §4 接口里的 `per_doc_key` 已删——它是已删除的 at-rest per-doc 层的遗留，且与传输 `Kdoc` 同名歧义）。传输 `Kdoc`/`Kblob` 在 webview 侧从 `group_key()` 派生（`TransportKeys` 接口，第 4 章 §4.2），不在 `KeyHierarchy` 里。

## 8.6 nonce 策略不变量（收口确定性 nonce 与 nonce 唯一的表面冲突）

| 加密路径 | nonce 策略 | 安全前提 |
|---|---|---|
| doc Snapshot / Update | **随机 24-byte nonce**（每帧新） | 标准 nonce 唯一 |
| index doc | **随机 nonce** | 同上 |
| awareness（later 若开启） | **随机 nonce** | 同上 |
| **blob（唯一例外）** | **确定性 (key, nonce)**：key=HKDF(Gk,"t:blob:"||plainHash)，nonce 也从该 key 确定性派生 | **每个 per-blob key 在其生命周期内只加密唯一且固定的明文（该图本身）** → 单明文确定单 key，永远只加密一份，不存在同 key 多 nonce |

> **不变量（写死，实现者必读）**：确定性 (key, nonce) **仅限 blob 这一条路径**，用于实现 content-addressed 去重（同明文→同密文→同 blobId）。其安全性依赖「一个确定性 key 只对应一个固定明文、只加密一次」——绝不可把确定性 nonce 推广到 doc update/snapshot/index/awareness 任何其它路径（否则同 key 多 nonce → keystream 复用 + Poly1305 nonce-misuse，可伪造 MAC，灾难）。第 7 章 TM-7/§7.7 的「nonce per-key 不复用」与此不矛盾：blob 路径每个不同明文得到不同 key，同 key 永不复用 nonce。

## 8.7 Gk 轮换的密钥迁移（happy path + 失败处理）

```
轮换 Gk → Gk'（撤销设备触发）:
  1. 现有设备重协商 Gk'（已互信，无需 SAS）
  2. 用 Gk' 重派生所有 Kdoc/Kblob（HKDF，无状态，幂等）
  3. 对每个 doc 强制新 Snapshot（用新 Kdoc 加密）—— note doc ID / index doc ID 不变（S1，与 Gk 解耦）
  4. blob 新引用用新 Kblob；旧 blob 密文已下载者可解（可接受）
  5. meta.group_key_wrapped 用 KEK 重新封装为 Gk'
```

> **评审标注（gap：轮换原子性/失败恢复）**：轮换是多步，中途崩溃需可恢复。设计：轮换以「meta.group_key_wrapped 的原子替换」为提交点——在所有 doc 的新 Snapshot 上传成功 + meta 更新前，旧 Gk 仍有效（幂等可重试）；崩溃后重启检测「轮换进行中」标志，从未完成的 doc 继续生成新 Snapshot。因 index doc ID 与 Gk 解耦（S1 修订），轮换不改任何 relay 房间身份，Snapshot 链延续、订阅关系稳定——这是 S1 修订的直接收益。详细失败矩阵列第 11 章未决（轮换是 P2/M8，MVP 不实现）。

---

# 第 9 章 — 构建 / 打包 / 签名 / 发布

> 把代码变成用户机上能跑、能升级、信任锚正确的产物。面向单人开发者。承接两条上游硬约束：S5 的「SQLCipher 须在 Windows MSVC/cargo-xwin 验证交叉编译」（§9.6 gating）；平台事实「Windows 不可假设 WebView2 预装」（§9.3）。

## 9.0 一页纸速览

| 环节 | 方案 | 关键约束 |
|---|---|---|
| 本地开发 | `npm run tauri dev`，单平台原生跑 | macOS dev 只跑 macOS；Windows 用真机/VM |
| macOS 打包 | `.app`+`.dmg`，**Developer ID 签名 + notarization** | 不用 ad-hoc（致 TCC 反复弹窗） |
| Windows 打包 | 从 macOS 交叉，**cargo-xwin + MSVC + crt-static** 出 `.exe` + NSIS 安装器 | `RUSTFLAGS=-C target-feature=+crt-static`（**必须 env var**）；gnu 死路 |
| WebView2 | 安装器 **bootstrap WebView2 Runtime**，不假设预装 | NSIS `webviewInstallMode=downloadBootstrapper` |
| 版本规范 | Release=`X.Y.Z`（唯一被 tag/CI/发布）；本地 build=`X.Y.Z+B`（B 只进产物名/About，绝不进 manifest） | npm 拒 4 段串 |
| CI | GitHub Actions，macOS runner 同时出 mac+win（cargo-xwin） | 单 runner 省钱 |
| 自动更新 | `tauri-plugin-updater` + `latest.json` 托管 GitHub Releases（不占自托管 VPS） | 与 E2EE 密钥完全无关 |
| 密钥管理 | 三套互不相关 key，全进 keychain/CI secrets，绝不进仓库 | §9.8 |

## 9.1 本地开发

工具链前置（macOS 主开发机）：

```bash
rustup default stable
rustup target add x86_64-pc-windows-msvc aarch64-apple-darwin x86_64-apple-darwin
brew install llvm nsis openssl@3
cargo install --locked cargo-xwin
```

dev 平台边界：`npm run tauri dev` 只跑当前 OS 原生 webview（不做交叉，cargo-xwin 出的 exe 在 macOS 无法运行/调试）；调试 Windows 用真机或 Parallels/UTM VM。macOS dev 若涉及 keychain/nspanel，必须先用稳定身份签名一次（否则 TCC 反复弹）。dev 期 relay endpoint 走运行时配置（环境变量/用户设置），不硬编码进构建产物（S4 精神）。

## 9.2 macOS 打包：签名 + notarization

| 方案 | TCC | 分发 | 成本 | 结论 |
|---|---|---|---|---|
| ad-hoc | 身份每次变 → TCC 反复弹 | 仅本机 | 免费 | ❌ 禁用 |
| Self-Signed | 身份稳定 → TCC 弹一次，但 Gatekeeper 仍拦 | 自己几台机 | 免费 | ⚠️ 过渡 |
| **Developer ID + notarization** | 身份稳定 + Gatekeeper 放行 | 任意 Mac 双击开 | $99/yr | ✅ 正式发布 |

为什么 ad-hoc 致 TCC 反复弹：ad-hoc 签名 cdhash 每次变、无 Team ID 锚定，TCC 按签名身份记授权，身份一变 = 新 app = 权限作废重弹。stickynote 用 keychain 存 DEK + tauri-nspanel（Accessory）都触 TCC，尤其致命。

`tauri.conf.json` macOS bundle：`targets:["app","dmg"]`、`signingIdentity:"Developer ID Application: ... (TEAMID)"`、`hardenedRuntime:true`、`entitlements:"entitlements.plist"`、`app.macOSPrivateApi:true`（nspanel/Accessory 需要）。entitlements 最小权限：`com.apple.security.cs.allow-jit`（WKWebView JS JIT）、`com.apple.security.network.client`（连 relay/blob/update）、`keychain-access-groups`（DEK 存取）。

`tauri build` 在配好 `signingIdentity` + env（`APPLE_SIGNING_IDENTITY` + App Store Connect API key `APPLE_API_ISSUER/APPLE_API_KEY/APPLE_API_KEY_PATH`）后自动做签名与 notarization。`--target universal-apple-darwin` 出 Intel+ARM 通用二进制。Self-Signed 仅作买 Developer Program 前的过渡（自己几台机 TCC 不反复弹，但不解决外发）。

## 9.3 Windows 打包：cargo-xwin + MSVC + crt-static

gnu 是死路：Tauri 官方只支持 MSVC target；`*-pc-windows-gnu` 能编译过但产物在目标机无法运行（WebView2 的 `windows` crate 绑定与 MSVC ABI 耦合，gnu ABI 下崩溃）。唯一正解：cargo-xwin（LLVM `clang-cl` + 自动下载 MSVC CRT/SDK）+ crt-static（静态链 MSVC C 运行时 → 目标机无需 VC++ Redistributable）。

> ⚠️ **关键陷阱（已核实 2026-06）**：`crt-static` **必须走 `RUSTFLAGS` env var，不能写 `.cargo/config.toml`**——config 文件的 target-specific rustflags 会被 cargo-xwin 忽略（cargo-xwin 自己管 rustflags 注入），静默退化成动态链 CRT → 目标机缺 DLL 跑不起来。不报错的静默退化，发布前必须在干净 Win 机验证（§9.6 G3）。

构建脚本 `scripts/build-win.mjs` 固化所有 env：`RUSTFLAGS:"-C target-feature=+crt-static"`、`PATH:"/opt/homebrew/opt/llvm/bin:$PATH"`、`XWIN_CACHE_DIR`，跑 `npm run tauri build -- --runner cargo-xwin --target x86_64-pc-windows-msvc`。

选 NSIS 不选 WiX/MSI（NSIS 在 cargo-xwin 交叉路径支持最好、自带 WebView2 bootstrap、维护成本最低）。

WebView2 Runtime bootstrap（不可假设预装 —— 调研 0-3 已证伪「Win11 预装/自动更新」）：`tauri.conf.json` Windows bundle `webviewInstallMode:{type:"downloadBootstrapper", silent:true}`（安装时从微软下载 Runtime，若缺）、NSIS `installMode:"currentUser"`（免管理员，单人友好）、`languages:["English","SimpChinese"]`。`skip` 模式禁用（已证伪必预装）。**gating**：发布前在全新、没装过 WebView2 的 Win VM 跑安装器确认 bootstrap 真拉下 Runtime 且 app 能起。

Windows 代码签名：起步不签（可接受 SmartScreen「未知发布者」警告，不阻断安装）；EV 证书即时获信誉但 token 在 macOS 交叉链路无法用（要 Windows + 物理 token 或 Azure Trusted Signing/SignPath）。**起步不签 Windows**，macOS 签名优先级远高于 Windows（TCC 反复弹是功能性 bug，SmartScreen 只是警告）。

## 9.4 版本规范（严格 SemVer）

| 概念 | 形态 | 出现在哪 | 谁能改 |
|---|---|---|---|
| **Release** | `X.Y.Z`（3 段） | git tag / CI / GitHub Release / `latest.json.version` / `tauri.conf.json.version` | 唯一被 tag/发布；按批次发，bump 取批次最大影响 |
| **本地 build** | `X.Y.Z+B`（build-metadata） | 只进产物名 + About | B 每次本地构建 +1，发版重置；绝不进 manifest |

为什么 `+B` 绝不进 manifest：npm 和 Tauri 都拒绝 4 段串/build-metadata 进 manifest（`1.2.3+5` 让 `npm install` 报错、让 updater 版本比较混乱，`+B` 在 SemVer 不参与版本优先级比较）。`+B` 是纯展示标签。

单一版本真值源（`scripts/version.mjs`）：X.Y.Z 真值在 `tauri.conf.json`，B 由本地计数器 `.build-counter`（gitignore，每次 +1，发版重置）。CI 发布不带 `+B`（CI 构建即 release）。用 `release-cut` 类脚本发版时对齐 `tauri.conf.json.version`+`package.json.version`+git tag（三处一致才放行）。

## 9.5 CI（GitHub Actions）

起步用**单 macOS runner + cargo-xwin 交叉出双平台**（Windows 起步不签名，交叉链路已本地跑通，单 runner 最省）。待真上 Windows 签名（需 Windows runner + 证书）时切到双平台 matrix。

发布 workflow（`release.yml`）：`on: push: tags: ["v*.*.*"]`（仅 X.Y.Z tag 触发）；`runs-on: macos-14`；装 rust targets + llvm + nsis + cargo-xwin + node；macOS 签名+notarize（凭证从 secrets）；Windows cargo-xwin 交叉（`RUSTFLAGS=-C target-feature=+crt-static` 在 job env 注入）；`tauri-apps/tauri-action@v0` 建 draft Release + `includeUpdaterJson:true` 自动产 `latest.json`；`releaseDraft:true` 先建草稿、人工 review 后手动发布。SemVer gating：release job 开头校验 `github.ref_name`（去 v）== `tauri.conf.json.version` == `package.json.version`，不一致 fail。

## 9.6 发布前 gating 验证清单（任一不过不许发布）

| # | 验证项 | 怎么验 |
|---|---|---|
| G1 | **SQLCipher 在 Windows MSVC 目标链接通过 + crt-static 自包含**（S5 明列） | `libsqlite3-sys` 用 `bundled-sqlcipher-vendored-openssl` feature（SQLCipher+OpenSSL 源码一起 vendored）；交叉 build 通过后在干净 Win VM 跑 app 确认能开库读写 |
| G2 | **WebView2 bootstrap 在全新机真拉下 Runtime** | 纯净 Win10 LTSC（从没装过 Edge/WebView2 的 VM）跑 `_setup.exe`，确认 Runtime 被装、app 起 |
| G3 | **crt-static 真静态链了 CRT（没静默退化成动态）** | 干净 Win VM（无 VC++ Redistributable）跑 `.exe`；或 `dumpbin /dependents app.exe` 确认不依赖 `vcruntime140.dll`/`msvcp140.dll` |
| G4 | **macOS notarization staple 成功 + 别人机 Gatekeeper 放行** | 把 `.dmg` 拷到另一台没开发环境的 Mac，双击直接开；`spctl -a -vvv` 应显 `accepted source=Notarized Developer ID` |
| G5 | **自动更新端到端** | 装旧版 → 发新 tag → 确认 app 真弹更新并装成功（mac+win 各验一次） |

## 9.7 自动更新（tauri-plugin-updater + GitHub Releases，与 VPS 解耦）

**`latest.json` 托管 GitHub Releases，不占自托管 VPS**。关键理由——自动更新与同步 relay 是两套完全独立的东西，绝不能混在同一 VPS：同步 relay 只做 E2EE 密文中转（只见密文、不该知道版本/产物分发），把 update server 塞进 relay 会让它多一个明文产物分发职责、污染零知识安全模型。职责分离：更新走 GitHub（公开 CDN），同步走自托管 VPS（零知识 relay）。若将来必须自托管 update（GitHub 不可达地区），做成独立静态文件服务，与 relay 进程/端口/信任域完全隔离，不复用 relay 任何密钥。

`tauri.conf.json`：`bundle.createUpdaterArtifacts:true`；`plugins.updater.endpoints:["https://github.com/<owner>/stickynote/releases/latest/download/latest.json"]`；`pubkey:"<updater 公钥>"`。capability 加 `updater:default/allow-check/allow-download-and-install`。

`latest.json`（tauri-action 自动产）：`version`（=tauri.conf.json.version，X.Y.Z 无 +B）、`platforms.darwin-universal` / `windows-x86_64` 各含 `signature`（构建时 `TAURI_SIGNING_PRIVATE_KEY` 签的 `.sig`）+ `url`。更新策略 = **后台静默下载、下次启动应用**（便签常驻 app，不弹窗打断写便签）。

## 9.8 代码签名 / 密钥管理（三套互不相关的 key）

| key | 干什么 | 存哪 | 丢了的后果 |
|---|---|---|---|
| **Apple Developer ID 证书 + notarization 凭证** | macOS 签名+公证 | login keychain；CI 用 `.p8` 进 secrets | 重新申请即可，旧产物不受影响 |
| **Tauri updater 签名 keypair** | 签每个更新产物，updater 用 `pubkey` 验 → 防投毒更新 | 私钥 `~/.tauri/` + CI secrets；公钥进 `tauri.conf.json` | **灾难：丢了无法再给已装用户推更新**（pubkey 已嵌用户端，换 key=老用户全失联） |
| **E2EE 同步密钥**（D4 DEK/KEK + S3 ED25519/X25519 Gk） | 同步 E2EE + at-rest | OS keychain / SQLCipher / 设备本地 | 走 D4 恢复矩阵重配对重建 |

**E2EE key 与构建/签名/更新 100% 无关——它是运行时安全，不进任何构建产物或 CI**。存放铁律：仓库里零密钥零证书（`.gitignore` 含 `*.key *.p8 .build-counter .env`）；updater 私钥灾备（离线备份到至少两处独立位置，因丢了=永远无法推更新；`npm run tauri signer generate -w ~/.tauri/stickynote-updater.key` 设强密码）。

## 9.9 端到端发布流程（单人 checklist）

```
1. 本地迭代 (B 计数器递增, 仅本地)
2. 批次攒够 → 决定 Release 号 X.Y.Z (bump 取批次最大影响)
3. release-cut: 对齐 tauri.conf.json.version + package.json.version = X.Y.Z; 写分组 changelog
4. 本地预 gating (§9.6 G1-G5)
5. git tag vX.Y.Z && git push --tags  ← 唯一触发 CI 发布
6. CI: 构建 universal mac + 交叉 win → 签 mac+notarize → 签 updater 产物 → tauri-action 建 draft + latest.json
7. 人工 review draft → 手动 Publish  ← 草稿门, 防误发
8. 验证 G5 自动更新真生效
9. B 计数器重置
```

---

# 第 10 章 — 实施路线图 / 里程碑 / spikes

> 排期级三问：先做哪些 spike 提前击穿最大不确定性；里程碑怎么切（M0..M8）+ 可验证验收标准；单人工作量粗估与执行顺序。

## 10.1 总体形状：spike 先行 → 单机加密闭环 → 同步层 → 打包分发

- **同步放最后（M6），但同步可行性 spike 放最前（S-2）**：实现可晚，但「secsync 能不能用、自建签名名册是否需自做、relay 用什么语言」必须早知道。
- **前 5 个里程碑做完即一个可用的单机加密便签 app（M0–M5）**——同步无限期延后时这是有独立价值的安全中间态。
- **安全基础设施一旦做就必须正确**：at-rest 加密（M3）、E2EE/配对（M6）不后补；「先明文跑通」例外仅限 M2 本地 dev 临时态。

```
spike 阶段(并行/前置)         交付里程碑(串行主线)
S-1 CRDT×Tauri 持久化  ──┐
S-2 secsync E2EE PoC   ──┼──► M0 外壳骨架(三窗形态)
S-3 nspanel/多窗形态   ──┘     │
S-4 Windows 交叉编译   ──────► │ (S-4 解锁 Windows 目标,M7 前必须绿)
                               ▼
                              M1 编辑器单机(Tiptap+Yjs,内存) → M2 本地持久化(SQLite Yjs 字节,先明文)
                               → M3 at-rest 加密(SQLCipher+KeyHierarchy) → M4 富文本 must+贴图 blob(本地)
                               → M5 组织/搜索/Pin/便利贴(index doc)  ★ 可用单机加密 app
                               → M6 同步层(SyncProvider+secsync+relay+配对)  ★最高风险
                               → M7 打包/签名/Windows 分发 → M8 加固/Beta
```

## 10.2 里程碑

每个里程碑 = 交付物 + 可执行验收标准。

### M0 — 外壳骨架（三类窗口形态）

交付物：Tauri 2 工程；macOS `tauri-nspanel + Accessory`（无 Dock）；Windows `tray + 无边框窗口`；三类窗口空路由（主面板 A / 便利贴 B / 设置 C，同一前端 bundle 不同路由）；全局热键唤起空面板。
验收：(1) macOS 启动无 Dock 图标、菜单栏有图标、点开空面板；(2) Windows 托盘有图标、点开无边框空窗；(3) 全局热键 <300ms 弹出空窗；(4) 单实例（二次启动激活已有）；(5) 三类窗口能各自开关、便利贴可 always-on-top。

### M1 — 编辑器单机闭环（Tiptap + Yjs，内存态）

交付物：Tiptap 集成（StarterKit `history:false` + Collaboration）；`y-prosemirror` 绑定 ↔ `Y.XmlFragment`；一条 note = 一个 `Y.Doc`；编辑产生 Yjs update（先只在内存）。
验收：(1) 便利贴窗里输入富文本所见即所得；(2) 撤销/重做走 `Y.UndoManager`；(3) 程序内构造两个 `Y.Doc` 互发 update，并发编辑同段落 CRDT 收敛、**勾选框状态一致**；(4) Rust 端只见 `encodeStateAsUpdate` 字节、不解析。

### M2 — 本地持久化（SQLite 存 Yjs update 字节，先明文）

交付物：Rust `store` crate；`doc_updates` 表（先**不加密**，明文 SQLite 跑通字节往返）；IPC `persist_update`/`load_doc`；启动回灌；周期 full-state snapshot + 增量段 + 基础 compaction 骨架。
验收：(1) 编辑→关窗→重启→内容完整回灌；(2) 写 1000 条 update 后 compaction 成新 state，log 不无限增长；(3) Rust 日志确认只 append 不透明字节；(4) **明文是临时态**，产物绝不分发，M3 立即收口。
注：这是全项目**唯一**允许「先明文跑通」的例外，严格限于本地 dev、不进任何分发包。

### M3 — at-rest 加密（SQLCipher + KeyHierarchy）

交付物：`rusqlite bundled-sqlcipher` 整库加密；`KeyHierarchy`（DEK 存 keychain via `keyring` crate → 解 KEK → 派生 db_key / blob_cache key）；可选 Argon2id 口令解锁；HKDF info 用第 8 章常量表。
验收：(1) DB 文件十六进制看是密文；(2) DEK 在 keychain（`security find-generic-password` / Windows 凭据管理器可见条目，值不可读）；(3) 清空 keychain 条目后无法解库但可重配对重建；(4) `unlock()`→`db_key()`→`blob_cache_key()`→`group_key()` 接口齐备（**无 `per_doc_key`**，评审修正）；(5) macOS keychain 访问不因 ad-hoc 签名反复弹（M3 用 self-signed 临时验证，依赖 M7 正式签名）。

### M4 — 富文本 must 集 + 贴图 blob（本地路径）

交付物：富文本 must 集（H1–H3/段落/加粗/斜体/三种清单含勾选框）；图片走 D3 blob 路径（贴图→加密成 content-addressed blob 存本地缓存，note doc 内只存 `stickynote-blob://<blobId>` 引用，`Image.allowBase64:false`）；`register_uri_scheme_protocol` 解密喂 `<img>`；**relay blob 暂存先不接，纯本地**。
验收：(1) 三种清单 + 勾选框可勾、状态持久；(2) 贴图后 doc 内是 `stickynote-blob://` 引用非 base64；(3) 同图贴两条便签只存一份（去重）；(4) 重启后图片仍能本地解密显示；(5) **blobId = BLAKE2b-256(ciphertext)**（评审修正：统一哈希）。

### M5 — 组织 / 搜索 / Pin / 便利贴（index doc 落地）

交付物：`index` doc（`notes`+`tags`+`noteTags`+排序/置顶/墓碑/便利贴位置，**ID = 建组随机 UUIDv7**）；主面板 A 只渲染 index doc 投影到 `note_index`；打 tag/按 tag 过滤/标题搜索/最近编辑排序；置顶 + 钉桌面便利贴 + 软删除墓碑；**跨窗口同 doc 一致性（`sticky://doc-updated` emit + applyUpdate，评审修正升 must）**。
验收：(1) 主面板秒开渲染清单（懒加载）；(2) 打 tag/过滤/标题搜索/排序全可用；(3) 删除走墓碑不真删；(4) index doc 也是 CRDT（程序内模拟两端并发新建/打标不互相覆盖）；(5) 便利贴钉桌面 always-on-top、关窗即存；(6) **同便签同时开面板预览 + 桌面便利贴时编辑互相可见**（评审修正）。
★ **此处即「可用的单机加密便签 app」**，有独立价值的可发布中间态。

### M6 — 同步层（SyncProvider + secsync + relay + 配对）★最高风险

交付物：`SyncProvider` 接口先行；secsync 作首个实现；**relay = 官方 Node `secsync-server`（D7）** + 独立 blob 暂存服务；per-doc 多房路由；index+note 双 doc 懒加载同步；blob 暂存端点（PUT/GET + 分块续传）+ 自定义协议 handler 接 relay；S3 配对（ED25519 + 带外 SAS/QR + X25519 ECDH + 成员名册签名授权）；离线编辑重连 CRDT 合并（无 LWW）。
验收：(1) 两台设备 SAS/QR 配对成功，index 清单先同步可见，打开某便签拉正文，**勾选框状态两端一致**；(2) 两端离线各改一处→联网→CRDT 合并不丢数据；(3) relay 抓包确认**只见密文 + Document ID + clock**，看不到正文/标题/tag 明文；(4) 贴图在 A 设备→B 设备能解密显示（blob 经 relay 暂存往返）；(5) secsync 全程藏 SyncProvider 后（grep 业务代码无直接 secsync import）；(6) `Gk` 暴露面核实（能否 Rust 派生 Kdoc 只把 Kdoc 给 webview）；(7) **secsync 是否原生支持设备签名名册已核实**（评审新增，若不支持则自建层工作量已计入）；(8) **P0 spike 数据不保留、不迁移**（评审修正：固定 documentKey 仅 spike，M6 第一行用 per-doc Kdoc）。
务实排序：P0 单 doc 打通 secsync 往返（**仅 S-2 spike**）→ P1 多设备 SAS 配对 + 双 doc 路由 + blob 暂存 → P2 awareness（later）/撤销/GC（推 M8）。**不要一上来实现 Gk 轮换矩阵**。

### M7 — 打包 / 签名 / Windows 分发

交付物：macOS 签名（Developer ID 或 Self-Signed）+ notarization；Windows MSVC via cargo-xwin + crt-static 自包含 exe；WebView2 Runtime bootstrap 进安装器；版本规范落地（Release=X.Y.Z，本地 build=X.Y.Z+B 绝不进 manifest）；`tauri-nspanel` git 依赖 **pin commit hash**。
验收：(1) macOS 产物在全新用户账户安装后首启不反复弹 TCC/keychain；(2) Windows exe 在无 Rust/无 VC++ runtime 的干净 Win11/Win10 双击能跑；(3) 干净机若无 WebView2，安装器自动 bootstrap 后能跑；(4) `release-cut` 校验版本声明点一致，manifest 内无 4 段串；(5) SQLCipher 在 Windows MSVC 目标静态链接通过（S-4 spike 已先验）。

### M8 — 加固 / Beta 前补强（v1 should 批）

交付物（按价值挑，不全做）：同步状态指示、设备列表/撤销设备 + Gk 轮换 + 强制 Snapshot、墓碑 GC + blob keepalive/TTL 清理、回收站恢复 UI + 永久删除、正文全文搜索（FTS5）、应用锁（TouchID/Hello）、便利贴位置/颜色持久化。
验收：(1) 撤销某设备后该设备无法再产出被接受的 update；(2) 删便签 → blob 引用归零 → 保守 GC（晚删不错删）；(3) 全文搜索能命中正文；(4) 同步状态指示反映 offline/connecting/online。

### 里程碑总表

| M | 名称 | 核心交付 | 一句话验收 | 是否对外可发 |
|---|---|---|---|:---:|
| M0 | 外壳骨架 | 三窗形态 + 热键 | 无 Dock 菜单栏/托盘起得来，热键 <300ms | 否 |
| M1 | 编辑器内存闭环 | Tiptap+Yjs+y-prosemirror | 富文本可编 + 程序内并发收敛 | 否 |
| M2 | 本地持久化 | SQLite 存 Yjs 字节(明文) | 重启回灌完整 + compaction 不爆 | 否(临时态) |
| M3 | at-rest 加密 | SQLCipher+KeyHierarchy+keychain | DB 是密文 + DEK 在 keychain | 否 |
| M4 | 富文本+blob | must 集 + 贴图 blob 本地 | doc 内是 blob:// 引用非 base64 | 否 |
| M5 | 组织/搜索/便利贴 | index doc + tag + 便利贴 + 跨窗口一致 | **可用单机加密 app** | **是(单机版)** |
| M6 | 同步层 | SyncProvider+secsync+relay+配对 | 两端勾选框一致 + relay 只见密文 | 是(同步版) |
| M7 | 打包分发 | 双平台签名 + win 自包含 exe | 干净目标机双击能跑 | **是(分发)** |
| M8 | 加固 beta | 撤销/GC/全文搜索/应用锁 | 撤销设备生效 + GC 保守 | 是(beta) |

## 10.3 ASCII 甘特（单人，周为单位，粗估）

```
周次:        1   2   3   4   5   6   7   8   9  10  11  12  13  14  15  16  17  18  19  20
S-1 CRDT    │███│                          (spike,2-3d)
S-2 secsync │   │███│███│                  (spike,~1wk,最高不确定性)
S-3 nspanel │███│███│                       (与 S-1/S-2 并行)
S-4 xwin    │       │███│                   (spike,2-4d)
M0 外壳     │   │███│███│
M1 编辑器   │           │███│███│
M2 持久化   │                   │███│
M3 加密     │                       │███│███│
M4 富文本   │                               │███│███│
M5 组织     │                                       │███│███│
M6 同步     │                                               │███│███│███│███│ 最高风险,放最后
M7 打包     │                                                               │███│███│
M8 加固     │                                                                       │███│███│
```

关键依赖：S-2 必须在 M6 开工前结论明确；S-4 必须在 M7 前绿；S-1 喂 M2；S-3 喂 M0。若 S-2 判定 secsync 不可用，M6 改走 fallback（自建 Yjs-on-VPS），M6 区间翻倍（R-1）。

## 10.4 工作量粗估（全职等效）

| 阶段 | 区间 | 备注 |
|---|---|---|
| 4 个 spike | 2–3 周 | S-1/S-3 并行 ~1 周 + S-2 ~1 周 + S-4 插空 2–4 天 |
| M0–M2 | 3–4 周 | 形态 + Tiptap+Yjs + SQLite 字节往返 |
| M3 | 1.5–2 周 | KeyHierarchy + keychain + SQLCipher，安全代码慢工 |
| M4–M5 | 3–4 周 | ★做完即可发单机版 |
| M6 ★ | 4–6 周（**+1~2 周若自建签名名册**） | 最高方差：secsync 顺=4 周，fallback=翻倍 |
| M7 | 1.5–2 周 | 双平台签名 + win 交叉（S-4 已先验则快） |
| M8 | 2–3 周 | 按价值挑做，可裁剪 |
| **合计到可发分发版（含同步）** | **~17–24 周全职等效** | M5 单机版可在 ~11–15 周先发 |

## 10.5 建议执行顺序 + 三条务实纪律

```
1. spike 扫雷   S-2(go/no-go secsync + 签名名册支持) 优先 + S-1/S-3 并行 + S-4 插空
                └─ 四个全绿前不进 M6; S-2 红则现在就规划 fallback
2. 单机闭环     M0 壳 → M1 编辑器(内存) → M2 持久化(明文临时态)
3. 加密收口     M3 SQLCipher+KeyHierarchy  ← M2 明文态在此立即收口
4. 产品 must    M4 富文本+blob本地 → M5 组织/便利贴/index doc/跨窗口一致
                ★★ 发 M5: 可用的单机加密便签 app (止损点) ★★
5. 同步         M6 SyncProvider+secsync+relay+SAS 配对 (P0→P1, P2 推 M8)
6. 分发         M7 双平台签名 + win 自包含 exe + WebView2 bootstrap
7. 加固 beta    M8 撤销/GC/全文搜索/应用锁 (按价值挑, later 不碰)
```

三条纪律：(1) **spike 失败得早才值钱**——S-2 红了现在转 fallback 只损失 1 周，M6 才发现损失 4 周。(2) **M5 是止损点**——做到 M5 就有能用、能加密、能发的单机便签 app，是抵御「单人热情在最难的同步层耗尽」（R-11）的结构性保险。(3) **严守切分，不在 later 项偷时间**——便利贴颜色/拖拽排序/分享单条/Gk 轮换矩阵都是 later 或 P2，关键路径打穿前碰它们就是范围蔓延。

---

# 第 11 章 — 风险登记册 / 建议先做的 spikes / 未决问题

## 11.1 建议先做的技术 spikes

每个 spike = 抛弃式最小原型，目标是布尔结论 + 一个具体参数，不是可复用代码。执行序 **S-2 > S-1 ≈ S-3 > S-4**（S-2 最可能推翻整章，优先）。

### S-1 — Yjs×Tauri 持久化 + at-rest 集成最小原型（2–3 天，喂 M2）

击穿：webview ↔ Rust 之间 `encodeStateAsUpdate`/`applyUpdate` 字节往返的 IPC 开销与正确性；SQLCipher 整库加密下存/取字节是否顺畅；启动回灌重建大 doc 的耗时。
原型：Tauri 2 空壳 + webview 里 `Y.Doc`，编辑触发 `encodeStateAsUpdate` → IPC → 存进 `rusqlite bundled-sqlcipher` 加密库；重启 → 读字节 → IPC 回 webview → `applyUpdate`。不接编辑器 UI、不接同步。
拿到：(1) 字节往返无损、重建后 `encodeStateVector` 一致；(2) **1 万 op 级 doc 回灌耗时数字（回填校准第 4 章 §4.1 的 300/150 阈值）**；(3) `bundled-sqlcipher` 在 macOS 本机链得上。
失败 fallback：IPC 大 doc 卡顿 → 改用 Tauri 二进制通道；SQLCipher 本机都链不上 → 提前触发备选（SQLite + 应用层字段加密）。

### S-2 — secsync 端到端打通 PoC ★最高优先（~1 周，喂 M6）

击穿：secsync 是 beta/单作者/~230 stars/无正式 release（**全项目最可能推翻整章的不确定性**）。连带未知：(a) relay 默认 Node `secsync-server` 而既定栈曾偏好 Go；(b) blob 暂存与 secsync-server 同进程还是独立；(c) `Gk` 在 webview 暴露面（能否 Rust 派生 Kdoc 只给 webview Kdoc）；(d) awareness 是否走 E2EE；(e) **secsync 是否原生支持「非 relay 权威的设备签名名册」（评审新增必答项）**。
原型：跑通一条便签、单 group、**固定 documentKey（仅 spike）**、本地 relay 的 secsync 往返：Tiptap+Yjs → `useYjsSync` → 官方 Node `secsync-server`（本地）→ 第二 client 收到并合并。两个浏览器 tab 模拟两端。
拿到：(1) 布尔结论：secsync v0.5.0 能不能在我们的栈跑通往返；(2) pin 的确切 commit hash + 是否需 vendor；(3) relay 帧里能 peek 哪些字段（决定 Go relay 复刻可行性，虽 D7 已定走 Node）；(4) `getSnapshotKey` 是否强制 webview 持有超过 `Kdoc` 的密钥；(5) **awareness 是否明文中转**（若是，列 fallback 或自行加密）；(6) **签名名册支持结论**（若不支持，M6 +1~2 周）。
失败 fallback：secsync 装不上/API 背离/不收敛 → 立即转 fallback 评估（自建 Yjs-on-VPS，marklite 经验，SyncProvider 抽象让只换 provider）。
**go/no-go 硬门槛（评审采纳）**：S-2 投入 ~1.5 周仍跑不通单 doc 往返，即判 no-go 转自建 Yjs-on-VPS，不无限投入。

### S-3 — tauri-nspanel 菜单栏面板 + 桌面便利贴多窗口 PoC（3–5 天，可与 S-1/S-2 并行，喂 M0）

击穿：`tauri-nspanel` 是 git 依赖（非 crates.io、锁 v2.1 分支）供应链风险；`Accessory` 无 Dock + 面板 auto-hide vs 便利贴常驻的失焦行为差异；Windows `tray + 无边框 always-on-top` 多窗等价；macOS 辅助功能权限对全局热键的首启拦截。
原型：macOS nspanel + Accessory 起菜单栏下拉面板（失焦 auto-hide）+ 独立便利贴窗（always-on-top、失焦不收）；Windows tray + 两个无边框窗等价；全局热键唤起。纯空窗、无编辑器。
拿到：(1) 无 Dock 图标确认；(2) 面板 auto-hide / 便利贴常驻两种失焦行为都能配出来；(3) `tauri-nspanel` pin 的 commit hash；(4) macOS 全局热键未授辅助功能时的失败现象 + 引导检测点；(5) 多便利贴窗能同时 always-on-top。
失败 fallback：nspanel v2.1 与当前 Tauri 2 不兼容/停更 → 自维护 fork 或退化为普通无边框 + 手动 always-on-top。

### S-4 — Windows cargo-xwin 交叉编译 + WebView2 bootstrap + SQLCipher 链接验证（2–4 天，喂 M7）

击穿：从 macOS 出 win exe 唯一正解 = MSVC via cargo-xwin + crt-static（gnu 死路）——本项目特有拦路虎是 **SQLCipher**：`rusqlite bundled-sqlcipher` 在 MSVC/cargo-xwin 能否 crt-static 静态链接、SQLCipher 依赖的 OpenSSL 在交叉编译下怎么解（06 章自评「最大未验证假设」）；`keyring`/`argon2`/`zeroize` 跨平台编译；WebView2 在干净目标机 bootstrap。
原型：含 `rusqlite bundled-sqlcipher` + `keyring` + `argon2` 的最小 Rust+Tauri2 工程，cargo-xwin 交叉编译出 win exe（crt-static），拷到干净 Win11/Win10 目标机（无 Rust、无 VC++ runtime、可选无 WebView2）双击运行，验证能开 SQLCipher 加密库 + 弹窗。
拿到：(1) 布尔结论：SQLCipher 能不能 crt-static 静态链进 win exe；(2) OpenSSL 依赖处理方式记录（`bundled-sqlcipher-vendored-openssl`?）；(3) 干净机无 WebView2 时安装器 bootstrap 可行路径；(4) exe 无 DLL 依赖自包含运行确认。
失败 fallback：SQLCipher 无法 crt-static 链上 → 换普通 SQLite + 应用层字段加密（失去整库一刀切简洁，需加密章/第 8 章重拍）。WebView2 bootstrap 不通 → 安装器内嵌 Evergreen Bootstrapper。

### spike 与里程碑依赖矩阵

| spike | 击穿 | 喂哪个里程碑 | 若失败推翻 |
|---|---|---|---|
| S-1 | Yjs 字节往返 + SQLCipher 存取 | M2 | 第 6 章（持久化形态） |
| S-2 | **secsync 可用性 + 签名名册 + awareness E2EE** | M6 | **第 4 章整章**（改 fallback） |
| S-3 | nspanel 形态 + 多窗失焦 | M0 | 第 5 章（外壳形态） |
| S-4 | **SQLCipher×cargo-xwin** + WebView2 | M7 | 第 6 章（at-rest 方案）+ 构建可行性 |

> 四个 spike 全绿之前不要进 M6。

## 11.2 风险登记册（每条含「触发信号」早期预警）

| ID | 风险 | 概率 | 影响 | 缓解 | 触发信号 |
|---|---|:---:|:---:|---|---|
| R-1 | secsync beta 不可用/停更/API 背离/不支持签名名册 | 中 | 高 | S-2 go/no-go + 硬门槛 1.5 周；SyncProvider 可换；pin commit + vendor；fallback=自建 Yjs-on-VPS | S-2 跑不通往返；仓库 >6 月无提交；API 与文档对不上；名册只能信 relay |
| R-2 | relay 元数据泄露超已承认面（awareness 光标/在线、UUIDv7 时间前缀） | 中 | 中-高 | UUIDv7 不含明文；正文/标题/tag 全 E2EE；**awareness MVP 关闭**，开启须走 secsync E2EE（S-2 核实） | S-2 抓包发现 awareness 帧含明文光标/选区；relay 日志能聚类活跃画像 |
| R-3 | 跨端 CRDT 一致性 bug（重叠格式错误合并 / index doc 并发覆盖） | 低-中 | 高 | Yjs `Y.XmlFragment`+`y-prosemirror`（工程化规避 Peritext 缺陷）；M1/M5/M6 都设「程序内模拟两端并发收敛」验收；勾选框一致是硬验收 | M1 测试中 `fox 丢加粗`类格式丢失；两端勾选框不一致；离线合并后段落重复/丢失 |
| R-4 | SQLCipher × cargo-xwin 交叉编译失败（OpenSSL/crt-static）——06 章「最大未验证假设」 | 中 | 高 | S-4 真实 win 目标实测；fallback=SQLite + 应用层字段加密 | S-4 链接报 OpenSSL 符号未定义；crt-static 与 bundled-sqlcipher 冲突；win exe 缺 DLL |
| R-5 | WebView2 Runtime 在目标机缺失（Win11 预装已证伪） | 中 | 中 | 安装器内嵌 Evergreen Bootstrapper；S-4 在无 WebView2 机验证 bootstrap | 干净 Win10/早期 Win11 白屏/启动即崩 |
| R-6 | macOS ad-hoc 签名致 TCC/keychain 反复弹窗 | 中 | 中 | M7 用 Developer ID 或稳定 Self-Signed + notarization；M3 用稳定 self-signed 临时验证 | M3 每次启动 keychain 重新授权；TCC 权限重签后失效；新账户首启反复弹 |
| R-7 | 关键 git 依赖成熟度（`tauri-nspanel` v2.1，与 secsync 同类） | 低-中 | 中 | pin commit hash 非浮动 branch；S-3 验证兼容；fallback=自维护 fork 或退化普通窗 | nspanel 分支与 Tauri 2 新版编译报错；上游 >6 月无提交 |
| R-8 | 跨窗口同 doc 双开一致性（评审已升 must，从绕过改实做） | 低 | 低-中 | **`sticky://doc-updated` emit + applyUpdate（第 5 章 §5.6，M5/M6 must）**，不再用单活动实例绕过 | 同便签两窗同开编辑互不可见；关一窗丢另一窗未存改动 |
| R-9 | compaction 依赖 webview 在场（冷 doc 无法压实） | 低 | 低 | 接受冷 doc 不 compaction，或 later 后台隐藏 webview 静默重算；compaction 跑 Web Worker 防阻塞 | 长期未打开便签 update log 膨胀；大 doc compaction 时编辑卡顿 |
| R-10 | 投影一致性失效（index doc CRDT → note_index SQL 投影单向刷新失败） | 低 | 低 | 用 index doc state vector 摘要作 watermark 对账，启动校验、不一致全量重投影 | 清单与实际便签数对不上；打 tag 后清单不刷新 |
| R-11 | 单人开发者带宽/范围蔓延（8 里程碑 + 4 spike + E2EE 全栈，易在 M6 耗尽热情） | 中 | 中 | M5 即「可用单机加密 app」止损点；严守 must/should/later 切分；不在 M6 前实现 Gk 轮换矩阵 | 在非关键路径（颜色/拖拽/分享单条）花时间；M6 反复重写；迟迟不发 M5 |
| R-12（评审新增） | recovery 缺口：单设备用户无第二设备时，`.snbk` 跨机依赖应用口令，而应用口令是 should/可选 | 中 | 中 | MVP 砍 recovery key 助记词；首次同步/配对前对「无 OS 登录密码 且 未设应用口令」用户强提示设口令（第 7 章 §7.10）；多设备冗余是主路径 | 单设备用户换机/丢机后 .snbk 无口令无法解；用户无应用口令也无第二设备 |
| R-13（评审新增） | 跨设备 blob GC 活性：被引用却因某设备长期离线没 keepalive 而被误删 | 低 | 中 | 保守晚删（TTL 远超所有设备最大离线窗口估计）；引用计数权威=扫 CRDT；M8 定保守阈值 | 某设备离线很久后回来发现已引用图片在 relay 被删需重传 |

风险热力图（最该盯三条）：**R-1（secsync，推翻第 4 章）、R-4（SQLCipher×win，推翻第 6 章 at-rest）、R-3（CRDT 一致性，产品正确性命根）**。前两由 S-2/S-4 提前击穿，第三由 M1/M5/M6「并发收敛」硬验收持续把守。R-11 是元风险，缓解靠 M5 止损点 + 严守切分。

## 11.3 未决问题（openQuestions）

牵动排期/里程碑边界的未决项（已在评审中收口的不再列）：

1. **secsync 是否原生支持非 relay 权威的设备签名名册**（S-2 必答，第 8 章 §8.4 / 第 7 章 TM-4）：若不支持，自建签名名册层工作量 +1~2 周计入 M6。这是方案最强安全承诺（relay 塞不进新设备）的前提。
2. **awareness 是否真走 E2EE**（S-2 必答，第 4 章 §4.6 / TM-14）：若明文中转则光标/选区泄露超出已承认元数据面 → 自行加密或保持 MVP 关闭。
3. **blob 暂存服务与 secsync-server 是否同进程/同端口**（S-2 输出，D7）：直接影响 M6 部署 1 个还是 2 个后端服务，以及运维与威胁面。
4. **Gk 轮换的失败原子性/恢复矩阵**（第 8 章 §8.7）：轮换是多步，中途崩溃的失败处理只写了 happy path；轮换是 P2/M8，MVP 不实现，但实现前须补失败矩阵。
5. **跨设备 blob GC 安全删除判定的保守阈值**（第 3 章 §3.4 / R-13）：「被引用却因某设备长期离线没 keepalive 而被删」的活性问题，M8 实现 GC 时定保守阈值。
6. **CJK 全文搜索召回**（第 6 章 §6.5）：unicode61 逐字切分召回偏宽，是否引入 `fts5-icu`（native 依赖）待中文便签量与体验反馈后决定。
7. **M5 单机版是否真的对外发布**（产品决策）：本方案设 M5 为可发布止损点，但单机版无同步是否构成可上架产品形态待拍板；若仅内部 checkpoint，则止损点的结构性保险价值下降（R-11 缓解减弱）。
8. **relay 中转 vs 二维码作 SAS 公钥交换默认路径**（第 8 章 §8.4）：默认二维码优先、relay 中转兜底；需在 S-3/M6 确认两设备物理同场是否常见。
9. **Windows 代码签名上不上、何时上**（第 9 章 §9.3）：起步不签（接受 SmartScreen 警告），待真实用户量起来后决定 OV/EV 证书 + CI 从单 macOS runner 切到双平台 matrix。
10. **M7 双平台签名证书获取前置期**：Apple Developer ID（$99/年 + 审核）有外部前置期，若走正式签名需在 M5 前就启动证书申请，避免 M7 卡在等证书。

---

# 第 12 章 — UI/UX 设计规格（对标 Apple Notes）

> stickynote — macOS + Windows 富文本便签 app。本章定义全部界面、交互、视觉 token 与可访问性规格，是"长什么样、怎么操作"的真值源。
>
> 本章严格服从上游：架构宪法 `docs/00-decisions.md`、产品规格 `docs/sections/01-product-spec.md`。凡涉及数据模型/同步/加密/存储/形态实现的取舍，本章只声明"UI 表现要什么"，不重新论证已锁定决策。任何与上游冲突的 UI 设计都视为 bug。
>
> 既定约束（本章必须吻合，不复述论证）：
> - **三类窗口**（产品规格 §3）：A 主面板（菜单栏/托盘下拉，只渲染 index doc，**不加载任何正文**）；B 便利贴窗口（无边框 always-on-top 小窗，每窗一个 Tiptap + note doc）；C 设置/配对窗口（普通窗口）。
> - **组织模型**：tag 优先（多对多）+ folder **单层**特殊 tag，**不做嵌套树**（S2）。
> - **富文本 must 集**：H1–H3 / 加粗 / 斜体 / 三种清单（无序 / 有序 / 勾选框 taskList）/ 贴图（blob 引用，非 base64）。
> - **MVP 砍掉**：表格 / KaTeX / 便签颜色同步（颜色降 should）/ 嵌套 folder（§5、§7）。便签颜色本身在 should，本章给出视觉规格但默认不出现在 MVP 截图。
> - **同步即 E2EE**，relay 只见密文；本地优先，离线全功能可用（产品原则 3/5）。

---

## §12.1 对标 Apple Notes 的 UI 要点清单（逐条带来源 + 借鉴/不照搬裁决）

下表逐条列出从 Apple Notes 及主流便签 app 提炼的 UI/UX 要点，每条标注来源 URL，并明确本 app **借鉴 / 改造 / 不照搬**的裁决与理由。裁决依据是产品规格的五条产品原则与上游决策。

| # | 参照来源 | 具体 UI/UX 要点 | 本 app 裁决 | 理由（绑定上游） |
|---|---|---|---|---|
| A1 | Apple Notes（[appleinsider](https://appleinsider.com/inside/ios-18/tips/inside-apple-notes---everything-you-need-to-stay-focused-flexible)、[minorco](https://minorco.com/blog/how-to-organise-apple-notes-folders-tags/)） | **Pinned 区独立置顶**：pinned 便签固定在清单最上方一个独立 "Pinned" 分区，跨设备同步，不受"最近编辑"排序影响 | **借鉴** | 与 §4.5 `pinned` 标志 + 最近编辑排序（D2）完全一致；面板有独立 Pin 区 + 下方按 `updated_at` 倒序 |
| A2 | Apple Notes（[minorco](https://minorco.com/blog/how-to-organise-apple-notes-folders-tags/)、[apple discussions](https://discussions.apple.com/thread/255549891)） | **侧栏 = folders + Tags 浏览器**：folder 列表 + 底部 Tags 浏览器；点 tag 跨 folder 聚合显示 | **改造** | 借鉴"tag 跨容器聚合"，但**不照搬 folder 为主**——本 app tag 优先（S2），folder 只是单层特殊 tag。面板顶部用 tag 过滤条而非左侧 folder 树 |
| A3 | Apple Notes（[minorco](https://minorco.com/blog/how-to-organise-apple-notes-folders-tags/)） | **Smart Folders / 嵌套 subfolders**：拖 folder 进 folder 成子文件夹；Smart Folder 按 tag 自动聚合 | **不照搬** | 嵌套 folder = move-tree CRDT 噩梦（S2 明确排除）；Smart Folder 的"按 tag 聚合"用普通 tag 过滤即可替代 |
| A4 | Apple Notes（[appleinsider](https://appleinsider.com/inside/ios-18/tips/inside-apple-notes---everything-you-need-to-stay-focused-flexible)） | **格式工具栏在输入区上方**：标题/清单/表格/扫描内嵌在编辑上方工具条 | **改造** | 借鉴"工具栏贴近编辑区"；但便利贴 chrome 极简，工具栏默认隐藏、聚焦/选区时浮现（见 §12.2b/§12.5）。**砍表格**（§6） |
| A5 | Apple Notes（[minorco](https://minorco.com/blog/how-to-organise-apple-notes-folders-tags/)） | **# 内联打 tag**：正文里输入 `#work` 即成 tag，便签自动归入该 tag | **借鉴** | 与多对多 tag 模型契合；同时保留显式"加 tag"入口（便利贴底栏），双通道 |
| A6 | Apple Notes（[minorco](https://minorco.com/blog/how-to-organise-apple-notes-folders-tags/)、[appleinsider](https://appleinsider.com/inside/ios-18/tips/inside-apple-notes---everything-you-need-to-stay-focused-flexible)） | **per-folder 可选排序**：按创建/编辑日期或字母排序，逐容器配置 | **改造（简化）** | 默认全局"最近编辑倒序"+ Pin 区（D2/U5）；MVP 不做 per-tag 排序配置，降为 later |
| A7 | Apple Notes（[appleinsider](https://discussions.apple.com/thread/255549891)） | **侧栏可一键收起**（⌥⌘S / 标题栏方块按钮） | **借鉴** | 面板形态本就极简；提供 tag 过滤条折叠，键盘可达 |
| B1 | Bear（[bear.app/faq](https://bear.app/faq/)、[tapsmart](https://www.tapsmart.com/features/classics-bear/)） | **极致排版 + vertical rhythm**：自定义字体、标题/清单/正文的垂直间距精心调校，提升可扫读性 | **借鉴** | 富文本对标 Apple Notes 需要高质量排版；§12.3 token 体系定义字号阶 + 行高 + block 间距实现 vertical rhythm |
| B2 | Bear（[xda](https://www.xda-developers.com/bear-is-the-best-note-taking-app-and-its-not-even-close/)、[medium/gaborpinter](https://medium.com/@gaborpinter/bear-is-the-best-personal-note-taking-application-heres-why-ca542febcd60)） | **无干扰极简 chrome**：没有菜单栏/状态栏/巨大 CTA 按钮，图标克制 | **借鉴** | 完全契合产品原则 2"常驻而非占据"；便利贴只保留必要 chrome（§12.2c） |
| B3 | Bear（[xda](https://www.xda-developers.com/bear-is-the-best-note-taking-app-and-its-not-even-close/)） | **嵌套 tag + tag 自定义图标**（250+ icon，自动配图） | **不照搬** | 嵌套 tag 同样引入层级 CRDT 复杂度（与 S2 单层精神冲突）；tag 图标是 later 锦上添花，不进 MVP |
| C1 | Microsoft Sticky Notes（[learn.microsoft Q&A](https://learn.microsoft.com/en-us/answers/questions/5549158/how-to-pin-sticky-notes-on-top-of-other-applicatio)） | **便利贴 always-on-top + 标题栏 Pin 图标**（Win+Ctrl+T 切换置顶） | **借鉴** | 直接对应"钉到桌面"（§4.5、形态 B）；便利贴 chrome 含 Pin 图标 + 快捷键 |
| C2 | Microsoft Sticky Notes（[learn.microsoft Q&A](https://learn.microsoft.com/en-us/answers/questions/5854263/is-there-a-way-to-change-color-mode-in-sticky-note)） | **便签卡片配色 + 跟随系统 Light/Dark/Match Windows** | **改造** | 便签颜色降为 should（MVP 砍同步，§5）；但"主题跟随系统 light/dark/match"借鉴进 §12.6 |
| D1 | Google Keep（[support.google](https://support.google.com/keep/answer/6191044/label-color-or-pin-notes-android?hl=en)、[obsidian forum](https://forum.obsidian.md/t/plugin-keep-bases-view-google-keep-style-masonry-grid-layout-for-obsidian-bases/114852)） | **masonry 卡片网格**：便签以等距卡片网格瀑布流呈现 | **不照搬（主面板）** | 主面板是窄下拉面板（菜单栏形态），用**纵向列表**而非网格更合形态；网格留作 later 的"画廊视图"钩子 |
| D2 | Google Keep（[support.google](https://support.google.com/keep/answer/6191044?hl=en&co=GENIE.Platform%3DDesktop)） | **Pin / Color / Label 三件套**为核心组织 | **借鉴（部分）** | Pin（must）+ Label≈tag（must）借鉴；Color 降 should |
| D3 | Google Keep（[makeuseof](https://www.makeuseof.com/tag/google-keep-lists/)） | **勾选项交互**：勾选后划线 + **自动沉底**到已完成区，未完成留顶部；可缩进子项 | **改造** | 勾选划线借鉴；**自动沉底设为可选**（默认保持原位，避免便签里待办位置跳动惊扰用户）；缩进子项靠 taskList 嵌套 |
| E1 | Notion（[notion help](https://www.notion.com/help/writing-and-editing-basics)、[thomasjfrank](https://thomasjfrank.com/a-guide-to-editing-and-formatting-text-in-notion-notion-fundamentals/)） | **bubble menu（选区浮现工具栏）+ slash 命令 + markdown 输入法三通道** | **借鉴（精简）** | 借鉴选区 bubble menu + markdown 起始符（`#`、`-`、`[]`）；slash 菜单作 should（便签精简集块少，markdown + bubble 已够），不进 MVP |
| E2 | Notion（[notion help](https://www.notion.com/help/keyboard-shortcuts)、[vida.io](https://vida.io/blog/notion-shortcuts)） | **`[]`+空格 起头建勾选框；`#`/`##`/`###`+空格 建 H1–H3；`-`/`1.`+空格 建清单** | **借鉴** | 直接定义为 §12.5 的 Tiptap inputRules；与 must 富文本集一一对应 |
| E3 | Notion（[notion help](https://www.notion.com/help/guides/transforming-content-blocks-in-notion)） | **"Turn into" 块类型互转**（段落↔标题↔清单↔勾选框） | **借鉴（轻量）** | bubble menu 提供块类型切换；不做 Notion 那么全的 turn-into 菜单，限 must 集内互转 |
| F1 | Simplenote（[selecthub](https://www.selecthub.com/note-taking-software/simplenote-vs-bear-app/)） | **极简纯净、跨平台一致** | **借鉴（精神）** | 与产品原则"跨平台同一体验"一致；macOS/Windows 共用一套 token 与布局，仅系统字体栈与原生 chrome 差异 |

**总裁决**：本 app 的视觉与信息架构以 **Apple Notes 的轻富文本基线 + Bear 的排版/极简 chrome + Sticky Notes 的桌面便利贴形态**为三大锚点；**明确不照搬**嵌套 folder（A3）、嵌套 tag（B3）、masonry 网格作主视图（D1）、Notion 全量 slash/turn-into（E1/E3 取精简）。所有"不照搬"项都可溯源到上游约束（S2 单层、菜单栏窄面板形态、便签精简集）。

---

## §12.2 信息架构与三大界面 ASCII mockup

### 信息架构总览

```
菜单栏 / 托盘图标（常驻 · 无 Dock · 不抢 Alt-Tab · 图标反映全局同步态）
        │ 单击 / 全局热键
        ▼
┌─────────────────────────────────────────────┐
│  A. 主面板 Panel  ← 只读 index doc，零正文加载 │
│     搜索 · tag 过滤 · Pin 区 · 最近编辑列表     │
└───────┬─────────────────────────────────────┘
        │ 点列表项 / "钉到桌面"
        ▼
┌─────────────────────────────────────────────┐
│  B. 便利贴窗口 Sticky  ← note doc + Tiptap     │   多开 · always-on-top
│     标题 · 富文本正文 · 浮动工具栏 · 同步态      │
└─────────────────────────────────────────────┘

        ⚙ 设置/配对入口（面板底部齿轮）
        ▼
┌─────────────────────────────────────────────┐
│  C. 设置/配对窗口（普通窗口，按需开）           │
│     设备配对 SAS/QR · relay · 热键 · 主题 · 锁   │
└─────────────────────────────────────────────┘
```

### (a) 主面板 Panel（菜单栏/托盘下拉，宽 ~360px）

```
┌──────────────────────────────── 360 × 560 ─────────────────────┐
│  🔍 搜索便签…                                         ⌘F        │ ← 搜索框（标题搜索 must）
├────────────────────────────────────────────────────────────────┤
│  [全部]  [#work]  [#idea]  [#购物]  [📁 项目]   …  ⌄            │ ← tag 过滤条（横向滚动，含单层 folder）
├────────────────────────────────────────────────────────────────┤
│  📌 PINNED                                                      │ ← Pin 区（A1 借鉴，置顶独立分区）
│  ┌──────────────────────────────────────────────────────────┐ │
│  │ 周会待办                                    昨天  📌      │ │ ← 列表项：标题摘要
│  │ ☑ 发周报  ☐ 对账  ☐ 订会议室   #work               🟢 │ │   预览行 + tag chip + 同步点
│  └──────────────────────────────────────────────────────────┘ │
│  ┌──────────────────────────────────────────────────────────┐ │
│  │ 灵感速记                                    周一  📌      │ │
│  │ Tauri 便签的桌面常驻形态…           #idea            🟢 │ │
│  └──────────────────────────────────────────────────────────┘ │
│                                                                │
│  RECENT  （最近编辑倒序 · updated_at DESC）                     │ ← 最近编辑排序（A6 改造为默认）
│  ┌──────────────────────────────────────────────────────────┐ │
│  │ 购物清单                                    14:32         │ │
│  │ ☐ 牛奶  ☐ 鸡蛋  ☐ 咖啡豆            #购物          ⟳  │ │ ← ⟳ = 同步中
│  └──────────────────────────────────────────────────────────┘ │
│  ┌──────────────────────────────────────────────────────────┐ │
│  │ 读书笔记 · CRDT                            09:10          │ │
│  │ Yjs 的 XmlFragment 把 block 当一等公民…  #读书      ⚠  │ │ ← ⚠ = 离线/未上传 blob
│  └──────────────────────────────────────────────────────────┘ │
│                          ⋮（滚动加载更多）                      │
├────────────────────────────────────────────────────────────────┤
│  [＋ 新建]                    ⚡快速记 ⌃⌥N         ⚙ 设置      │ ← 底栏：新建 / 热键提示 / 设置入口
└────────────────────────────────────────────────────────────────┘
```

布局分区（自上而下）：① 搜索框（固定）→ ② tag 过滤条（横向滚动，"全部"为默认态）→ ③ 滚动区：Pin 区（有 pinned 才出现）+ RECENT 区 → ④ 底栏（新建 / 快速记热键提示 / 设置齿轮）。**面板不渲染任何便签正文字节**，列表项的"勾选框预览/正文摘要"全部来自 index doc 的标题摘要字段（D2 懒加载前提）。

### (b) 便利贴编辑视图 Sticky（无边框小窗，默认 ~300×360，可缩放）

```
┌──────────────────────────── 拖拽区(整条标题行可拖动窗口) ──────────┐
│ ●            周会待办                          📌  🎨  ⤢  ✕      │ ← 极简 chrome：标题(占位)/置顶/颜色/折叠/关闭
├──────────────────────────────────────────────────────────────────┤
│                                                                  │
│  本周必须完成的事                              ← H2 标题样式       │
│                                                                  │
│  ☑ 发周报                                      ← taskItem checked  │
│  ☐ 对账单核对                                  ← taskItem 未勾     │
│  ☐ 订会议室                                                       │
│                                                                  │
│  备注：**对账** 找财务要 Q2 数据                ← 加粗 mark        │
│                                                                  │
│  ┌────────────────────┐                                          │
│  │   [ 内嵌图片缩略 ]   │  ← stickynote-blob://… (D3 引用,非base64) │
│  └────────────────────┘                                          │
│                                                                  │
│         ┌───────────────────────────────────────┐               │
│         │ H1 H2 H3 │ B I S `<>` │ • 1. ☑ │ 🔗 🖼 │ ← 浮动工具栏    │ 选区/聚焦时浮现(§12.5)
│         └───────────────────────────────────────┘               │
├──────────────────────────────────────────────────────────────────┤
│  #work  ＋tag                                  🟢 已同步 · 14:32  │ ← 底栏：tag chips / 加 tag / 同步态 + 时间
└──────────────────────────────────────────────────────────────────┘
```

布局分区：① 顶部 chrome 行（=窗口拖拽区，含占位标题 + Pin/Color/折叠/关闭，hover 才高亮，平时半透明）→ ② 正文区（Tiptap，标题用 heading 样式、勾选框、加粗、内嵌图片）→ ③ 浮动富文本工具栏（默认隐藏，选区或聚焦时浮现在选区附近，详见 §12.5）→ ④ 底栏（tag chips + "＋tag" + 同步状态指示 + 最后编辑时间）。**无显式保存按钮**，关窗即存（S5）。

### (c) 桌面便利贴"极简态"（无操作时的常驻形态）

```
┌─────────────────────────┐  ← 无边框 / always-on-top / chrome 几乎全隐
│ 购物清单                 │     hover 才浮出 chrome；平时只有内容
│ ☐ 牛奶                   │
│ ☐ 鸡蛋                   │
│ ☐ 咖啡豆                 │     右下角细微 resize 把手
│                       ⌟ │
└─────────────────────────┘
```

桌面常驻态遵循 Bear "无干扰 chrome"（B2）+ Sticky Notes "桌面卡片"（C1）：默认不显示工具栏/底栏/按钮，只呈现内容；指针 hover 进入窗口时顶部 chrome 与底栏淡入。always-on-top、记住位置/尺寸（位置存 index doc，should 同步）。

---

## §12.3 设计 token 体系（`--sn-*` CSS 自定义属性）

借鉴 erp-v2 的 `data-theme` 切换范式但**完全独立**（前缀 `--sn-`，避免与任何既有项目 token 冲突）。token 挂在 `:root`，深色主题由 `[data-theme="dark"]` 覆盖；`[data-theme="auto"]` 走 `prefers-color-scheme` 媒体查询（§12.6）。便利贴颜色（should）通过 per-window 的 `data-sn-color` 局部覆盖一组卡片 token，不污染全局。

### 配色 token（浅色 / 深色双主题）

| token | 浅色 (`:root`) | 深色 (`[data-theme="dark"]`) | 用途 |
|---|---|---|---|
| `--sn-bg-app` | `#f5f5f7` | `#1c1c1e` | 面板/窗口底色 |
| `--sn-bg-surface` | `#ffffff` | `#2c2c2e` | 卡片/列表项/编辑区表面 |
| `--sn-bg-surface-hover` | `#f0f0f3` | `#3a3a3c` | 列表项 hover |
| `--sn-bg-elevated` | `#ffffff` | `#3a3a3c` | 浮动工具栏/弹层 |
| `--sn-text-primary` | `#1d1d1f` | `#f5f5f7` | 正文/标题 |
| `--sn-text-secondary` | `#6e6e73` | `#a1a1a6` | 预览摘要/时间戳 |
| `--sn-text-tertiary` | `#a1a1a6` | `#6e6e73` | 占位符/禁用 |
| `--sn-accent` | `#0a84ff` | `#0a84ff` | 主强调（链接/聚焦环/选区） |
| `--sn-accent-weak` | `#d6ebff` | `#0a3a66` | 选区背景/tag chip 底 |
| `--sn-border` | `#e3e3e6` | `#3a3a3c` | 分隔线/输入框边 |
| `--sn-checkbox-done` | `#34c759` | `#30d158` | 勾选完成态 |
| `--sn-warn` | `#ff9f0a` | `#ff9f0a` | 离线/未上传告警 |
| `--sn-danger` | `#ff3b30` | `#ff453a` | 删除/冲突 |
| `--sn-sync-online` | `#34c759` | `#30d158` | 同步态：已同步 |
| `--sn-sync-syncing` | `#0a84ff` | `#0a84ff` | 同步态：同步中 |
| `--sn-sync-offline` | `#8e8e93` | `#8e8e93` | 同步态：离线 |
| `--sn-pin` | `#ff9500` | `#ff9f0a` | Pin 图标/旗标 |

便签颜色（should，per-window 覆盖 `--sn-bg-surface` + 配套 `--sn-text-primary`）：黄 `#fff8c5` / 粉 `#ffd9e0` / 蓝 `#cfe8ff` / 绿 `#d4f4dd` / 紫 `#e9ddff` / 灰 `#ececef`（深色下取各色低饱和暗化变体）。

### 字体 token（系统字体栈，不内嵌字体）

```css
--sn-font-ui:   -apple-system, BlinkMacSystemFont, "SF Pro Text",
                "Segoe UI Variable", "Segoe UI", system-ui, sans-serif;   /* 界面 chrome */
--sn-font-body: -apple-system, BlinkMacSystemFont, "SF Pro Text",
                "Segoe UI Variable", "Segoe UI", system-ui, sans-serif;   /* 便签正文 */
--sn-font-mono: ui-monospace, "SF Mono", "Cascadia Code",
                "Consolas", "Menlo", monospace;                          /* 行内代码/代码块 */
```

> macOS 落到 SF Pro，Windows 落到 Segoe UI Variable / Segoe UI，无网络依赖、无版权问题，符合"跨平台一致但尊重原生"（F1）。

### 字号阶 / 行高（实现 Bear 式 vertical rhythm，B1）

| token | 字号 | 行高 | 字重 | 用途 |
|---|---|---|---|---|
| `--sn-fs-h1` | 22px | 1.3 | 700 | heading level 1 |
| `--sn-fs-h2` | 18px | 1.35 | 600 | heading level 2 |
| `--sn-fs-h3` | 16px | 1.4 | 600 | heading level 3 |
| `--sn-fs-body` | 15px | 1.55 | 400 | 正文段落 |
| `--sn-fs-list` | 15px | 1.5 | 400 | 清单项 |
| `--sn-fs-meta` | 13px | 1.4 | 400 | 列表预览/时间戳 |
| `--sn-fs-chip` | 12px | 1.2 | 500 | tag chip |
| `--sn-fs-code` | 13.5px | 1.5 | 400 | mono 代码 |

### 圆角 / 间距 / 阴影

```css
/* 圆角 */
--sn-radius-sm: 6px;    /* chip / 输入框 / 勾选框 */
--sn-radius-md: 10px;   /* 列表项卡片 / 工具栏 */
--sn-radius-lg: 14px;   /* 便利贴窗口圆角 */

/* 间距阶（4px 基准） */
--sn-space-1: 4px;   --sn-space-2: 8px;   --sn-space-3: 12px;
--sn-space-4: 16px;  --sn-space-5: 24px;  --sn-space-6: 32px;
--sn-block-gap: 10px;   /* 正文 block 之间垂直节奏 */

/* 阴影 */
--sn-shadow-panel:   0 8px 28px rgba(0,0,0,.18);   /* 主面板下拉 */
--sn-shadow-sticky:  0 4px 16px rgba(0,0,0,.16);   /* 便利贴窗口 */
--sn-shadow-toolbar: 0 2px 10px rgba(0,0,0,.20);   /* 浮动工具栏 */
/* 深色下阴影更弱 + 加 1px 边框补层次 */
```

### 主题切换范式（独立于 erp，仅借鉴模式）

```html
<html data-theme="auto">   <!-- auto | light | dark，存设置，默认 auto 跟随系统 -->
```
```css
:root { /* 浅色 token */ }
[data-theme="dark"] { /* 深色覆盖 */ }
@media (prefers-color-scheme: dark) {
  [data-theme="auto"] { /* = 深色 token，跟随系统 */ }
}
/* 便签颜色：窗口级局部覆盖，不动全局主题 */
[data-sn-color="yellow"] { --sn-bg-surface: #fff8c5; --sn-text-primary:#3a3300; }
```

---

## §12.4 关键交互流（含视觉反馈）

### 新建便签

1. 面板底栏 `＋新建` 或 `⌘N`（面板聚焦时）→ 客户端离线生成 UUIDv7（S1），在 index doc 登记空条目（CRDT），立即打开一个便利贴窗 B 并聚焦正文。
2. 视觉：新条目以 120ms 淡入滑入 RECENT 区顶部；便利贴窗以 `--sn-shadow-sticky` 从点击点轻微缩放弹出。
3. 无"选笔记本/模板"中间步骤（产品原则 1，记录摩擦最小）。

### 全局热键快速记（⌃⌥N，跳过面板）

1. 任意 app 中按全局热键 → **不展开面板**，直接新建空便签 + 弹出便利贴窗 + 光标已就绪（目标 <300ms，U1）。
2. 视觉：便利贴直接出现在屏幕中央偏上，已聚焦；输入即记，关窗（`Esc` 或 ✕）即存。
3. 热键提示常驻面板底栏（`⚡快速记 ⌃⌥N`），可在设置窗 C 改键（should）。

### 勾选框点击

1. 点击 taskItem 前的方框 → `checked` 属性翻转，写入 note doc（Yjs update → Rust at-rest 持久化 → secsync 同步）。
2. 视觉：方框 200ms 内填充 `--sn-checkbox-done` 绿 + 显勾，文字渐变为 `--sn-text-secondary` 并加删除线（D3 借鉴的"划线"）。
3. **自动沉底为可选**（D3 改造）：默认勾选项**留在原位**（避免桌面便利贴上待办位置跳动惊扰）；设置里可开"已完成沉底"。
4. 跨设备：另一台设备同开该便签时，勾选状态由 CRDT 收敛一致（U3，无 LWW 丢失）。

### Pin / 取消 Pin（置顶清单，区别于"钉到桌面"）

1. 列表项 hover → 右侧出 📌 图标；或便利贴 chrome 的 📌；点击切换 index doc `pinned`。
2. 视觉：被 Pin 的条目以 150ms 移动动画上浮进 `📌 PINNED` 分区，图标染 `--sn-pin` 橙；取消则滑回 RECENT 按 `updated_at` 归位。
3. "钉到桌面"（always-on-top）是另一动作：便利贴 chrome 的 📌 切换窗口 always-on-top（C1，对应 Win+Ctrl+T 心智），图标点亮表示置顶；二者术语在 UI 文案上区分为"置顶列表"vs"钉在桌面"。

### 搜索

1. 面板 `🔍 搜索框` 或 `⌘F` → 实时过滤 index doc 标题摘要（标题搜索 must；正文全文搜索 should，仅本地解密索引、绝不上传）。
2. 视觉：输入即过滤，命中词高亮 `--sn-accent-weak` 底；与 tag 过滤条联用（tag + 搜索组合 should）。无结果显示空态插画 + "没有匹配的便签"。

### 撕下便利贴（从面板钉到桌面）

1. 面板列表项右键菜单 / hover 操作"钉到桌面"，或直接点列表项打开便利贴窗。
2. 视觉：便利贴从面板列表项位置"撕下"——一个轻微的卡片放大 + 阴影加深动画，落到上次记忆的桌面位置（位置/尺寸存 index doc，should 跨设备）。窗口即 always-on-top（可在 chrome 取消置顶）。
3. 多张可同时常驻（每张独立窗口 + 独立 note doc 会话，S4 `openDoc` 多路）。

### 同步状态视觉反馈（offline / syncing / synced / 冲突已合并）

| 状态 | 托盘图标 | 便利贴底栏指示 | 颜色 token |
|---|---|---|---|
| 离线 offline | 图标加灰色斜杠 | `⚠ 离线 · 本地已存` | `--sn-sync-offline` / `--sn-warn` |
| 连接中 connecting | 图标缓慢脉冲 | `⟳ 连接中…` | `--sn-sync-syncing` |
| 同步中 syncing | 图标旋转点 | `⟳ 同步中…` | `--sn-sync-syncing` |
| 已同步 synced | 图标实心常亮 | `🟢 已同步 · {time}` | `--sn-sync-online` |
| 冲突已合并 merged | 图标短暂闪一次绿 | `✓ 已自动合并`（3s 后淡出回"已同步"） | `--sn-sync-online` |
| 未上传 blob | 图标橙点 | `⚠ 图片待上传` + 图片处占位 | `--sn-warn` |

> CRDT 保证无"冲突需用户解决"（产品宪法第 8 条，无 LWW 丢数据），因此**不存在冲突解决弹窗**；"冲突已合并"只是一个非阻塞的正向反馈，告诉用户离线各改的两端已被 Yjs 自动收敛。这是与 LWW 系统在 UX 上的关键区别——本 app 永不向用户抛"保留哪个版本"。

---

## §12.5 富文本工具栏 ↔ Tiptap 扩展能力映射表

浮动工具栏（bubble menu，借鉴 Notion E1，选区/聚焦时浮现）按钮、对应 Tiptap extension/command、markdown inputRule、快捷键一一映射。**仅覆盖 must 集 + should**；表格/KaTeX 不在表内（§6 排除）。

| 工具栏按钮 | Tiptap extension | 触发 command | markdown inputRule（行首） | 快捷键 | 阶段 |
|---|---|---|---|---|---|
| H1 | `Heading` (`level:1`) | `toggleHeading({level:1})` | `# ` | `⌘⌥1` | must |
| H2 | `Heading` (`level:2`) | `toggleHeading({level:2})` | `## ` | `⌘⌥2` | must |
| H3 | `Heading` (`level:3`) | `toggleHeading({level:3})` | `### ` | `⌘⌥3` | must |
| 加粗 B | `Bold` | `toggleBold()` | `**text**` | `⌘B` | must |
| 斜体 I | `Italic` | `toggleItalic()` | `*text*` | `⌘I` | must |
| 删除线 S | `Strike` | `toggleStrike()` | `~~text~~` | `⌘⇧X` | should |
| 行内代码 `<>` | `Code` | `toggleCode()` | `` `text` `` | `⌘E` | should |
| 无序清单 • | `BulletList` + `ListItem` | `toggleBulletList()` | `- ` / `* ` | `⌘⇧8` | must |
| 有序清单 1. | `OrderedList` + `ListItem` | `toggleOrderedList()` | `1. ` | `⌘⇧7` | must |
| 勾选清单 ☑ | `TaskList` + `TaskItem` (`{nested:true}`) | `toggleTaskList()` | `[] ` / `[ ] ` | `⌘⇧9` | must |
| 链接 🔗 | `Link` (`openOnClick`) | `setLink({href})` | 粘贴 URL 到选区自动成链 | `⌘K` | should |
| 代码块 | `CodeBlock`（或 lowlight 高亮） | `toggleCodeBlock()` | ` ``` ` | `⌘⌥C` | should |
| 贴图 🖼 | `Image`（`src=stickynote-blob://…`，D3） | `setImage({src})` 经 blob 上传管线 | 粘贴/拖入图片触发 paste/drop handler | — | must |
| 块类型互转 | 上述节点 | `setParagraph()` / `toggle*`（E3 轻量 turn-into） | — | — | should |

工具栏交互：选区非空时 bubble menu 在选区上方浮现（`--sn-bg-elevated` + `--sn-shadow-toolbar`）；当前激活的 mark/node 按钮高亮 `--sn-accent`。底层依赖 D1 锁定的 `y-prosemirror`：所有上述节点/mark 落在 ProseMirror schema，由 `y-prosemirror` 映射进 `Y.XmlFragment`，block 并发正确性由 Yjs XML 树原生覆盖（编辑器章承接实现）。贴图按钮不直接塞 base64——走 D3 blob 管线：图片 → 加密 blob → `stickynote-blob://<blobId>` 引用进 doc，自定义协议 handler 解密喂 `<img>`。

---

## §12.6 可访问性与响应式

### 窗口缩放 / 响应式

- **主面板**：固定窄宽（~360px），纵向滚动；不做多列网格（菜单栏形态约束，D1 借鉴否决项）。最小高度 320px，超出滚动。
- **便利贴窗口**：自由缩放，最小 200×160；正文区用 `--sn-fs-body` 固定字号 + 容器自适应换行；窄到极限时浮动工具栏改为底部停靠条而非选区上方浮现。
- **设置窗**：标准响应式表单，单列，最大内容宽 640px 居中。
- 所有尺寸用相对单位 + token，DPI 缩放（Retina / Windows 125–200%）由 webview 原生处理；图片缩略按容器宽约束、不撑破便利贴。

### 键盘导航

- **面板**：`⌘F` 聚焦搜索；`↑/↓` 在列表项移动，`Enter` 打开，`Space` 预览（later）；`⌘N` 新建；`Tab` 在搜索→tag 条→列表→底栏间循环，焦点环用 `--sn-accent` 2px outline。
- **便利贴正文**：标准 ProseMirror 键盘行为；勾选框 `Space`/`Enter` 切换 checked（焦点在 taskItem 时）；`Tab`/`⇧Tab` 在清单内缩进/反缩进（taskList nested）。
- **全局热键**：唤起面板 + 快速记两个系统级热键（must），可在设置改键（should）。
- 所有交互元素可 focus、有可见焦点环；工具栏按钮带 `aria-label` 与 `aria-pressed`。

### 深浅色跟随系统 + 对比度

- `data-theme="auto"`（默认）经 `prefers-color-scheme` 跟随系统切换（C2 借鉴 "Match Windows"），也可在设置强制 light/dark。
- 文本对比度满足 WCAG AA：`--sn-text-primary` on `--sn-bg-surface` ≥ 4.5:1（浅/深双向已按 token 取值校准）；`--sn-text-secondary` 用于非关键信息 ≥ 3:1。
- 同步状态**不只靠颜色区分**：每个状态同时带图标/文案（`⚠`/`⟳`/`🟢`/`✓`），色盲可达。
- 勾选完成态除颜色外加删除线 + 勾形，不依赖单一绿色判别。
- 尊重 `prefers-reduced-motion`：开启时所有滑入/沉底/弹出动画退化为即时切换。

---

## crossRefs（本章与其它章的接口）

| 指向 | 关系 |
|---|---|
| **第 1 章 产品定义/规格**（`sections/01-product-spec.md`） | 本章是 §3 三类窗口、§4 功能清单、§7 MVP/should/later 切分的 UI 落地；列表项预览/Pin/排序/搜索/同步态全部映射 §4.1–4.9；不引入 §5 Non-goals 的任何 UI（无嵌套 folder/表格/KaTeX/Web 视图） |
| **第 3 章 外壳章**（待写） | nspanel/tray 形态、窗口生命周期、always-on-top 跨平台差异、失焦收起、桌面位置持久化的**实现**在外壳章；本章只定义这些行为的**视觉与交互表现** |
| **第 5 章 编辑器章**（待写） | §12.5 工具栏映射的 Tiptap schema、`y-prosemirror` 绑定、taskItem `checked` 落地、`stickynote-blob://` 协议 handler 的**实现**在编辑器章；本章定义按钮/快捷键/inputRule 的**契约** |
| **第 7/同步章**（待写） | §12.4 同步状态指示对应的 `SyncProvider`（S4）`status()`/`events` 事件流；本章定义状态→视觉的映射，事件来源在同步章 |
| **`00-decisions.md` 架构宪法** | 全章服从：D1（Yjs+Tiptap）、D2（index/note 懒加载 → 面板零正文）、D3（blob 引用非 base64）、S1（UUIDv7）、S2（tag 优先单层 folder）、S5（关窗即存）、第 8 条（无 LWW → 无冲突弹窗） |

## openIssues

1. **便签颜色与 MVP 的张力**：颜色降为 should（§5 砍同步），但 token 已备好（§12.3）。待定：MVP 是否允许**本地**改色（不同步）作为过渡，还是颜色整体 v1 再上？倾向后者以免 index doc schema 反复。
2. **勾选项"自动沉底"默认值**：§12.4 定为"默认留原位 + 设置可开沉底"（与 Keep D3 相反）。需小样本可用性验证桌面便利贴场景下哪个更不惊扰，再锁默认。
3. **主面板失焦自动收起**：产品规格 §3.2 标"可选"。若默认收起，需解决"点 tag 过滤/右键菜单导致短暂失焦误收"——待外壳章给出 nspanel 焦点事件粒度后定交互细则。
4. **浮动 bubble menu vs 固定工具栏**：§12.5 默认 bubble menu（Notion 式）；窄便利贴退化为底部停靠条。极窄窗（<220px）下两者都挤，是否改为"⌘/ 唤起命令面板"作兜底，留作编辑器章联调时定。
5. **正文全文搜索的 UI 边界**（should）：标题搜索 must 已定；全文搜索命中需在列表项展示正文片段高亮，但面板原则上"不加载正文"——需定一个"仅搜索期临时从本地明文索引取片段、不进 index doc"的折中，避免破坏 D2 懒加载不变量。
6. **同步态指示的节流**：频繁 update 时 `⟳ 同步中` 可能高频闪烁，需定 debounce（如 ≥300ms 才显示 syncing），避免视觉噪声——属同步章事件节流与本章共同约定。

---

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

---

# 附录：评审采纳记录

> 评审有两位 lens：(A) 架构精简性/YAGNI/单人可落地；(B) 安全与威胁模型完整性/E2EE 正确性/密钥管理。下表逐条列采纳/驳回及理由。

## 采纳（已应用到本文档）

| 评审条目 | 严重度 | 采纳处理 |
|---|---|---|
| blobId 哈希三处不一致（BLAKE3/BLAKE2b/未指定） | Blocker | **采纳**：第 0 章 S6 钉死 BLAKE2b-256(ciphertext)，第 8 章 §8.2 常量表统一，03 章 BLAKE3 全改。少引一个哈希依赖。 |
| `per_doc_key`/`perDocKey` 同名两义（传输 vs at-rest） | Blocker | **采纳**：D4 修订删 at-rest per-doc 层；传输叫 `Kdoc`（`t:` 前缀），at-rest 只到 `db_key`/`blob_cache`（`a:` 前缀）；第 8 章 §8.3/§8.5 收口。`KeyHierarchy` 删 `per_doc_key`。 |
| recovery key 强制流程缺失于产品与排期 | Blocker | **采纳（走评审建议 b）**：MVP 砍 recovery key 助记词，唯一恢复路径=`.snbk` 导出 + 多设备冗余；第 1 章 §1.4.9 / 第 7 章 §7.5。若 later 做须补排期 + 不绕过名册签名。 |
| 确定性 nonce vs nonce 唯一自相矛盾 | High | **采纳**：第 8 章 §8.6 nonce 策略表 + 不变量——确定性 (key,nonce) 仅限 blob 单次加密路径，其它一律随机 nonce；第 3 章 §3.4 / 第 7 章 §7.7 标注。 |
| index doc ID = HKDF(Gk,"index") 与 Gk 轮换连锁断房 | High | **采纳**：S1 修订，index doc ID = 建组随机 UUIDv7 存 meta，与 Gk 解耦；轮换只换密钥不换 ID（第 8 章 §8.7 收益）。 |
| relay 既是 Go 又是 Node，语言未拍板却画进架构 | High | **采纳**：D7 升为硬决策——MVP 用官方 Node secsync-server + 独立 blob 服务，Go 复刻明确否决；02 章「复用 clipsync Go hub」标注为仅 fallback 成立的伪复用。 |
| 单便签锁标 later 但无密钥支撑（D4 假承诺） | High | **采纳**：第 1 章 §1.4.9 诚实定义为「纯 UI 隐藏，不提供密码学保证」；若要真锁需 per-note passphrase 独立密钥层（超出当前 D4，标 later）。 |
| at-rest 是否复用 secsync 密文给了相反两默认 | Medium | **采纳**：收口为「本地段=webview 交来的 Yjs update 明文字节，仅 SQLCipher 整库加密，不引入 at-rest per-doc AEAD、不耦合 secsync 密文格式」（第 6 章 §6.2 删字段级 enc_）。SyncProvider 可换。 |
| P0「固定 documentKey」与目标态 per-doc Kdoc 不兼容且无迁移 | Medium | **采纳**：第 4 章 §4.10 / M6 验收——固定 documentKey 仅存在于 S-2 抛弃式 spike，M6 第一行用 per-doc Kdoc，spike 数据不保留不迁移。 |
| 章节编号 08/10 缺失 + crossRef 指向不存在的加密章/编辑器章 | Medium | **采纳**：合并文档补真实第 8 章（加密规约，单一真值源），编辑器细节并入第 5 章，所有 crossRef 就地解析，编号冲突消除。 |
| 跨窗口同 doc 双开「单活动编辑实例」绕过与便利贴常驻打架 | Medium | **采纳**：第 5 章 §5.6 / 第 1 章 §1.3——升为 M5/M6 must，用 `sticky://doc-updated` emit + applyUpdate（同进程字节级 CRDT 幂等），不再绕过。 |
| 自建签名名册 vs secsync 原生信任模型未核实 | Medium | **采纳**：加进 S-2 spike 必答清单（第 11 章 S-2 第 e 项 + openQuestion 1）；若不支持，工作量 +1~2 周显式计入 M6。 |
| 无 OS 登录密码时 at-rest 退化，缓解只是「建议」 | Nit | **采纳**：第 7 章 §7.10——检测到「无 OS 登录密码 且 未设应用口令」时把设应用口令从建议升级为首次同步/配对前强提示（可跳过但需显式确认），成为明确产品决策。 |
| SNAPSHOT_THRESHOLD 300/150 论据弱（secsync beta 文档示例） | Nit | **采纳（措辞）**：第 4 章 §4.1 注明是未经 profiling 的占位值，M6 后用 S-1 spike 回灌耗时数据回填校准；值不变，改论证。 |
| awareness 在单人多设备被保留，理由「零成本」不成立 | Overengineering | **采纳**：第 1 章 §1.4.8 / 第 4 章 §4.6——MVP 默认关闭 awareness 列 later；E2EE 与否作 S-2 硬验收。 |
| at-rest per-doc/per-blob 密钥层冗余 | Overengineering | **采纳**：D4 修订删 at-rest per-doc/per-blob AEAD，只保留 SQLCipher 整库 db_key + blob 缓存 key。 |
| Go 逆向复刻 secsync wire format 是 resume-driven | Overengineering | **采纳**：D7 明确否决（除非 fallback）。 |
| 字段级 enc_ 前缀冗余防御层（库已整库加密） | Overengineering | **采纳**：第 6 章 §6.2 砍掉字段级 enc_，`doc_updates.payload` 存明文字节靠整库加密。 |

## 部分采纳 / 标注为 later 或未决

| 评审条目 | 处理 |
|---|---|
| 跨设备 blob GC 安全删除判定缺失（活性问题） | **部分采纳**：列 R-13 + openQuestion 5，M8 实现 GC 时定保守阈值（TTL 远超所有设备最大离线窗口）。MVP 纯本地 blob 不涉及，不阻塞。 |
| Gk 轮换连串迁移的原子性/失败恢复缺失 | **部分采纳**：第 8 章 §8.7 给提交点（meta.group_key_wrapped 原子替换）+ 崩溃重试思路；完整失败矩阵列 openQuestion 4，因轮换是 P2/M8、MVP 不实现，不阻塞 MVP。 |

## 驳回（含理由）

| 评审建议 | 驳回理由 |
|---|---|
| 评审 B 建议「放弃确定性加密换去重，改为每次随机 nonce + 随机 data key，牺牲跨设备去重」 | **驳回（保留确定性 blob 加密，但加严约束）**。跨设备去重对「同一张图贴多条便签/多设备」是真实价值，且 content-addressed 不可变 blob 是 D3 的地基。评审 A 与评审 B 对此结论相反：评审 B 担心 Poly1305 nonce-misuse 灾难。本方案采纳评审 B 的**安全前提论证**（第 8 章 §8.6 不变量：每个确定性 key 只加密唯一固定明文、永不复用），在保留去重的同时数学上避免 nonce-misuse（不同明文→不同 key，同 key 永不复用 nonce）。即「采纳其安全分析、驳回其牺牲去重的方案」。这是 convergent encryption 的安全用法，已在 §8.6 显式论证。 |
| 引入 mixnet / cover traffic / padding 抗元数据流量分析 | 驳回：过度设计。现实威胁是「VPS 被入侵/relay 提供方好奇」而非国家级流量分析，单人养不起且用户群不需要（第 7 章 §7.9）。 |
| 加密倒排索引 / searchable encryption（隐藏搜索 token） | 驳回：搜索纯本地、无不可信搜索方，明文 FTS5 在 SQLCipher 整库加密下暴露面与正文相同，B 方案是过度设计（第 6 章 §6.5）。 |
