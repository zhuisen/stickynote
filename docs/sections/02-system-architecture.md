## 系统架构与组件拓扑

> 本章是 stickynote 的整体架构与组件拓扑说明，约束下游的外壳/编辑器/CRDT/同步/存储/加密/打包各章。
> 全程遵守 `docs/00-decisions.md` 的宪法条款（D1–D4 / S1–S5）。凡与本章 ASCII 图、分层职责、接口签名冲突的实现，视为 bug。
>
> 一句话定位：**真值源活在 webview 的 Yjs doc（每条便签一个 doc + 一个 index doc）；Rust 外壳只做不透明字节的 at-rest 持久化、密钥托管、blob 协议与系统集成；自托管 VPS relay 只见密文，按 Document ID 路由 + 暂存加密 blob。**

---

### 1. 总体架构（设备 ↔ relay ↔ 设备）

下图是三方拓扑：N 台桌面 client（每台 = Tauri Rust 核心 + webview 前端）、一台自托管 VPS relay、它们之间的端到端密文链路。**relay 永不持有任何密钥、永不解密**。

```
┌──────────────────────────── Device A (macOS, Tauri 2) ────────────────────────────┐
│                                                                                    │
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
│   │          keychain/blob   │                │                                     │
│   │          缓存            │                │                                     │
│   └──────────────────────────┘                │                                     │
└───────────────────────────────────────────────┼────────────────────────────────────┘
                                                 │  ws(s)://relay  (只有密文 + 路由元数据)
                                                 ▼
                         ┌───────────────────────────────────────────────┐
                         │         VPS relay  (Go, stateless)            │
                         │  • 按 Document ID 分房广播 (含发送者回执)      │
                         │  • secsync snapshot/update 帧中转 (不解密)     │
                         │  • blob 暂存: PUT/GET by blobId + 分块续传     │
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

**信任边界**：虚线左侧（webview + Rust 核心，同一进程内的同一台设备）是可信明文域；跨过 WebSocket 进入 relay 即进入零信任域，relay 之后看到的一切都是密文 + 不可避免的路由元数据。配对信任锚走带外 SAS（S3），**不经过 relay**。

---

### 2. 数据流：本地编辑 → 加密 → relay → 应用到对端

下面是「打一个字」到「对端屏幕更新」的完整单向链路。注意 CRDT 真值与加密切分都在 webview，Rust 只是不透明字节的搬运工 + at-rest 落盘点。

```
[本地编辑] 用户在便利贴里打字 / 勾选 / 贴图
   │
   ▼ (webview, 同步)
[编辑器层] Tiptap 产生 ProseMirror transaction
   │  y-prosemirror 把 tr 映射成 Y.XmlFragment 变更
   ▼
[CRDT 层] Y.Doc(noteId) 触发 'update' 事件 → 增量 Uint8Array (小 op)
   │
   ├──────────────────────────────────────────────► [存储层/at-rest]  (并行旁路)
   │   invoke('persist_update', {docId, update})         Rust: per-doc 不解析,
   │                                                      KeyHierarchy 加密后 append
   │                                                      进 SQLCipher 库
   ▼ (同步层)
[secsync] 把 Yjs update 累积 → 切成 Update(增量) 或周期 Snapshot(全量压缩)
   │  每帧: XChaCha20-Poly1305-IETF AEAD 加密 (per-doc key, HKDF(Gk,docId))
   │         + ED25519 签名 (本设备身份, S3)
   ▼
[传输] WebSocket 发送密文帧 {type, docId, seq, ct, sig, pubkey}
   │
   ▼  ════════════ 信任边界 ════════════
[relay] peek 路由字段 (docId/seq/ct_len) → 分配房间游标 → 广播到 docId 房间
   │      ★ 永不解密 ct，永不读签名内容，只 atomic 递增 cursor + fan-out
   ▼  广播密文帧 (含发送者回执 ack)
   │  ════════════ 信任边界 ════════════
[对端 secsync] 收密文帧 → ED25519 验签 (确认来自授权设备) → AEAD 解密
   │  → 得到 Yjs update 字节
   ▼
[对端 CRDT 层] Y.applyUpdate(ydoc, update)  ★ CRDT 自动合并, 无 LWW 丢数据
   │  (并发编辑由 Y.XmlFragment 树收敛; index doc 并发新建/打标取并集)
   ├──────────────────────────────────────────────► [对端存储层] 同样 persist_update 落盘
   ▼ (y-prosemirror)
[对端编辑器层] Y.XmlFragment 变更 → ProseMirror transaction → 重渲染
   ▼
[对端 UI] 便利贴/清单实时更新 (+ tiptap-extension-y-awareness 显示对端光标)
```

**图片走旁路（D3）**：贴图时正文 doc 里只写入一个 ProseMirror image node，其 `src = stickynote-blob://<blobId>`；二进制本体不进 CRDT，而是：本地 per-blob key 加密 → `blobId = hash(ciphertext)` → 经 `SyncProvider.putBlob` 分块上传到 relay blob 暂存（复用 clipsync `stash_chunk` 范式）。对端拿到引用后按需 `getBlob` 拉密文、本地解密、经自定义 scheme handler 喂给 `<img>`。**正文 op 流始终保持「小」**，懒加载/快速同步不被大二进制破坏。

**离线编辑（D4 约束）**：断网时上述链路在 `[secsync]` 处中断，但 `[CRDT 层] → [存储层]` 旁路照常工作——所有 update 字节本地加密落盘。复网后 secsync 拉取缺失的 snapshot/update，Yjs CRDT 自动合并，**不照搬 clipsync 的 HLC last-writer-wins**（宪法条款 8）。

---

### 3. client 内部分层（职责 + 接口）

client 是一个进程，但逻辑上分七层。**webview 域**（JS/TS）持有 CRDT 真值与编辑器；**Rust 域**持有密钥、at-rest 存储、系统集成。两域只通过 Tauri IPC（`invoke` / `event` / 自定义 URI scheme）通信，**Rust 永不解析 CRDT 结构**（D1）。

| 层 | 域 | 职责 | 关键依赖 | 不做什么 |
|---|---|---|---|---|
| UI 层 | webview | 便签清单、桌面便利贴小窗、配对 SAS 流、设置、tag 过滤视图 | React/Svelte（外壳章定）+ Tauri JS API | 不直接碰密钥、不直接连 relay |
| 编辑器层 | webview | 富文本编辑（标题/加粗/勾选框/清单/图片）；ProseMirror schema 定义 block 节点 | Tiptap、`y-prosemirror` | 不自己做并发合并（交给 CRDT 层） |
| CRDT 层 | webview | 每条便签一个 `Y.Doc`（id=UUIDv7）+ 一个 index `Y.Doc`；产出/应用 update 字节 | Yjs、`Y.XmlFragment`、`Y.Map`/`Y.Array`（index） | 不做加密、不连网、不落盘 |
| 同步层 | webview | 打开/关闭 per-doc 同步会话；awareness；blob put/get；**唯一接触 secsync 的层** | `SyncProvider`（secsync 实现）、`tiptap-extension-y-awareness` | 不暴露 secsync 类型给上层（S4） |
| 加密胶水 | webview（secsync 内） | Snapshot/Update 切分、XChaCha20-Poly1305 AEAD、ED25519 签名 | secsync v0.5.0 | 不管 at-rest（那是 Rust 加密层） |
| 存储层 | Rust | 把 webview 发来的 update 字节加密后持久化进 SQLite；启动时解密回灌；compaction | rusqlite + SQLCipher | 不解析 CRDT、不做网络 |
| 加密层（at-rest） | Rust | `KeyHierarchy`：keychain 取 DEK → 解 KEK → 派生 DB key / blob 缓存 key | macOS Keychain / Windows DPAPI、HKDF、XChaCha20 | 不碰传输 group key 的生命周期细节（同步层管） |
| 系统集成层 | Rust | nspanel/Accessory（macOS）、tray + 无边框窗口（Windows）、`stickynote-blob://` scheme handler、blob 明文缓存、单实例/自启 | tauri-nspanel、tauri tray API、`register_uri_scheme_protocol` | 不渲染、不编辑 |

#### 3.1 关键 IPC 接口（Rust ↔ webview 契约）

存储与密钥能力以 Tauri command 暴露给 webview。Rust 端签名（`#[tauri::command]`）骨架：

```rust
// 存储层 —— Rust 永不解析 update 内容，只加密落盘 / 解密回灌
#[tauri::command] async fn persist_update(doc_id: String, kind: DocKind, update: Vec<u8>) -> Result<()>;
#[tauri::command] async fn load_doc(doc_id: String) -> Result<Vec<u8>>;        // 解密后的合并 state，喂 Y.applyUpdate
#[tauri::command] async fn list_docs() -> Result<Vec<DocMeta>>;                // 启动时枚举 (doc_id, kind, updated_at, tombstone)
#[tauri::command] async fn compact_doc(doc_id: String, full_state: Vec<u8>) -> Result<()>; // webview 周期回传压缩后全量

// blob 明文缓存（at-rest 加密，不进 SQLCipher 库）
#[tauri::command] async fn blob_cache_put(blob_id: String, plaintext: Vec<u8>, mime: String) -> Result<()>;
#[tauri::command] async fn blob_cache_get(blob_id: String) -> Result<Vec<u8>>; // 给 scheme handler / 上传前用

// 加密层 —— 解锁 + 配对（密钥永不过 webview 边界明文，只过能力）
#[tauri::command] async fn unlock() -> Result<()>;                              // 打 keychain 拿 DEK → 解 KEK
#[tauri::command] async fn pairing_begin() -> Result<PairingOffer>;             // 现有设备出 SAS + ephemeral pub
#[tauri::command] async fn pairing_join(sas: String, offer: PairingOffer) -> Result<()>; // 新设备带外输入 SAS
```

`DocKind = "note" | "index"`（字符串字面量联合，对应 SQLite `docs.kind`）。**注意**：传输用的 group key (`Gk`)、per-doc key 派生发生在 webview 内的 secsync（同步层），而 at-rest 的 DB key 在 Rust 加密层——两套密钥分离同源（D4），不互相导出明文。

#### 3.2 同步抽象层接口（S4，唯一接触 secsync 处）

完整 `SyncProvider` 接口已在 `00-decisions.md` S4 定义。本章补充其在分层中的位置约束：**除 `secsyncProvider.ts` 这一个实现文件外，任何文件不得 `import` secsync**。同步层对上只暴露：

```ts
// 同步层对 UI/CRDT 层暴露的最小面（不含 secsync 类型）
const session = provider.openDoc(docId, ydoc, perDocKeys, { onAwareness, onError });
session.status();   // 'offline' | 'connecting' | 'online'
session.close();
await provider.putBlob(blobId, ciphertext);
const ct = await provider.getBlob(blobId);
```

日后 secsync 停更/出问题，只重写这个 provider（fallback：自建 Yjs-on-VPS，marklite 已有经验），编辑器/存储/UI 不动。

---

### 4. relay 部署拓扑与便签新增能力

#### 4.1 部署拓扑（复用 clipsync 既定经验）

```
单台 VPS (与 clipsync relay 同范式，独立进程/独立端口)
  ┌────────────────────────────────────────────────┐
  │  stickynote-relay  (Go, 无状态, gorilla/websocket)│
  │  • 进程内内存态: 每个 group 一组 docId 房间 +     │
  │    blob 暂存表 (TTL); 重启即丢, 真值在客户端密文 │
  │  • TLS 终止: 复用 clipsync 的 Caddy/nginx 反代    │
  │  • 鉴权: shared device token (hello 帧校验)       │
  └────────────────────────────────────────────────┘
```

| 既定属性（直接复用，不重设计） | 来源 |
|---|---|
| 无状态 Go WebSocket hub，重启丢内存态、真值在客户端 | clipsync `main.go` `hub`/`account` |
| `hello` 帧鉴权（shared token），`ping`/`pong` 心跳 | clipsync 同结构 |
| 只 peek 路由字段（`docId`/`seq`/`ct_len`），**永不解密 `ct`、永不 log 明文** | clipsync `eventMeta` + 「log routing + ciphertext LENGTH only」 |
| `sync_begin` → 快照 → `sync_complete` 同步屏障，新连接补缺 | clipsync `serve()` |
| 分块续传 `stash_chunk`：`{id, seq, total, ct}`，no_echo（不回发送者）、最后一块回 `ack`、对慢消费者 backpressure（block + 15s 超时而非丢） | clipsync `handleStashChunk` |
| TLS/反代/部署脚本/备份 | clipsync 既有 VPS 运维 |

#### 4.2 便签新增能力（本方案相对 clipsync 的增量）

clipsync relay 是 **account 粒度单房 + 单条 lastClip 快照**；便签需要 **Document ID 粒度多房 + per-doc snapshot/update 流 + blob 暂存**。新增两块：

**(a) per-doc 路由（替换 account 单房模型）**

clipsync 一个 account 一个房、缓存 `lastClip` 一条。便签按 D2 是「一个 group 下 N 个 note 房 + 1 个 index 房」，房间键 = Document ID（UUIDv7，S1）。client 订阅它打开的 doc 房；relay 把该 doc 的 secsync 帧只广播给订阅了该 docId 的连接。

```go
// 便签新增：房间从 account 单房 → (group, docId) 多房
type room struct {
    mu       sync.Mutex
    cursor   uint64                  // 该 doc 的 secsync 帧游标
    subs     map[*conn]bool          // 订阅此 docId 的连接
    snapshot []byte                  // 最近一个 secsync Snapshot 帧 (密文), 新订阅者补
}
type group struct {
    mu    sync.Mutex
    rooms map[string]*room           // docId -> room  (docId = UUIDv7 / index 派生 ID)
    blobs map[string]*blobEntry      // blobId -> 暂存密文 + TTL
}
// client 帧新增 sub/unsub:  {type:"sub", doc_id} / {type:"unsub", doc_id}
// secsync 帧路由:           {type:"snapshot"|"update", doc_id, seq, ct, sig, pubkey}
//   relay 只读 doc_id/seq/ct 长度做路由+游标，绝不读 ct/sig 内容
```

**为什么必须按 docId 分房**：D2 懒加载要求「先同步 index doc，打开某便签才订阅它的房」；若沿用 account 单房，任一便签改动都会推给所有连接，懒加载失效、元数据暴露集中。代价：relay 多了 `docId` 维度的 fan-out 表——有界、轻量。

**(b) blob 暂存（PUT/GET by blobId + 分块续传）**

blob 不进 CRDT、不进任何 doc 房，走独立的内容寻址暂存（D3）。直接套用 clipsync `stash_chunk` 的分块 + no_echo + backpressure + 完整集才补发 范式，加两点便签特性：

```go
// blob 暂存帧（content-addressed，blobId = hash(ciphertext)，relay 不可伪造）
//   PUT 分块:  {type:"blob_put",  blob_id, seq, total, ct}   // 复用 stash_chunk 续传 + 15s backpressure
//   GET:       {type:"blob_get",  blob_id}  → relay 回放该 blob 的所有 chunk (仅完整集)
//   keepalive: {type:"blob_keep", blob_ids:[...]}            // 客户端定期声明仍被引用的 blobId
type blobEntry struct {
    chunks   [][]byte  // 有序密文块 (ct 长度可见, 内容不可见)
    total    uint32
    expireAt int64     // TTL; keepalive 续期; 过期 GC
}
```

| blob 新增点 | 与 clipsync stash 的差异 |
|---|---|
| 内容寻址：`blobId = hash(ciphertext)`，relay 用它做键且天然防伪（client 上传时 relay 可校验 hash 一致性，但仍不读明文） | clipsync stash 用客户端给的随机 `id`，无内容寻址 |
| TTL + `blob_keep` keepalive：引用计数在 webview 端基于 CRDT 内容算，relay 侧保守 GC（晚删不错删，D3） | clipsync stash 靠显式 `stash_del`，无 TTL |
| GET 是「按 blobId 拉取」（懒加载图片），不是「连接即全量补发」 | clipsync 是新连接即 `stash_snapshot` 全推 |

**relay 元数据暴露（已知威胁面，纳入威胁模型）**：relay 能看到 `docId` 列表（UUIDv7，不含明文，但泄露大致创建时刻，S1）、各 doc 活跃度/帧数、`blobId`（密文 hash，不泄露明文图）、`ct` 长度、客户端 ED25519 公钥与 secsync clock。正文/标题/tag/图片本体全 E2EE，relay 一律只见密文（宪法条款 9）。

---

### 5. 复用 vs 新增 一览（避免重复造轮子 / 明确边界）

| 部件 | 复用既定结论 | 便签新增 |
|---|---|---|
| CRDT | Yjs 选型（D1）、`y-prosemirror` 官方绑定 | 每条便签独立 doc + index doc 的 doc 编排（D2） |
| 同步胶水 | secsync（AEAD + ED25519 + Snapshot/Update）、`tiptap-extension-y-awareness` | `SyncProvider` 抽象层把它藏起来（S4） |
| 加密原语 | clipsync `crypto.rs`：HKDF 派生子密钥、XChaCha20-Poly1305 AEAD、X25519 配对（pair_secret 折进 key schedule + 双向 key confirmation） | per-doc / per-blob HKDF info 串；DEK→KEK→内容密钥层级（D4） |
| 配对 | clipsync X25519 握手范式、SAS/pair_secret 防 MITM | ED25519 设备身份喂 secsync 签名层；成员变更需现有设备签名授权（不让 relay 当名册权威，S3） |
| relay 骨架 | clipsync Go hub：无状态、只见密文、token 鉴权、`sync_begin/complete` 屏障、`stash_chunk` 分块续传 + no_echo + backpressure | per-doc 多房路由（替 account 单房）+ blob 暂存（内容寻址 + TTL + keepalive，4.2） |
| 大文件分块 | clipsync `stash_chunk` 协议（含 backpressure 与完整集补发） | blob 内容寻址 + 引用 keepalive |
| 存储 | SQLite 单文件 + SQLCipher（S5） | per-doc update 字节 + compaction；blob 明文缓存独立加密不进库 |
| 外壳 | Tauri 2、nspanel/Accessory、tray、cargo-xwin/crt-static、签名 notarization | `stickynote-blob://` 自定义 scheme handler（D3） |

---

### 6. 启动与运行时序（把分层串起来验证自洽）

```
1. 进程起 → 系统集成层建 nspanel(macOS)/tray(Win)，注册 stickynote-blob:// scheme
2. Rust 加密层 unlock(): keychain 取 DEK → 解 KEK → 派生 DB key
3. 存储层用 DB key 开 SQLCipher 库 → list_docs()
4. webview 加载 → 先 load_doc("index") → Y.applyUpdate 重建 index doc → 渲染便签清单（标题/tag/置顶/窗口位置）
5. 同步层 provider.openDoc(index, ...) 上线 → secsync 拉 index 的缺失 snapshot/update → 清单实时合并
6. 用户打开某便签 → load_doc(noteId) 回灌该 note Y.Doc → 编辑器层挂 Tiptap
                  → provider.openDoc(noteId, ...) 订阅该 docId 房 → 实时协同 + awareness
7. 便签里有图 → image node 的 stickynote-blob://<blobId> 触发 scheme handler
              → blob_cache_get 命中则解密喂 <img>；未命中则 provider.getBlob 拉密文→解密→缓存
8. 编辑产生 Yjs update → 并行: (a) secsync 加密上行 relay  (b) persist_update 加密落盘
9. 周期: webview 算 compact 全量 → compact_doc 替换 update log，控制 SQLite 增长（S5）
```

此时序覆盖了「懒加载（4 先 index 后 note）」「at-rest 与传输双写（8）」「blob 旁路（7）」「compaction（9）」四个关键不变量，与 D2/D3/D4/S5 一致。

---

### 7. 本章对其它章的依赖与影响（crossRefs）

| 关系 | 章节 | 说明 |
|---|---|---|
| 依赖 | `00-decisions.md` | D1–D4 / S1–S5 全部条款是本章前提 |
| 影响 | 外壳/系统集成章 | nspanel/tray 形态、`stickynote-blob://` scheme handler、单实例/自启由其落地（本章定职责边界） |
| 影响 | 编辑器章 | Tiptap schema（标题/加粗/勾选框/清单/image node 用 blob scheme）、`y-prosemirror` 绑定 |
| 影响 | CRDT/数据模型章 | 每 note 一 doc + index doc schema（`tags`/`noteTags`/排序/置顶/窗口位置/墓碑，S2） |
| 影响 | 同步章 | `SyncProvider` 实现、secsync 接线、awareness、blob put/get（S4） |
| 影响 | relay 章 | per-doc 多房路由 + blob 暂存端点（4.2 的 Go 骨架是其起点） |
| 影响 | 存储章 | IPC 契约（3.1）、`docs`/`blobs`/`meta` 表、compaction（S5） |
| 影响 | 加密章 | `KeyHierarchy`（DEK→KEK→内容密钥）、per-doc/per-blob HKDF（D4）、配对（S3） |
| 影响 | 打包/构建章 | SQLCipher 在 Windows MSVC/cargo-xwin 交叉编译验证、WebView2 bootstrap、签名 notarization |

---

### 8. 遗留待决问题（openIssues）

1. **secsync 帧与 relay 路由字段的确切对齐**：本章假设 secsync 上行帧含可被 relay peek 的 `docId`/`seq`，需在同步章核对 secsync v0.5.0 的实际帧格式（snapshot/update 是否原生带 Document ID、relay 接口契约），必要时在 `SyncProvider` 实现里加一层薄包装暴露路由字段。
2. **blob 引用计数的跨设备一致性**：引用计数在 webview 端基于 CRDT 内容算（D3），但多设备并发删/贴同图时「何时安全 GC relay 暂存」需在 relay 章定保守 keepalive/TTL 参数（晚删不错删的具体阈值）。
3. **index doc 的 Document ID 派生 vs 常量**：S1 留了「`HKDF(Gk,"index")` 派生稳定串」与「保留常量 ID」两选项；relay 分房与首次配对前的 index 引导需要确定其一（影响 relay 能否在配对完成前就看到 index 房）。
4. **同步层与 at-rest 双写的失败原子性**：步骤 8 是「上行 relay」与「落盘」并行旁路；若落盘成功但上行失败（或反之），重连后由 secsync 拉取补齐即可收敛，但需在存储/同步章明确「本地落盘是真值缓存、relay 是真值密文备份」的恢复语义，避免双写不一致被误判为数据丢失。
5. **awareness 元数据的暴露范围**：`tiptap-extension-y-awareness` 的光标/选区状态经 relay 中转，需确认其是否也走 E2EE（理应走 secsync 的 awareness 加密路径），在同步章与威胁模型里钉死，避免 awareness 泄露明文光标位置/在线状态超出已承认的元数据面。
