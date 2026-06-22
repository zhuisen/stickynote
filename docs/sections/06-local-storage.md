## 本地存储与静态加密(at-rest)

> 本章实现 [00-decisions.md](../00-decisions.md) 的 D1 / D2 / D3 / D4 / S1 / S2 / S5，落实"宪法条款"第 1、2、3、4、5、6 条。
> **一句话定位**：Rust 端持有一个 SQLCipher 单文件库，存的全是**不透明的 Yjs update 字节**（永不解析 CRDT 结构）+ 便签索引 + blob 元数据；密钥分两层，根密钥托管在 OS keychain。本地库始终是"可丢弃的缓存"，真值在云端密文 + 任一在线设备。
>
> 撰写本章前已 Read `00-decisions.md` 全文；本章不重新论证已锁定的分叉，只把它们落成 schema / 接口 / 代码骨架 / 迁移流程。

---

### 0. 本章边界（先划清谁碰什么）

| 组件 | 看得到什么 | 绝不碰什么 |
|---|---|---|
| **webview (JS)** | 活的 `Y.Doc`、明文正文/标题/tag、明文图片像素 | 不直接读写磁盘；落盘一律经 IPC 交给 Rust |
| **Rust 端** | Yjs update 的**密文字节**、SQLCipher DB key、blob 密文、keychain | **不解析 CRDT**、不 decode update 内容、不持有明文正文 |
| **OS keychain** | 一把 DEK（设备根密钥）| 不存内容、不存 group key |
| **SQLCipher 库** | 整库密文（update 段 / index / blob 元数据 / 名册）| 不存 blob 二进制本体（太大，单独缓存文件）|
| **blob 缓存文件** | per-blob key 加密的图片密文 | 不进 SQLCipher 库 |

**不变量（贯穿全章，违反即 bug）**：
1. **I1 — Rust 不理解文档**：Rust 对 update 字节只做 `加密→存`、`读→解密→回灌 webview`、`字节级 merge/diff 压缩`（用 Yjs 的 `mergeUpdates`/`diffUpdate`，这些是纯字节函数，不构建 `Y.Doc`）。
2. **I2 — 明文不落盘**：任何明文（正文 update、解密后的图片、DB key、KEK）都不以明文形态触达持久化存储；明文只在内存（webview 的 `Y.Doc` / Rust 的临时 buffer）。
3. **I3 — 本地库可丢弃**：删掉整个 SQLCipher 库 + blob 缓存 + keychain DEK，重配对后能从云端密文 + 在线设备完整重建。这条让"密钥丢失"从灾难降级为重配对。
4. **I4 — 加密与同步密钥分离**：at-rest 用 KEK 派生链；传输用 group key (Gk)。两条链**同源于一次配对但各自落地，互不导出**（D4）。

---

### 1. 目录布局

```
<app_data_dir>/                         # Tauri path::app_data_dir()
├─ store.db                             # SQLCipher 单文件库（整库密文）
├─ store.db-wal / store.db-shm          # SQLite WAL（同样受 SQLCipher 加密）
├─ keys/
│   └─ kek.enc                          # KEK 被 DEK(AEAD) 封装后的密文（DEK 在 keychain）
├─ blobs/                               # per-blob key 加密的图片密文缓存（不进库）
│   ├─ <blobId>.enc
│   └─ ...
└─ export/                              # 导出落地（加密 .snbk / 明文 .md），用完即清
```

- `app_data_dir`：macOS `~/Library/Application Support/<bundle-id>/`，Windows `%APPDATA%\<bundle-id>\`。**绝不写 `~/` 顶层**。
- WAL 文件由 SQLCipher 透明加密（开了 `PRAGMA key` 后整库含 WAL 都是密文），不需额外处理。
- `blobs/` 是 D3 的"本地明文缓存（受 at-rest 加密保护）"——这里的"明文缓存"指**业务上是图片本体**，物理上仍是 per-blob key 加密的 `.enc`，**绝不写明文 PNG/JPG 到磁盘**（I2）。

---

### 2. SQLCipher 库 schema

单文件、整库加密（S5）。DB key 来自 D4 的 KEK 派生（见 §4）。下面是完整 DDL 骨架（`schema_version = 1`）。

```sql
-- ============ meta：单行配置 + 密钥材料 + 设备名册 ============
CREATE TABLE meta (
  k TEXT PRIMARY KEY,
  v BLOB NOT NULL
);
-- meta 关键键：
--   'schema_version'     -> 整数（迁移用）
--   'device_id'          -> 本设备 UUIDv7
--   'group_key_wrapped'  -> Gk 被本地 KEK 封装的密文（传输层用，与 at-rest 分离但同存一处）
--   'group_id'           -> 配对组标识（relay 可见，随机串）
--   'created_at'         -> 本库初始化时刻

-- ============ devices：组内设备名册（S3，ED25519 身份）============
CREATE TABLE devices (
  device_id     TEXT PRIMARY KEY,          -- UUIDv7
  ed25519_pub   BLOB NOT NULL,             -- 该设备签名公钥（喂 secsync 签名验证）
  display_name  TEXT,                      -- "Doushu's MacBook" 等
  added_by_sig  BLOB NOT NULL,             -- 现有设备对"新增此设备"的 ED25519 签名（不让 relay 当权威，S3）
  added_at      INTEGER NOT NULL,
  revoked_at    INTEGER                    -- 撤销时间，非 NULL = 已撤销
);

-- ============ docs：每条便签/index 的 Yjs 字节持久化（D1/D2/S5）============
-- 持久化形态 = 周期性 full-state snapshot 段 + 其后增量 update 段；定期 compaction。
-- seq 单调递增；snapshot 段 is_snapshot=1 标记一次"重基线"。
CREATE TABLE doc_updates (
  doc_id        TEXT NOT NULL,             -- note: UUIDv7(S1)；index: 派生稳定 ID(S1)
  seq           INTEGER NOT NULL,          -- 该 doc 内自增段号
  is_snapshot   INTEGER NOT NULL DEFAULT 0,-- 1 = 一次 full-state（compaction 产物）
  ciphertext    BLOB NOT NULL,             -- AEAD( per-doc key, Yjs update 字节 )，含 nonce+tag
  byte_len      INTEGER NOT NULL,          -- 明文 update 字节数（compaction 阈值统计用，不解密）
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (doc_id, seq)
);

-- ============ docs_meta：每个 doc 的轻量状态（不含正文）============
CREATE TABLE docs_meta (
  doc_id        TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,            -- 'note' | 'index'
  next_seq      INTEGER NOT NULL DEFAULT 0,
  last_synced_clock BLOB,                 -- secsync 进度游标（不透明，S4 provider own）
  updated_at    INTEGER NOT NULL,
  tombstone     INTEGER NOT NULL DEFAULT 0-- 软删除（墓碑随 index doc CRDT 收敛，这里是本地镜像）
);

-- ============ note_index：从 index doc 投影出来的"列表/搜索/排序"扁平镜像 ============
-- index doc 是 CRDT 真值；这张表是它的**只读投影**，供 SQL 快速 list/sort/filter，
-- 不接受直接写（写经 index doc → CRDT 合并 → 重新投影刷新本表）。
CREATE TABLE note_index (
  note_id       TEXT PRIMARY KEY,         -- = doc_id（UUIDv7）
  title         TEXT,                     -- 标题摘要（明文存库内；库整体已 SQLCipher 加密）
  preview       TEXT,                     -- 正文前 N 字摘要（同上）
  pinned        INTEGER NOT NULL DEFAULT 0,
  color         TEXT,                     -- 便利贴颜色
  sort_key      TEXT,                     -- 用户排序键（fractional index）
  win_x INTEGER, win_y INTEGER, win_w INTEGER, win_h INTEGER, -- 便利贴窗口几何
  created_at    INTEGER NOT NULL,         -- 取自 UUIDv7 时间前缀
  updated_at    INTEGER NOT NULL,
  tombstone     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_note_index_sort ON note_index(tombstone, pinned DESC, sort_key);
CREATE INDEX idx_note_index_updated ON note_index(tombstone, updated_at DESC);

-- ============ tags / note_tags：S2 的扁平投影（真值同样在 index doc）============
CREATE TABLE tags (
  tag_id    TEXT PRIMARY KEY,
  name      TEXT NOT NULL,
  is_folder INTEGER NOT NULL DEFAULT 0,   -- S2：folder = 单层"特殊 tag"
  tombstone INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE note_tags (
  note_id TEXT NOT NULL,
  tag_id  TEXT NOT NULL,
  PRIMARY KEY (note_id, tag_id)
);
CREATE INDEX idx_note_tags_tag ON note_tags(tag_id);

-- ============ blobs：附件元数据（D3，本体在 blobs/ 缓存文件）============
CREATE TABLE blobs (
  blob_id        TEXT PRIMARY KEY,        -- = hash(ciphertext)（密文哈希，防已知图片指纹，D3）
  mime           TEXT NOT NULL,
  plain_size     INTEGER NOT NULL,
  width INTEGER, height INTEGER,
  local_state    TEXT NOT NULL,           -- 'cached' | 'remote_only' | 'uploading' | 'orphan'
  refcount_hint  INTEGER NOT NULL DEFAULT 0, -- webview 端基于 CRDT 算后回写（仅 GC 提示，非权威）
  ttl_at         INTEGER,                 -- relay 暂存 TTL 镜像
  created_at     INTEGER NOT NULL
);

-- ============ FTS5：全文搜索（明文索引，库整体已加密，见 §5）============
CREATE VIRTUAL TABLE note_fts USING fts5(
  note_id UNINDEXED,
  title,
  body,                                   -- 纯文本正文（从 Y.Doc 提取，经 IPC 写入）
  tokenize = 'unicode61 remove_diacritics 2',
  content = ''                            -- contentless：只存倒排索引，不存正文副本，省空间
);
```

**设计要点**：
- `doc_updates` 是**唯一**承接 D1/S5"存 Yjs 字节"的表。Rust 往里 append 密文段，永不 decode（I1）。
- `note_index` / `tags` / `note_tags` 是 **index doc 的 SQL 投影**，不是第二真值源。流向单向：`index Y.Doc（CRDT 真值）→ webview 提取 → IPC → 刷新这三张投影表`。这样 list 页用纯 SQL 排序分页（启动快、不必加载任何 note doc，落实 D2 懒加载），又不破坏"index doc 才是真值、并发合并走 CRDT"（D2/S2）。
- `note_fts` 见 §5。
- 标题/preview/tag 名是明文存在库**内**——但库整体被 SQLCipher 加密，磁盘上仍是密文（I2 满足）。relay 永远看不到这张表（它只见 `doc_updates` 同步出去的密文），与 D2"index doc 内容照样 E2EE"一致。

---

### 3. Yjs(JS/webview) vs Automerge(Rust) 的持久化路径差异与本项目选择

D1 已拍 **Yjs**。这里把"为什么持久化路径必然走 IPC、以及它如何反而更简单"讲透，因为存储层的形状由这个差异决定。

| 维度 | **Yjs（本项目选）** | Automerge-rs（被放弃） |
|---|---|---|
| doc 活在哪 | webview（JS），真值源 | 可活在 Rust 端 |
| 落盘路径 | webview `Y.Doc` →（监听 `update` 事件）→ IPC `invoke('persist_update', bytes)` → Rust 加密 append | Rust 端直接 `doc.save()` 拿字节落盘，无需 IPC |
| Rust 是否理解文档 | **否**（只存不透明字节，I1） | 是（持有活 doc） |
| at-rest 集成成本 | 低：Rust 只 AEAD 一段 `Uint8Array`，与文档语义无关 | 中：要在 Rust 维护 doc 生命周期 + 与 webview 编辑器对账（双真值/文档桥，D1 已判定复杂度爆炸） |
| compaction | 可在 Rust **纯字节**完成（`Y.mergeUpdates`/`diffUpdate` 是字节函数，但跑在 JS）；或周期请 webview 出一次 full-state snapshot | Rust 端 `doc.save()` 即压实 |
| block 并发正确性 | `Y.XmlFragment` 原生 + `y-prosemirror` 工程验证多 | 后补，绑定不成熟 |

**关键澄清（避免误解）**：Yjs 的 `mergeUpdates`/`diffUpdate`/`encodeStateVectorFromUpdate` 是**纯字节函数**（输入输出都是 `Uint8Array`，不构建 `Y.Doc`），它们活在 `yjs` 这个 JS 包里。本项目把 compaction 跑在 **webview 的一个轻量 worker** 里（不打扰编辑器主 doc），Rust 只负责"解密喂进去 / 加密拿出来存"。这并不违反 I1——**Rust** 仍不理解文档；理解字节合并语义的是 Yjs 库本身，在 JS 侧。

**落盘时序（一次编辑）**：

```
用户敲字
  → webview: ydoc 触发 update 事件 (update: Uint8Array, origin)
  → webview: invoke('persist_update', { docId, update, byteLen })   ── IPC
  → Rust:   ct = AEAD_seal(per_doc_key(docId), update)
            INSERT INTO doc_updates(doc_id, seq=next, is_snapshot=0, ciphertext=ct, byte_len)
            UPDATE docs_meta SET next_seq+=1, updated_at=now
  → Rust:   if 该 doc 累计 update 段数 > N 或 累计 byte_len > M：触发 compaction（§3.1）
  （正文 FTS 写入与 note_index 投影是另一条 debounced 路径，见 §5/§2）
```

**启动回灌（打开一个便签）**：

```
webview: 想打开 note <id>
  → invoke('load_doc', { docId: id })   ── IPC
  → Rust:  按 seq 取该 doc 全部段密文 → 逐段 AEAD_open → 得到 Vec<Uint8Array>
           （最近一次 is_snapshot=1 之后的段即可，更早的已被它压实）
  → Rust:  返回 updates: Uint8Array[]（仍是 Yjs 字节，Rust 没解析过内容）
  → webview: const ydoc = new Y.Doc(); updates.forEach(u => Y.applyUpdate(ydoc, u))
           // 重建完成；y-prosemirror 绑定 Tiptap
```

#### 3.1 Compaction 策略（防 update log 无限增长，S5）

阈值（单设备务实默认，可调）：**段数 > 200** 或 **累计明文字节 > 1 MiB** 触发。

```
触发 compaction(docId):
  1. Rust 读出该 doc 自上一个 snapshot 起的所有段密文 → 解密成 updates[]
  2. 把 updates[] 交给 webview compaction worker：
        const merged = Y.mergeUpdates(updates)   // 纯字节，去重压缩，不建 Y.Doc
     （或：worker 里临时建 Y.Doc → applyUpdate 全部 → encodeStateAsUpdate 出 full-state）
  3. Rust:  ct = AEAD_seal(per_doc_key, merged)
            事务内：
              INSERT 新段 (is_snapshot=1, ciphertext=ct)
              DELETE 被压实的旧段（snapshot 之前 + 这批增量）
  4. 失败回滚：整个 compaction 在单事务里；失败则旧段保留，下次重试（幂等）。
```

> **为什么不每次都 full-state**：full-state snapshot 越大写放大越严重；append 增量段最省写。compaction 只在阈值触发，把"多段小增量"压成"一段 snapshot"，读路径只需回放 `最后一个 snapshot + 其后增量`。这正契合 secsync 的 Snapshot+Update 模型，本地存储与同步层语义一致。

---

### 4. at-rest 密钥派生（落实 D4 分层密钥 + Argon2id 口令解锁）

D4 的层级（DEK→KEK→内容密钥）+ 本章补一条**可选口令解锁**：若用户开启"应用口令保护"，KEK 不只被 DEK 封装，还多一层 Argon2id 口令派生的封装（双封装，任一可解，见下）。

```
                          ┌─────────────────────────────────────────┐
配对一次 (S3)             │  传输链（secsync 用，与 at-rest 分离 I4） │
  X25519 ECDH ───────────┼─► Group Key (Gk)                          │
                          │     per-doc  = HKDF(Gk, "doc:"||docId)    │  ← secsync snapshot/update 加密
                          │     per-blob = HKDF(Gk, "blob:"||blobId)  │  ← blob 密文（D3）
                          └─────────────────────────────────────────┘
                          ┌─────────────────────────────────────────┐
本地 at-rest 链           │                                          │
  OS keychain ─► DEK ─────┤ DEK = 256-bit 随机，存 keychain          │
  (设备根密钥)            │   ▼ AEAD-unwrap                          │
                          │ KEK = 256-bit 随机 per-install           │  存 keys/kek.enc（被 DEK 封装）
                          │   ▼ HKDF                                  │
                          │ db_key   = HKDF(KEK, "sqlcipher")         │  → SQLCipher PRAGMA key
                          │ blob_key(b)= HKDF(KEK, "blobcache:"||id)  │  → blobs/<id>.enc 缓存加密
                          └─────────────────────────────────────────┘
```

> **注意 Gk 与 KEK 的边界**：上图传输链的 `per-blob = HKDF(Gk, ...)` 是**上传给 relay 的密文**用的密钥（D3，全组共享、可解密同步）；本地链的 `blob_key(b) = HKDF(KEK, ...)` 是**本机缓存文件 `blobs/<id>.enc`** 用的密钥（per-install、不出本机）。同一张图在"传输态"和"本地缓存态"用**不同密钥**加密——这正是 I4 职责分离的体现，也意味着换机后本地缓存作废（重下即可，blob 不可变、content-addressed，重下幂等）。

**DEK 的 keychain 托管**：
- macOS：Security framework，`kSecClassGenericPassword`，`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`（仅本机、仅解锁后可读，不随 iCloud Keychain 同步——根密钥绝不上云）。Rust 用 `security-framework` crate 或 `keyring` crate。
- Windows：DPAPI（`CryptProtectData`，绑当前用户登录态）封装 DEK 存本地文件；或 Credential Manager（`keyring` crate 统一抽象，底层走 Windows Credential Manager）。**优先 `keyring` crate 统一两平台 API**，降低自研。

**KEK 的双封装（口令可选）**：

```rust
// keys/kek.enc 的内容结构（versioned）
struct KekFile {
    version: u8,
    // 封装 1：DEK 直接封装（默认存在，无感解锁）
    wrap_by_dek: AeadBlob,           // AEAD_seal(DEK, KEK)
    // 封装 2：可选——口令派生密钥封装（用户开了"应用口令"才有）
    wrap_by_pw: Option<PwWrap>,
}
struct PwWrap {
    argon2_salt: [u8; 16],
    argon2_params: Argon2Params,     // m=64 MiB, t=3, p=1（OWASP 区间，桌面可承受）
    blob: AeadBlob,                  // AEAD_seal(HKDF(argon2id(pw, salt), "kek-wrap"), KEK)
}
```

**解锁流程（`unlock()`，D4 约束的 `KeyHierarchy`）**：

```rust
trait KeyHierarchy {
    fn unlock(&mut self, password: Option<&str>) -> Result<()>;
    fn db_key(&self) -> Zeroizing<[u8; 32]>;          // 喂 SQLCipher
    fn per_doc_key(&self, doc_id: &str) -> Zeroizing<[u8; 32]>;   // at-rest doc 段（注1）
    fn blob_cache_key(&self, blob_id: &str) -> Zeroizing<[u8; 32]>;
    // 传输 group key 与本地 KEK 走两套生命周期（D4）：
    fn group_key(&self) -> Zeroizing<[u8; 32]>;       // 仅交给 SyncProvider（S4）
    fn rotate_kek(&mut self) -> Result<()>;           // 重封装 db_key/blob，独立轮换（D4）
}
// unlock 实现：
//   1. 读 keys/kek.enc
//   2. 默认：从 keychain 取 DEK → AEAD_open(wrap_by_dek) → KEK
//      若 keychain 无 DEK（首启/被清）→ 若有 password 走 wrap_by_pw 解；否则要求重配对(I3)
//   3. KEK 在内存（Zeroizing 包裹，drop 即抹）；派生 db_key 开 SQLCipher
```

> **注1**：`per_doc_key` 用于 `doc_updates.ciphertext` 的本地段加密。务实选择：**本地 doc 段加密直接复用 SQLCipher 整库加密**，则 `doc_updates.ciphertext` 字段**可不再单独 AEAD**（整库已密）——少一层。但**保留 per-doc 字段级 AEAD** 的价值是：导出/迁移单条便签时能携密文走（§6）。决策：**默认整库加密即可，`doc_updates` 存"已是 secsync 加密格式的 update"**——即 webview 给 Rust 的就是 secsync 产出的密文段，本地再被 SQLCipher 包一层。这样 at-rest 与 in-transit 复用同一密文，零额外字段加密代码（单人开发者最省）。`per_doc_key` 接口保留给"导出需要脱离 SQLCipher 库时"的备用路径。

**Argon2id 参数**：`m=65536 KiB (64 MiB), t=3, p=1`，`argon2` crate（`Argon2id` 变体）。仅在"用户设了应用口令"时用于解 KEK 的第二封装；**不**用于派生 group key（那是 X25519 ECDH，S3）。

**恢复矩阵（D4 已定，这里落地）**：

| 丢失 | 后果 | 恢复 |
|---|---|---|
| keychain DEK 被清 | 默认无感解锁失效 | 若设过口令 → 口令解 KEK；否则本地库不可解 → **重配对**重拉云端密文（I3） |
| `kek.enc` 损坏/丢 | 本地库不可解 | 重配对重建（I3） |
| 忘记应用口令 | 仅当 DEK 也丢时致命 | DEK 在 → 仍能无感解锁并重设口令；DEK 也丢 → 重配对 |
| Gk 丢 | 不能同步 | 重配对（与 at-rest 无关，I4） |

---

### 5. 全文搜索（明文 FTS 索引 vs 加密下搜索的权衡）

**核心权衡**：

| 方案 | 搜索能力 | at-rest 暴露面 | 复杂度 | 决策 |
|---|---|---|---|---|
| **A. SQLCipher 库内明文 FTS5**（选） | 完整（前缀/短语/排序/高亮） | 倒排索引在**已被 SQLCipher 整库加密**的库内，磁盘上仍是密文 | 低（FTS5 内置） | ✅ **采用** |
| B. 加密倒排索引（searchable encryption / 盲化 token） | 受限（只等值/前缀，无短语/排序），易泄漏频率 | 更小（理论） | 高（自研密码学，单人养不起；I 类风险） | ❌ |
| C. 不建索引，搜索时全量解密扫描 | 完整但慢 | 无额外索引 | 低 | ❌（便签多了卡） |

**为什么 A 安全且够用**：FTS5 倒排索引落在 `store.db` 内，而 `store.db` 整库被 SQLCipher 用 `db_key` 加密。**磁盘上不存在明文倒排索引**——明文 token 只在"库已解锁、进程内存中"存在，与正文本身的暴露面**相同**（搜索不新增暴露面）。方案 B 的"加密搜索"只在"想让搜索服务端不可信"时才需要，本项目搜索**纯本地**，没有不可信搜索方，B 是过度设计（违反"单人开发者务实"）。

**FTS 同步写入路径**（与 §2 投影、§3 落盘解耦，debounced）：

```
webview: doc 内容变化（debounce 800ms）
  → 从 Tiptap/Y.Doc 提取纯文本 plainBody + title
  → invoke('index_fts', { noteId, title, plainBody })   ── IPC
  → Rust:  DELETE FROM note_fts WHERE note_id=?;          -- contentless 表先删后插
           INSERT INTO note_fts(note_id, title, body) VALUES(...);
           UPDATE note_index SET title=?, preview=substr(plainBody,0,N), updated_at=now;
```

**搜索查询**：

```sql
SELECT ni.note_id, ni.title, snippet(note_fts, 2, '[', ']', '…', 12) AS hit
FROM note_fts
JOIN note_index ni ON ni.note_id = note_fts.note_id
WHERE note_fts MATCH ?              -- 用户查询（已转义/加 * 前缀匹配）
  AND ni.tombstone = 0
ORDER BY rank
LIMIT 50;
```

- `tokenize='unicode61 remove_diacritics 2'`：覆盖拉丁+变音符；**CJK 注意**——unicode61 对中文按字符切分（每个汉字一个 token），可用但召回偏宽。**默认接受**（单人 app，主用户 i18n 但便签多为短文）；若日后中文召回不佳，升级到 ICU tokenizer（`fts5-icu`，需 native 依赖，列 openIssue）。
- 搜索只读 index/fts，**不打开任何 note doc**（D2 懒加载一致）。

---

### 6. 备份 / 导出 / 数据迁移

#### 6.1 加密导出（整库备份，`.snbk`）

用途：换机、防本地损坏的冷备。**保持密文形态，不解密**。

```
导出 .snbk：
  1. SQLCipher: PRAGMA wal_checkpoint(TRUNCATE);  -- 合 WAL
  2. 拷贝 store.db（仍是 SQLCipher 密文）
  3. 打包：snbk = { version, store.db(密文), blobs/*.enc(密文),
                    kek.enc(被 DEK 封装) }  → 单 zip/tar
  4. 关键：导入到新机时，kek.enc 里的 wrap_by_dek 用的是**旧机 DEK**（在旧机 keychain，不导出）
     → 所以 .snbk 必须用**口令封装路径**才能跨机：
        导出时强制要求/已设应用口令 → wrap_by_pw 在场 → 新机用口令解 KEK → 解库。
     → 若用户无口令：.snbk 只能在同一台机（DEK 还在）恢复，UI 须明确警告。
```

> **设计取舍**：`.snbk` 是"密文搬运"，relay 之外的第二条真值通道（配合 I3 的"云端密文"双保险）。它**不需要**解密整库——直接搬 SQLCipher 密文 + per-blob 密文，导入即解锁。跨机依赖应用口令（因 DEK 不出 keychain），这条在导出 UI 必须讲清。

#### 6.2 明文 Markdown 导出（人读 / 迁出生态）

用途：用户要把便签搬去别处、或人工归档。**解密 → 渲染成 Markdown**。

```
导出 .md（单条或全部）：
  webview 端做（因为它持有活 Y.Doc + Tiptap schema）：
    1. 对每个 note：load_doc → 重建 Y.Doc → ProseMirror JSON
    2. ProseMirror JSON → Markdown（prosemirror-markdown serializer + 自定义勾选框/清单规则）
    3. 图片：stickynote-blob://<id> → 从 blobs/<id>.enc 解密 → 写出明文 PNG 到 export/assets/
            md 内引用相对路径 ./assets/<id>.png
    4. 文件名：<title 或 note_id>.md（title 去非法字符；空标题用 note_id）
  布局：
    export/
      2026-06-19-购物清单.md
      assets/<blobId>.png
      ...
```

- 这是**唯一**会产出明文图片到磁盘的路径（§1 的 I2 例外），但它是**用户显式触发的导出动作**、落在用户选定目录、且 UI 明确告知"导出为明文"。导出完成后 `export/` 不自动清，由用户管理（区别于 `.snbk` 的临时性）。
- 勾选框 → `- [ ]` / `- [x]`；标题 → `#`；清单 → `-` / `1.`（Tiptap 标准节点到 Markdown 的直映射）。

#### 6.3 schema 迁移

```rust
// 启动时，解锁后、业务读写前：
fn migrate(db: &Connection) -> Result<()> {
    let cur: i64 = get_meta_int(db, "schema_version").unwrap_or(0);
    for v in (cur + 1)..=LATEST_SCHEMA {
        db.execute_batch(MIGRATIONS[v])?;   // 每步一个事务，幂等
        set_meta_int(db, "schema_version", v)?;
    }
    Ok(())
}
```

- 迁移脚本顺序、单调、每步事务包裹；失败回滚到上一版本，不留半残状态。
- **doc_updates 的内容（Yjs 字节）天然向后兼容**（Yjs update 格式稳定，旧字节新版 Yjs 能 apply），迁移只动 SQL 结构，不碰密文字节（I1）——这是 D1 选 Yjs + "Rust 不解析"带来的迁移红利。
- 跨**应用版本**的 Yjs schema 演进（如新增 block 类型）由编辑器章的 ProseMirror schema 兼容处理，存储层不感知。

---

### 7. Rust 端模块骨架（store crate）

```
src-tauri/src/store/
├─ mod.rs            // StoreHandle：对外 Tauri command 入口
├─ keys.rs           // KeyHierarchy 实现（keychain + Argon2id + HKDF + Zeroizing）
├─ db.rs             // SQLCipher 连接（PRAGMA key）、迁移、投影刷新
├─ doc_store.rs      // persist_update / load_doc / compaction（纯字节，I1）
├─ blob_cache.rs     // blobs/<id>.enc 读写（per-blob blob_cache_key）
├─ fts.rs            // index_fts / search
└─ export.rs         // .snbk 加密导出 / 调度 md 导出（md 实际渲染在 webview）
```

对外 Tauri commands（webview 经 `invoke` 调）：

```rust
#[tauri::command] fn unlock(password: Option<String>) -> Result<DeviceInfo>;
#[tauri::command] fn persist_update(doc_id: String, update: Vec<u8>, byte_len: u32) -> Result<()>;
#[tauri::command] fn load_doc(doc_id: String) -> Result<Vec<Vec<u8>>>;   // 段密文已解密成 Yjs 字节
#[tauri::command] fn refresh_index_projection(rows: Vec<NoteIndexRow>) -> Result<()>; // index doc 投影
#[tauri::command] fn index_fts(note_id: String, title: String, body: String) -> Result<()>;
#[tauri::command] fn search(query: String, limit: u32) -> Result<Vec<SearchHit>>;
#[tauri::command] fn put_blob_cache(blob_id: String, ciphertext: Vec<u8>) -> Result<()>;
#[tauri::command] fn get_blob_plain(blob_id: String) -> Result<Vec<u8>>; // 解密供 stickynote-blob:// handler
#[tauri::command] fn export_snbk(dest: String, password: Option<String>) -> Result<()>;
```

> `get_blob_plain` 的返回**只喂给 §1 的 `stickynote-blob://` 协议 handler**（D3 约束），**绝不**让 webview 把它写回磁盘明文（I2）。协议 handler 在 Rust 端直接把解密字节作为 HTTP response body 喂 `<img>`，明文不落盘。

---

### 8. 自洽性回查（对照宪法条款）

| 宪法条款 | 本章如何满足 |
|---|---|
| 1. CRDT=Yjs，Rust 不解析字节 | I1；`doc_updates` 存密文段，compaction 的字节合并在 webview worker（§3） |
| 2. 每便签独立 doc + index doc | `doc_updates.doc_id` 一行一 doc；`note_index`/`tags` 是 index doc 的 SQL 投影（§2） |
| 3. 图片=加密 blob+引用 | `blobs` 表存元数据，本体在 `blobs/<id>.enc`，不进库；`get_blob_plain` 只喂协议 handler（§7） |
| 4. 密钥两层、同源分离、HKDF 派生 | §4 DEK→KEK→内容密钥；Gk 与 KEK 分链；I4 |
| 5. 单 SQLite(SQLCipher) 存 Yjs 字节+index+blob 元数据；blob 缓存单独加密不进库 | §1/§2/§4 |
| 6. tag 多对多优先、folder 单层 | `tags.is_folder` 单层标记，`note_tags` 多对多（§2） |
| 8. 不照搬 LWW，并发走 CRDT | 本地只持久化/回灌字节，合并由 Yjs CRDT 在 webview 完成（§3） |
| 9. relay 见元数据是已知威胁面 | 本章不向 relay 暴露任何东西；标题/tag 明文仅在已加密库内（§2/§5） |

---

### 依赖与影响的其它章节（crossRefs）

- **00-decisions.md**：本章是 D1/D2/D3/D4/S1/S2/S5 的落地，任何冲突以决策文档为准。
- **加密章（待写，约 05-crypto）**：本章的 `KeyHierarchy`（§4）与该章共享——若该章已定义 `KeyHierarchy`，本章 §4 应改为引用而非重定义。HKDF info 字符串约定（`"doc:"||id` / `"blobcache:"||id` / `"sqlcipher"`）需与加密章统一为单一常量表。
- **同步章 / SyncProvider（S4，待写，约 04-sync）**：`docs_meta.last_synced_clock` 是 provider 的不透明游标，本章只存不解释；`group_key()`（§4）只交给 provider；secsync 产出的密文段就是 `doc_updates.ciphertext`（§4 注1）。
- **编辑器章（待写，约 03-editor）**：ProseMirror→Markdown serializer（§6.2）、纯文本提取喂 FTS（§5）、`Y.Doc` 重建绑定（§3）都在该章侧。
- **附件/blob 与 relay 章（D3，待写）**：blob 上传/下载/TTL keepalive/引用计数在该章；本章只管本地缓存与元数据镜像。
- **构建章（待写，约 07-build）**：**SQLCipher 必须在 Windows MSVC/cargo-xwin 目标验证链接通过 + crt-static 自包含**（S5/构建章已挂账）；`keyring`/`argon2`/`zeroize` crates 的跨平台编译也在该章验证。

### 遗留待决问题（openIssues）

1. **SQLCipher × cargo-xwin 交叉编译未验证**（S5 风险项继承）：`rusqlite` 的 `bundled-sqlcipher` feature 在 MSVC via cargo-xwin 目标上能否 crt-static 静态链接、OpenSSL 依赖如何处理（SQLCipher 默认依赖 OpenSSL/CommonCrypto），必须在真实 Windows 目标实测。备选：`sqlcipher` 换 SQLite + 应用层字段加密（但失去"整库一刀切"的简洁，且与 §4 注1 的复用方案冲突）。**这是本章最大未验证假设**。
2. **§4 注1 的密文复用决策需加密章确认**：默认让 `doc_updates.ciphertext` 直接存 secsync 密文（再被 SQLCipher 包一层），省掉 per-doc 字段级 AEAD。但这把 at-rest 段格式与 secsync 密文格式耦合——若日后换 SyncProvider（S4），本地已存的段格式可能需迁移。需与同步章/加密章共同拍板：本地段是否应独立用 `per_doc_key` 再封一层以解耦同步格式。**保守建议**：本地段独立 `per_doc_key` 封装（多一层、解耦干净），仅当性能 profiling 证明这层开销显著才回退到复用。
3. **CJK 全文搜索召回**：unicode61 对中文逐字切分召回偏宽、无分词。是否引入 `fts5-icu`（native 依赖、增构建复杂度）待用户实际中文便签量与搜索体验反馈后决定（§5）。
4. **compaction 触发跑在 webview worker 是否影响编辑流畅度**：大 doc 的 `mergeUpdates`/full-state 重算可能阻塞 JS。需 profiling；必要时移到独立 Web Worker 或拆分 update 区间增量压实（§3.1）。
5. **`note_index`/`tags` 投影与 index doc 真值的一致性**：投影是单向刷新（CRDT→SQL），但若投影刷新失败而 doc 已更新，会短暂不一致。需定义"投影版本号"对账机制（用 index doc 的 state vector 摘要作 watermark），启动时校验、不一致则全量重投影。当前骨架未含此对账逻辑。
6. **blob GC 与 `refcount_hint` 的权威性**：`refcount_hint` 标注为"非权威"（webview CRDT 算后回写），实际 GC（删 `blobs/<id>.enc` 与 relay keepalive）的判定边界由 D3/relay 章定义，本章仅存镜像。GC 误删保护（保守晚删）的具体阈值待 relay 章统一。
