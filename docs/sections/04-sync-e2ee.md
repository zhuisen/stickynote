## 同步协议与 E2EE

> 本章设计 stickynote 的同步层与端到端加密。地基是上游已锁定的决策（见 `../00-decisions.md`）：CRDT = Yjs 活在 webview（D1）、每条便签一个独立 Yjs doc + 一个 index doc（D2/S1）、图片走 content-addressed 加密 blob（D3）、at-rest 分层密钥（D4）、ED25519 设备身份 + 带外 SAS 配对（S3）、`SyncProvider` 抽象层隔离 secsync（S4）、SQLite/SQLCipher 持久化 Yjs update 字节（S5）。**本章不重新论证这些分叉，只在其上把同步协议、加密构造、配对引导、relay 协议、合并/墓碑语义落到可执行的接口与 schema。**
>
> 关键既定约束（来自 clipsync，复用结论不复用代码）：无状态 relay 只见密文、X25519 配对握手、HKDF 派生子密钥、`stash chunk` 分块续传先例；**HLC last-writer-wins 显式不照搬**——便签是长生命周期文档，并发编辑由 Yjs CRDT 收敛，不能用 LWW 丢数据。
>
> secsync 事实核验（2026-06，来自 secsync.com/docs 与 nikgraf/secsync）：**无正式 release（仍标 beta，main 分支 439 commits）**；AEAD = `xchacha20poly1305_ietf`（libsodium）；签名 = ED25519；消息哈希用 BLAKE2b 后签名；四个核心概念 = Document / Snapshot / Update / EphemeralMessage；客户端入口 = `useYjsSync` 状态机（无 React 时用底层 `createSyncMachine`）；服务端 = `secsync-server` 的 `createWebSocketConnection`（5 个回调）。这些是本章的实现基线。

---

### 0. 本章在系统中的位置

```
 webview (JS)                                     Rust 外壳                         VPS relay (Go/Node)
┌───────────────────────────────┐     ┌──────────────────────────────┐      ┌────────────────────────┐
│ Tiptap ── y-prosemirror ──► Y.Doc   │     │ SQLCipher 持久化 (S5)          │      │ 无状态 WS relay         │
│   (每条便签一个 doc, D2)        │◄───►│   - 加密 Yjs update 字节         │◄────►│  per-document 房间订阅   │
│ index Y.Doc (清单元数据, D2)    │     │   - blob 明文缓存 (per-blob key) │  WS  │  blob 暂存 (PUT/GET)    │
│                               │     │ KeyHierarchy (D4)              │      │  只见密文 + 元数据       │
│ SyncProvider (S4) ──► secsync │     │   - OS keychain DEK→KEK→内容key │      │  (Document ID/pubKey/   │
│   useYjsSync / createSyncMachine│   │ X25519 配对握手 (S3, crypto.rs) │      │   clock)               │
└───────────────────────────────┘     └──────────────────────────────┘      └────────────────────────┘
        ▲ 文档真值源在此                       ▲ 永不解析 CRDT 结构                    ▲ 永不见明文
```

职责切分（不可越界）：

| 层 | 负责 | 绝不做 |
|---|---|---|
| webview | 持有活的 Y.Doc（真值源）、跑 secsync 状态机、awareness、引用计数 | 不直接 import secsync 类型到业务代码（只能在 `SyncProvider` 实现内，S4）|
| Rust 外壳 | at-rest 加密落盘 Yjs update 字节、blob 明文缓存加解密、keychain、配对 X25519 握手 | **永不解析 CRDT 内部结构**（D1），永不持有第二份真值 |
| relay | per-document 房间广播密文、blob 暂存（PUT/GET/分块） | 永不见明文、永不当成员名册权威（S3）|

---

### 1. Snapshot + 增量 Update 模型

#### 1.1 为什么需要 Snapshot（不是可选优化，是地基）

便签是长生命周期文档。一篇几页的便签可能累计**上千个 Yjs op**。若每次打开都要下载、解密、`applyUpdate` 回放上千个 op，启动会卡——这正是 D2 懒加载形态（菜单栏点开先渲染清单、点便签才拉正文）最怕的。secsync 的 Snapshot 把"某时刻整篇 CRDT 文档"压缩进**一条密文**：打开时下载 1 个 Snapshot + 它之后的少量增量 Update，而不是回放全部历史。

#### 1.2 三层消息（secsync 既定，stickynote 直接用）

```
Document (= 一个 note doc 或 index doc, Document ID = UUIDv7, S1)
  └── Snapshot N         整篇 CRDT 的压缩密文 (Yjs.encodeStateAsUpdateV2)
        ├── Update N.0    引用 Snapshot N 的增量 op，counter=0
        ├── Update N.1    counter=1
        ├── ...
        └── Update N.k    counter=k         ← k 达阈值 → 客户端生成 Snapshot N+1
  └── Snapshot N+1        以 N 的 proof 链接 (parentSnapshotProof)
        └── ...
  EphemeralMessage        不进文档历史，用于 awareness（光标/在线），见 §6
```

stickynote 的每条便签 = 一个独立 Document（D2），因此**每条便签各自跑一条 Snapshot→Update 链**。改一个字 → 只在该便签的 Document ID 房间产生一个小 Update，relay 只向订阅该房间的设备广播。这是 D2"同步粒度细"的兑现点。

#### 1.3 何时创建新 Snapshot

secsync 客户端 `useYjsSync` 的 `shouldSendSnapshot` 回调收到 `{ activeSnapshotId, snapshotUpdatesCount }`，返回 `true` 即让本客户端创建新 Snapshot。stickynote 的策略：

```ts
// SyncProvider 的 secsync 实现内部
shouldSendSnapshot: ({ snapshotUpdatesCount }) => {
  // note doc：长文档、改动密集 → 阈值偏高减少重快照
  // index doc：高频小改（打标/排序/置顶）→ 阈值偏低，让快照短小好回放
  return snapshotUpdatesCount >= SNAPSHOT_THRESHOLD; // 见下表
}
```

| doc 类型 | 阈值 (updates/snapshot) | 理由 |
|---|---|---|
| note doc | **300**（区间 200–500 内取中） | 文档版改动多，太低则频繁重快照浪费带宽/CPU；secsync 文档示例即用 300 |
| index doc | **150** | 清单元数据改动小而频繁，低阈值让单快照回放更快，启动只回放少量 op |

**额外的非计数触发**（secsync 既定语义，stickynote 必须实现）：
- **成员变更后强制新 Snapshot**：撤销某设备同步授权（S3）→ 轮换 group key → 必须立刻出新 Snapshot（旧 Snapshot 用旧 key，被撤销设备无法解新 Snapshot）。见 §4.4。
- **key 轮换后强制新 Snapshot**：任何 per-doc 子密钥轮换同理。

> 单人开发者务实提醒：阈值是个常量，不要做成"自适应启发式"。先用 300/150 跑，真遇到性能问题再调，别提前优化。把阈值放进 `SyncProvider` 实现的一个 `const`，不外泄到业务层。

#### 1.4 长便签加载策略（懒加载 + 渐进式）

```
启动
  │
  ├─[1] 只同步 index doc → Rust 从 SQLCipher 解密回灌 index Y.Doc → 渲染便签清单
  │     （正文一律不加载，菜单栏/桌面便利贴小窗都能秒开）
  │
  ├─[2] 用户点开便签 X（Document ID = UUIDv7）
  │     ├─ 本地有缓存？ Rust 解密该 doc 的 [最新 full snapshot 字节 + 之后的增量 update 段]
  │     │                 → 回灌 webview Y.applyUpdate（先本地、立即可编辑/可见）
  │     └─ 联网时并行：SyncProvider.openDoc(X) → secsync 拉 relay 上 [最新 Snapshot + 增量 Update]
  │                     → Yjs CRDT 自动合并本地与远端（无 LWW，§5）
  │
  └─[3] 便签内图片：ProseMirror image.src = stickynote-blob://<blobId>（D3）
        └─ 自定义协议 handler 懒解密本地 blob 缓存；缺失则 SyncProvider.getBlob 拉 relay，
           未到位时 UI 显示占位（不阻塞文字渲染）
```

要点：
- **本地优先**：`applyUpdate(本地缓存)` 永远先于网络，便签立即可读可写（local-first，secsync 的 `pendingChanges`/`onPendingChangesUpdated` 承接离线改动，§5）。
- **正文从不进 index doc**（D2）：index 只有标题摘要，所以清单渲染不触发任何正文解密。
- **关窗即停**：`DocSession.close()` 退订该 Document ID 房间，省 relay 连接与内存（便利贴是"很多小窗"形态，必须能逐个起停）。

---

### 2. 加密构造与密钥层级

#### 2.1 加密构造（secsync 既定，与 D4/S3 对齐）

| 项 | 构造 | 来源 |
|---|---|---|
| 内容 AEAD | **XChaCha20-Poly1305-IETF**（libsodium `crypto_aead_xchacha20poly1305_ietf`）| secsync；与 clipsync E2EE 原语一致 |
| nonce | 24 字节随机，**公开**随消息走 | secsync |
| 完整性绑定 | 加密前先算 commitment tag = `HMAC(nonce ‖ ciphertext ‖ AAD, key)`，把"明文-AAD 对"绑死到"密文-tag 对" | secsync spec |
| 消息哈希 | BLAKE2b（对整条消息）| secsync spec |
| 签名 | **ED25519** 对 BLAKE2b 哈希签名，公钥即设备身份（S3）| secsync |
| AAD（authenticated 但不加密）| Snapshot: `{documentId, snapshotId, pubKey, parentSnapshotProof, parentSnapshotUpdateClocks}`；Update: `{documentId, snapshotId, pubKey, counter}` | secsync spec |

**relay 看得到的（明文元数据）**：Document ID、客户端 ED25519 公钥、各 Update 的 counter（clock）、Snapshot 链结构。**看不到的**：便签正文、标题、tag、图片——全在 ciphertext 里。威胁含义见 §7。

#### 2.2 密钥层级（落实 D4 的分层 + S3 的同源配对）

stickynote 有**两条互不导出的密钥线**，同源于一次配对（D4）：

```
                          ┌─────────────── 一次带外 SAS 配对 (S3) ───────────────┐
                          │            X25519 ECDH + SAS 认证防 MITM             │
                          ▼                                                      ▼
   传输线 (secsync E2EE)                                       本地 at-rest 线 (D4, 与传输解耦)
   ──────────────────────                                      ─────────────────────────────
   Group Key  Gk                                                Device Encryption Key  DEK
     │ HKDF(Gk, "doc:"‖docId)                                     │ 存 OS keychain
     ▼                                                            │  (macOS Keychain / Win DPAPI)
   per-doc snapshot/document key  Kdoc   ◄── 喂 secsync           ▼  解封
     │                                   getSnapshotKey         Local Master Key  KEK
     │ (同一 Kdoc 作 stable documentKey,                          │ (per-install 随机, 加密存 key.enc)
     │  secsync 允许整 doc 用一把 key)                            │ HKDF
     ▼                                                            ▼
   per-blob key  Kblob = HKDF(Gk, "blob:"‖blobId)               内容密钥:
     (加密 blob 密文后上传, D3)                                   - SQLCipher DB key
                                                                 - 本地 blob 明文缓存 key
```

设计要点（务实、不发明密码学）：

1. **`Gk` 与 `KEK` 分离但同源**（D4）：配对后各自落地，不互相导出。`Gk` 泄露 ≠ 本地全盘明文；`DEK` 泄露 ≠ 能顶替成同步设备（仍需 `Gk` + 设备身份）。两层可独立轮换。
2. **secsync 的 `getSnapshotKey` / `getNewSnapshotData` 都返回 `Kdoc`**（= `HKDF(Gk, "doc:"‖docId)`）。secsync 允许"整个 doc 用一把稳定 documentKey"，stickynote 即用 per-doc 的 `Kdoc` 作这把 key——这样**每条便签内容密钥独立**，为 D2 的"未来分享单条便签"留门，且单 doc key 轮换不波及别的便签。
3. **per-blob key** `Kblob = HKDF(Gk, "blob:"‖blobId)`（D3）；`blobId = BLAKE2b(ciphertext)`（密文哈希，不是明文哈希，避免已知图片指纹攻击）。
4. **HKDF 派生范式复用 clipsync `crypto.rs`**（GroupKey → HKDF → 子密钥），不另起炉灶（S3/D4）。
5. **at-rest 与传输不共用 key**：webview 把 Yjs update 字节交给 Rust → Rust 用"SQLCipher DB key（来自 KEK）"整库加密落盘（S5），**与 `Gk`/`Kdoc` 无关**。即便有人偷到本地 SQLCipher 库 + DB key，也只得本设备数据，拿不到 `Gk` 去冒充同步设备。

#### 2.3 Rust 侧密钥接口（KeyHierarchy）

```rust
// 本地 at-rest 线，活在 Rust（D4）。永不解析 CRDT。
pub struct KeyHierarchy { /* DEK(keychain handle), KEK(解封后内存) */ }

impl KeyHierarchy {
    /// 打 OS keychain 取 DEK → 解封 key.enc 得 KEK（可选 TouchID/生物识别门）
    pub fn unlock(&mut self) -> Result<(), KeyError>;
    /// SQLCipher 整库 key = HKDF(KEK, "db")
    pub fn db_key(&self) -> SecretBytes;
    /// 本地 blob 明文缓存 key = HKDF(KEK, "blobcache:"‖blob_id)
    pub fn blob_cache_key(&self, blob_id: &str) -> SecretBytes;
}
```

```ts
// 传输线，活在 webview（secsync 需要 JS 端 key）。从配对得到的 Gk 派生。
interface TransportKeys {
  perDocKey(docId: string): Uint8Array;   // Kdoc = HKDF(Gk, "doc:"+docId)，喂 getSnapshotKey
  perBlobKey(blobId: string): Uint8Array;  // Kblob = HKDF(Gk, "blob:"+blobId)
}
```

> 注：`Gk` 本体只存在 keychain 保护下的本地（Rust 侧封装），webview 启动时通过 Tauri command 一次性取派生后的 per-doc/per-blob key，**`Gk` 原值尽量不长驻 webview 内存**（webview 是更大的攻击面）。这是对 D4"职责分离"的工程化加固。

---

### 3. 多设备配对 / 身份引导（S3）

E2EE 的薄弱点几乎总在**首次配对**。relay 不可信（只中转），所以信任锚必须**带外**。

#### 3.1 设备身份

每台设备首次启动生成一对 **ED25519 长期身份密钥**（私钥进 OS keychain，公钥即设备标识）。这把 ED25519 直接喂 secsync 的签名层 → 每个 Snapshot/Update 都可验证"是哪台授权设备产出的"，relay 伪造不了。

#### 3.2 首设备（创建 workspace）

```
首设备:
  1. 生成 ED25519 身份密钥对 (id_sk, id_pk) → id_sk 进 keychain
  2. 生成随机 Group Key Gk（32B，传输线 master）→ 经 KEK 封装存本地
  3. 生成本地 at-rest 线 DEK→KEK→DB key（D4），建 SQLCipher 库
  4. 建 index doc（Document ID = HKDF(Gk,"index") 的稳定串，S1）
  → workspace 成立，设备名册 = [id_pk]（本地维护，成员变更需现有设备签名，S3）
```

#### 3.3 新设备加入（带外 SAS + X25519 ECDH，复用 clipsync 握手）

```
 已有设备 A (有 Gk)                                   新设备 B (待入组)
 ─────────────────                                   ─────────────────
 生成临时 X25519 (a_sk, a_pk)                          生成临时 X25519 (b_sk, b_pk)
                          ── 交换 a_pk / b_pk ──►
                          （经 relay 中转 or 二维码，
                            relay 看得到公钥但改不了，
                            因为 SAS 会暴露篡改）
 共享秘密 s = ECDH(a_sk, b_pk)                          s = ECDH(b_sk, a_pk)
 SAS = 截断( HKDF(s, "sas" ‖ a_pk ‖ b_pk) )            SAS' = 同式
   │                                                     │
   ▼  ── 用户带外比对：A 屏显 SAS，B 屏显 SAS'，肉眼/二维码确认相等 ──  ▼
   │   （恶意 relay 做 MITM 会让两边 SAS 不等 → 用户看出来拒绝）
   │
 SAS 一致后：
   wrapKey = HKDF(s, "wrap" ‖ a_pk ‖ b_pk)
   A 把 Gk 用 wrapKey AEAD 加密 ──── ciphertext(Gk) ───► B 解密得 Gk
   A 把 B 的 id_pk 加进名册，用 A 的 id_sk 签名名册变更，广播（其他设备验签后接纳）
 B:
   - 落地 Gk（经自己新生成的 KEK 封装存本地，传输/本地两线就此各自独立, D4）
   - 生成自己的 at-rest 线 DEK→KEK→DB key，建本地 SQLCipher 库
   - openDoc(index) 拉清单 → 按需 openDoc(note) 拉正文
```

不变量（必须守住）：
- **`Gk` 的明文绝不经 relay**。relay 只看到两边的临时 X25519 公钥 + 一坨 `wrapKey` 加密后的密文，解不开。
- **SAS 是 MITM 的唯一闸**：用户必须真的比对（数字串/二维码扫描）。这一步不能省，是 E2EE 的固有一次性摩擦。
- **名册权威在设备端不在 relay**（与 clipsync"relay 权威名册"在此处刻意不同，S3）：成员变更必须由现有设备 ED25519 签名，其他设备验签后才接纳。relay 即便恶意也无法静默塞进一个新设备。

#### 3.4 撤销设备 / 换机（与 §1.3 强制快照联动）

```
撤销设备 D:
  1. 任一在线设备从名册移除 D.id_pk，签名广播名册变更
  2. 轮换 Gk → Gk'（重新派生所有 per-doc/per-blob key）
  3. 对每个 doc 强制创建新 Snapshot（用 Gk' 派生的新 Kdoc 加密）——D 拿旧 Gk 解不开新 Snapshot
  4. blob：新引用用 Gk' 派生的新 Kblob；旧 blob 密文 D 理论上仍可解（已下载的）——可接受，
     因 content-addressed 不可变 blob 本就是"曾经有权访问者保留拷贝"，与文件分享语义一致
```

> 务实边界：撤销不追求"前向删除已被 D 下载的内容"（做不到，D 可能早已本地留存）。撤销保证的是 **D 此后无法解新内容、无法以授权设备身份产出被接纳的改动**。这对单人/小团队便签足够。

---

### 4. relay 协议

relay 是**无状态**的（复用 clipsync 结论）：不存明文、不当名册权威、可随时替换（S4 抽象层保证）。它只做两件事：per-document 房间的密文广播 + blob 暂存。

#### 4.1 WebSocket 帧（secsync 既定 + stickynote 扩展）

连接：`wss://relay.example/doc/:documentId?sessionKey=...`（每个 Document ID 一个房间订阅，对齐 D2"relay 房间 = Document ID 粒度"）。

```
client → relay:
  { type: "subscribe",  documentId }                      // 进房，relay 回放该 doc 的 Snapshot+Updates
  { type: "snapshot",   documentId, snapshot: {...} }     // 上报新 Snapshot（密文+AAD+签名）
  { type: "update",     documentId, update: {...} }       // 上报增量 Update
  { type: "ephemeral",  documentId, message: {...} }      // awareness（不持久化, §6）

relay → client:
  { type: "document",   snapshot, updates[], snapshotProofChain[] }  // 进房首发：最新快照+增量+证明链
  { type: "snapshot",   snapshot }                        // 广播他人新快照
  { type: "update",     update }                          // 广播他人增量
  { type: "ephemeral",  message }                         // 广播 awareness
  { type: "error",      code, ... }                       // 排序/校验失败
```

relay 的校验责任（secsync 既定，relay 能做且应做，因为这些只看 AAD 明文元数据）：
- Update 只有在"其 snapshotId 对应的 Snapshot 已存在、且同一 client 的前序 counter 已存在"时才接受（防乱序/空洞）。
- Snapshot 只有在"引用的 parentSnapshot 及其全部 Update 已存在"时才接受（链完整）。
- relay **不解密、不验内容正确性**（无 key），但**转发 AAD 上的 ED25519 签名**供客户端验签。客户端落地前必须验签 + 验 `parentSnapshotProof` 链（防 relay 篡改/重排）。

#### 4.2 blob 暂存接口（D3，复用 clipsync `stash chunk` 分块续传范式）

blob 走 HTTP（或独立 WS 帧），与文档房间解耦：

```
PUT  /blob/:blobId            body = 密文分块；支持 Range/分块续传（stash chunk 范式）
                              relay 校验 blobId == BLAKE2b(收到的完整密文) 后才落地（防错放）
GET  /blob/:blobId            返回密文分块（客户端本地用 Kblob 解密）
POST /blob/keepalive          body = [blobId...]，刷新仍被引用的 blob 的 TTL（防误删）
                              relay 对未 keepalive 的 blob 按 TTL 过期清理
```

blob 生命周期（务实、保守）：
- **引用计数在 webview 端基于 CRDT 内容算**（扫所有 note doc 的 image 节点 src），relay 不懂引用关系。
- **relay 侧 blob 设 TTL + 客户端定期 keepalive 仍被引用的 blobId**；过期才清。**GC 保守：宁可晚删不可错删**（D3）。
- content-addressed 不可变 → blob 无需 CRDT 合并，多条便签贴同图只存一份密文（天然去重）。

#### 4.3 relay 是 `SyncProvider` 的实现细节

以上帧/端点**全藏在 `SyncProvider` 的 secsync 实现后面**（S4）。日后换 relay（如自建 Yjs-on-VPS，marklite 经验）只重写 provider，编辑器/存储/UI 不动。blob 的 put/get 也走这层。

---

### 5. 离线编辑 → 重连合并语义（CRDT 自动收敛，无 LWW）

这是与 clipsync 最本质的分野：**便签绝不用 HLC last-writer-wins**（会丢并发编辑，Peritext/Kleppmann 已证纯文本 CRDT 重叠格式会错误合并，故用 Yjs XML 树）。

#### 5.1 离线 → 重连流程

```
离线编辑:
  webview 内 Y.Doc 照常改动 → 产生 update 字节
    ├─ Rust 立即 at-rest 加密 append 进 SQLCipher（S5，本地不丢）
    └─ secsync 把未发送的 update 收进 pendingChanges（onPendingChangesUpdated 持久化）

重连:
  1. SyncProvider.openDoc → secsync 连 relay，拉远端 [最新 Snapshot + 缺失 Update]
  2. Yjs 把远端 update 与本地（含 pendingChanges）一起 applyUpdate
     → CRDT 自动收敛：两台设备并发改不同字段/不同块 → 都保留，不互相覆盖
  3. 本地 pendingChanges 作为新 Update 上报 relay（带本 client 的递增 counter）
  4. counter 达阈值 → 某客户端生成新 Snapshot（§1.3）
```

#### 5.2 并发正确性（为什么 Yjs 够）

| 并发场景 | 结果 | 机制 |
|---|---|---|
| 两设备改同一便签不同段落 | 都保留 | Y.XmlFragment 树各 block 独立合并 |
| 并发对同一段加粗 / 改标题 | 格式正确合并，不丢（避开 Peritext 指出的纯文本 CRDT 缺陷）| y-prosemirror 把 marks 映射到 ProseMirror schema，Yjs 树原生处理 |
| 并发新建 / 删除 / 打标便签（index doc）| 都保留，不互相覆盖 | index doc 也是 CRDT；tag 是集合（加同 tag 幂等、加不同 tag 取并集，S2）|
| 同一便签同一位置并发插入 | 都保留，确定性定序 | Yjs YATA 算法（同一字符级位置由 client id 确定全局序）|

**没有"冲突对话框"**——CRDT 的承诺就是自动收敛到所有设备一致的状态，不需要用户裁决（这正是放弃 LWW 换来的）。

#### 5.3 删除 / 墓碑处理

- **便签内容删除**（删字、删块）：Yjs 内部用 tombstone 标记被删 item，保证"删除"这个操作本身也能并发合并（A 删某段、B 同时改该段 → Yjs 按 CRDT 规则收敛，不会复活也不会双删崩溃）。
- **删整条便签**：**软删除，墓碑放 index doc**（S2/D2）。在 index doc 标 `tombstone=true`（CRDT 字段），不立即真删 note doc。理由：硬删会与"另一设备并发编辑这条便签"打架；墓碑让删除也走 CRDT 合并。
- **真删（GC）**：墓碑 + 超过保留期（如 30 天回收站）后，由本地后台任务真删 SQLCipher 行 + 退订 relay 房间 + 释放该便签独占的 blob 引用（触发 §4.2 的 blob GC）。保守：联机确认所有设备都见过该墓碑后才物理删。
- **tag 删除**：删 tag 用墓碑（S2），`noteTags` 里对该 tagId 的引用按墓碑过滤；并发"删 tag / 给便签加该 tag"由 CRDT 收敛（墓碑胜或并集，取 Yjs 既定语义，UI 容忍）。

---

### 6. Awareness / 在线状态（EphemeralMessage）

光标位置、谁在线、正在编辑哪条便签 = **EphemeralMessage**（不进文档历史、不持久化）。

- secsync 自带 `tiptap-extension-y-awareness`，直接接 Tiptap，得到协同光标/选区（已锁定栈的一部分）。
- EphemeralMessage 同样 E2EE（XChaCha20-Poly1305）+ ED25519 签名，relay 只见密文转发。
- 内含加密 counter 防会话内重放；跨会话重放需客户端按 snapshot/update 存 counter（secsync 既定，stickynote 沿用默认实现，不自己造）。
- **单人多设备场景下 awareness 价值有限**（多半只有自己），但能体现"另一台设备也开着这条便签"，且零额外成本（secsync 自带），故保留。

---

### 7. relay 暴露的元数据与威胁含义（威胁模型节选）

relay 只见密文，但 secsync **不隐藏元数据**——这是已知、已接受的泄露面（见 00-decisions 风险登记册）。明确列出：

| relay 可见 | 威胁含义 | 缓解 / 接受理由 |
|---|---|---|
| Document ID 列表（UUIDv7）| 知道你有多少条便签、各自大致创建时刻（UUIDv7 时间前缀）| ID 不含明文语义（S1）；时间前缀泄露"创建时刻"已接受；要更严可改 UUIDv4 牺牲排序局部性，默认不改 |
| 各 doc 的 Snapshot/Update 频率（活跃度）| 流量分析：知道你"最近频繁改某条便签"| 接受为已知泄露面；正文/标题/tag 全 E2EE，relay 不知内容 |
| 客户端 ED25519 公钥 | 知道有几台设备、各产出多少改动 | 公钥是设备标识不是身份明文；可接受 |
| Update 的 counter（clock）| 知道某 client 在某 snapshot 下的改动次数 | 仅计数，无内容；可接受 |
| blob 的 blobId + 大小 + GET/PUT 时序 | 知道你贴了图、图多大、被几条便签引用（由 keepalive 频率推断）| blobId = 密文哈希不泄露图像；大小/时序泄露已接受 |

**不可见**（E2EE 真正保护的）：便签正文、标题、tag 名、图片像素、设备间共享的 `Gk`。

威胁边界声明（务实，单人开发者诚实标注）：
- 防住：**被动/主动恶意 relay**（看不到内容、改不了内容会被验签/proof 链/SAS 抓出、塞不进未授权设备）。
- 不防：**端点被攻陷**（某设备被植入恶意软件 → 该设备的 keychain DEK + Gk 都暴露，本设备数据 + 同步内容全失守）。这是任何 E2EE 系统的固有边界，不在本方案承诺内。
- 不防：**元数据流量分析**（上表泄露面）。接受为 secsync 既定代价。

---

### 8. 同步抽象接口 `SyncProvider`（S4，应对 secsync beta 风险）

secsync 仍是 beta（无正式 release、单作者、未经大规模第三方验证）。**锁定但必须能换**。把 secsync 的一切藏在最小接口后，日后停更/出问题只重写一个实现（候选：自建 Yjs-on-VPS，marklite 已有经验）。

#### 8.1 接口（面向 per-doc 同步，不泄露 secsync 内部类型）

```ts
// 除本接口的 secsync 实现文件外，任何业务代码不得直接 import secsync 类型（S4 铁律）

interface SyncProvider {
  /** 打开一个文档的同步会话；ydoc 由调用方持有（Yjs in webview, D1）。 */
  openDoc(docId: string, ydoc: Y.Doc, keys: PerDocKeys, events: SyncEvents): DocSession;

  /** 上传/获取加密 blob（D3）；走 relay blob 暂存。 */
  putBlob(blobId: string, ciphertext: Uint8Array): Promise<void>;
  getBlob(blobId: string): Promise<Uint8Array>;

  /** 设备名册 / 配对（S3）；group 成员变更需现有设备签名授权。 */
  pairNewDevice(sas: SasChannel): Promise<DeviceJoinResult>;
  revokeDevice(devicePubKey: string): Promise<void>; // 触发 Gk 轮换 + 强制新 Snapshot（§4.4）
}

interface DocSession {
  close(): void;                                   // 退订房间、停 awareness（便利贴关窗即调）
  status(): 'offline' | 'connecting' | 'online';
  /** 离线攒下、尚未上报的改动（local-first）——映射 secsync pendingChanges。 */
  pendingCount(): number;
}

interface PerDocKeys {
  snapshotKey: Uint8Array;                         // Kdoc = HKDF(Gk,"doc:"+docId)，喂 getSnapshotKey
  signatureKeyPair: { publicKey: Uint8Array; privateKey: Uint8Array }; // 设备 ED25519（S3）
}

interface SyncEvents {
  onAwareness(states: AwarenessState[]): void;     // 协同光标/在线（§6）
  onSynced(): void;                                // 首次拉齐远端（可关 loading）
  onPendingChanged(count: number): void;           // 离线缓冲变化 → 持久化提示
  onError(e: SyncError): void;                      // 验签失败 / proof 链断 / 连接错
}
```

#### 8.2 secsync 实现骨架（首个实现，藏住 `useYjsSync`）

```ts
// secsyncProvider.ts —— 唯一允许 import 'secsync' / '@secsync/*' 的文件
import { useYjsSync, createSyncMachine } from "secsync"; // React 用 hook，非 React 用底层 machine
import sodium from "libsodium-wrappers";

const SNAPSHOT_THRESHOLD = { note: 300, index: 150 } as const; // §1.3

class SecsyncProvider implements SyncProvider {
  openDoc(docId, ydoc, keys, events): DocSession {
    const machine = createSyncMachine().withConfig({/* ... */});
    // 等价于 useYjsSync({ ... }) 的参数（事实核验自 secsync.com/docs）：
    const params = {
      yDoc: ydoc,
      documentId: docId,
      signatureKeyPair: toSodiumKeyPair(keys.signatureKeyPair),
      websocketEndpoint: RELAY_WSS,
      websocketSessionKey: SESSION_KEY,
      sodium,
      getSnapshotKey: async () => keys.snapshotKey,                  // 整 doc 用稳定 Kdoc（§2.2）
      getNewSnapshotData: async ({ id }) => ({
        data: Y.encodeStateAsUpdateV2(ydoc),                        // 压缩整篇（§1.1）
        key: keys.snapshotKey,
        publicData: {},                                             // 不放任何明文语义（S1/§7）
      }),
      isValidClient: async (pubKey: string) => rosterHas(docId, pubKey), // 验设备在名册（S3）
      shouldSendSnapshot: ({ snapshotUpdatesCount }) =>
        snapshotUpdatesCount >= thresholdFor(docId),                // §1.3
      additionalAuthenticationDataValidations: { /* Zod schema 校验 publicData */ },
      onDocumentUpdated: () => exportAndPersistToRust(docId, ydoc), // 交 Rust at-rest 落盘（§9）
      onPendingChangesUpdated: (c: PendingChange[]) =>              // 离线缓冲（§5）
        events.onPendingChanged(c.length),
      logging: import.meta.env.DEV ? "debug" : "errors",
    };
    // ...启动 machine，桥接其状态到 events.onAwareness/onSynced/onError...
    return makeDocSession(machine);
  }
  // putBlob/getBlob → §4.2 relay blob 端点
  // pairNewDevice/revokeDevice → §3 配对/撤销
}
```

#### 8.3 替换 secsync 的边界

要换实现，只需另写一个 `SyncProvider`（如 `selfHostedYjsProvider.ts`，走自建 Yjs-on-VPS）。约束面：
- 必须维持 **per-doc 同步语义**（一个 Document ID 一条 Snapshot→Update 链）。
- 必须维持 **CRDT 自动收敛、无 LWW**（§5）——这是产品正确性底线，不可退化成 clipsync 式 LWW。
- 必须维持 **E2EE + 元数据最小暴露**（§2/§7）。
- blob put/get 与配对/撤销也在接口内，relay 实现一并可换。
- 编辑器（Tiptap/y-prosemirror）、存储（SQLCipher）、UI 全程不依赖具体 provider。

---

### 9. 与存储层的衔接（落实 D1/D4/S5，本章只点接口）

同步与 at-rest 的边界（详见存储章）：

```
webview onDocumentUpdated(docId, ydoc)
   └─ Y.encodeStateAsUpdate(ydoc) 增量字节
        └─ Tauri command → Rust：用 SQLCipher DB key 整库加密，append 进 docs 表
                                  （Rust 永不解析 CRDT，D1）

启动 / 打开便签
   └─ Rust 从 SQLCipher 解密该 doc 的 [周期 full snapshot 字节 + 之后增量 update 段]
        └─ 回灌 webview Y.applyUpdate 重建 → 再叠加 secsync 拉来的远端（§1.4 / §5）
```

要点：Rust 持久化的是 **secsync/Yjs 的不透明 update 字节**，与"传输线 secsync Snapshot"是两回事——前者是本地 at-rest（KEK 派生 key 加密，S5），后者是 relay 上的 E2EE 密文（Gk 派生 Kdoc 加密）。两条线密钥分离（D4），互不导出。compaction（update log → 新 full state）策略归存储章。

---

### 10. 实现优先级（单人开发者务实排序）

| 优先级 | 内容 | 依赖 |
|---|---|---|
| P0 | 单 doc 跑通 secsync：`useYjsSync` + 一条便签 + 本地 relay，验证 Snapshot/Update 往返 | secsync API 核验（已完成）|
| P0 | `SyncProvider` 接口先行（哪怕只有 secsync 实现），业务代码只依赖接口 | §8 |
| P0 | 配对：单设备创建 workspace + 本地 KeyHierarchy（DEK→KEK），离线即可用 | §2.3 §3.2 |
| P1 | 多设备 SAS 配对 + X25519 握手（复用 clipsync crypto.rs）+ 名册签名 | §3.3 |
| P1 | index doc + note doc 双 doc 路由 + 懒加载 | §1.4 |
| P1 | blob 暂存（relay 端点 + Kblob 派生 + 自定义协议 handler）| §4.2 D3 |
| P2 | awareness（secsync 自带，接上即可）| §6 |
| P2 | 撤销设备 + Gk 轮换 + 强制 Snapshot | §3.4 §4.4 |
| P2 | 墓碑 GC + blob keepalive/TTL 清理 | §5.3 §4.2 |

> 反过度设计提醒：P0 先用**单条便签、单设备、固定 documentKey、本地 relay** 把 secsync 链路打通，再加多设备/blob/撤销。不要一上来就实现 Gk 轮换矩阵——它是 P2，且本地库始终是"可丢弃缓存、真值在云端密文 + 任一在线设备"（D4 恢复矩阵），给了你试错空间。

---

### 依赖与影响（crossRefs）

- **00-decisions.md**：本章严格遵守 D1（Yjs/webview）、D2（每 doc 一 secsync 流 + index doc）、D3（blob 暂存）、D4（分层密钥/Gk 与 KEK 分离）、S1（UUIDv7 Document ID）、S2（tag 墓碑）、S3（ED25519 + SAS 配对）、S4（SyncProvider 铁律）、S5（SQLCipher 落 Yjs 字节）。
- **编辑器章**：依赖其 y-prosemirror 绑定与 ProseMirror schema（marks/blocks），§5.2 的并发格式正确性建立在此之上；awareness（§6）接 `tiptap-extension-y-awareness`。
- **存储章（S5）**：本章 §9 只点接口（onDocumentUpdated → Rust at-rest），compaction、SQLCipher 表结构、Windows MSVC 链接验证归存储章。
- **外壳/打包章**：blob 自定义协议 handler（`stickynote-blob://`）依赖 Tauri `register_uri_scheme_protocol`；keychain（DEK）依赖各平台原生；secsync 是 JS 依赖（不影响 Rust 交叉编译）。
- **威胁模型 / 风险登记册**：§7 的元数据暴露面、secsync beta 风险（由 §8 SyncProvider 缓解）回填 00-decisions 风险登记册。

### 遗留待决问题（openIssues）

1. **secsync 无正式 release（仍 beta）**：生产前需独立评估稳定性/维护持续性；pin 到一个具体 commit 并 vendor 一份，避免上游 force-push/停更打乱构建。`SyncProvider` 抽象层是保险，但替换实现（自建 Yjs-on-VPS）的工作量未估。
2. **secsync 的 relay 默认实现是 Node（`secsync-server`），而既定约束偏好 Go 无状态 relay**：需决定——直接用 secsync-server（Node）还是按其 5 个回调（`createSnapshot/createUpdate/getDocument/hasAccess/...`）的 wire 协议自实现一个 Go relay。后者更贴合 clipsync 既定栈但要照着 secsync wire format 复刻，工作量待估。建议 P0 先用官方 Node relay 验证链路，relay 语言选型留到 P1。
3. **blob 暂存不在 secsync 范畴内**（secsync 只管文档同步），是 stickynote 自加的 relay 能力。需确认它与 secsync-server 是否同进程/同端口，还是独立服务。
4. **`Gk` 在 webview 的暴露面**：§2.3 主张"`Gk` 原值不长驻 webview、只取派生 key"，但 secsync 的 `getSnapshotKey` 需要在 JS 侧拿到 `Kdoc`——需核实能否做到"Rust 派生 `Kdoc` 后只把 `Kdoc` 给 webview，`Gk` 全程不出 Rust"，还是 secsync 某些路径仍需 webview 持有更多。这影响 D4 职责分离的实际强度。
5. **撤销的"前向保密"边界**：§3.4 明确不追求删除已被撤销设备下载的内容。若产品后续要"远程擦除"语义，需另设计（超出当前 E2EE 模型）。
6. **awareness counter 跨会话重放存储**：sec​sync 既定需客户端按 snapshot/update 存 ephemeral counter，需确认其默认实现是否够用，还是要自己持久化（§6）。
7. **SAS 配对的 relay 中转 vs 二维码**：§3.3 公钥交换可走 relay 中转或二维码；二维码更安全（不经 relay）但要求两设备物理同场。需定默认路径（建议二维码优先、relay 中转兜底）。
