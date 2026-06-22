## 数据模型与 CRDT schema

> 本章承接 `00-decisions.md` 的全部全局决策（D1–D4 / S1–S5），定义 stickynote 的核心实体、便签的 Yjs 文档结构（`Y.XmlFragment` ↔ Tiptap 映射）、index doc schema、note 唯一 ID 与索引维护、附件数据模型，并给出富文本 CRDT 三模型对比与本项目落地细节。
>
> 宪法红线（本章逐条遵守）：
> 1. CRDT = Yjs，活在 webview；Rust 只存不透明 update 字节，**永不解析 CRDT 结构**。（D1）
> 2. 每条便签 = 一个独立 Yjs doc（Document ID = UUIDv7）；另有一个 index doc 管清单元数据，**正文不进 index doc**。（D2/S1）
> 3. 图片/附件 = content-addressed 加密 blob，doc 内只存 `stickynote-blob://<blobId>` 引用。（D3）
> 4. 组织模型 = tag 多对多优先，folder 作单层"特殊 tag"，**不做嵌套树**。（S2）

---

### 0. 数据分层总览

数据分三层，每层的"真值源"与"是否进 CRDT"必须分清，否则会出现"在 SQLite 里手改一个字段、CRDT 一同步又被覆盖"这类经典 bug。

| 层 | 真值源 | 是否 CRDT | 是否 E2EE 同步 | 落地形态 |
|---|---|---|---|---|
| **note 正文** | webview 内的 `Y.Doc`（每便签一个） | 是（Yjs `Y.XmlFragment`） | 是（secsync per-doc 流） | SQLite `docs` 行存 update 字节 |
| **便签清单元数据** | webview 内的 index `Y.Doc`（全局一个） | 是（Yjs `Y.Map` 等） | 是（secsync 独立流） | SQLite `docs` 行（kind=`index`） |
| **附件二进制** | content-addressed 加密 blob | 否（不可变，只引用进 CRDT） | 是（relay blob 暂存，只见密文） | 本地明文缓存（per-blob key 加密）+ relay 暂存 |
| **本地纯派生态** | 由上面三层计算得出 | 否 | 否（不同步） | SQLite 物化视图/缓存表，可随时重建 |

> 关键原则：**凡是要在多设备间收敛的事实都进某个 Yjs doc；凡是能从 Yjs doc 计算出来的（如全文搜索索引、tag 计数、note 列表排序结果）都是本地派生态**，存在 SQLite 里只为查询性能，丢了能重建，不参与同步。

ASCII 拓扑：

```
                         ┌──────────────────────────────────────────┐
   webview (真值源)       │  index Y.Doc (1 个)                        │
                         │   ├ notes:   Y.Map<noteId, NoteMeta>      │  ← 清单元数据/排序/置顶/窗口
                         │   ├ tags:    Y.Map<tagId, TagMeta>        │  ← tag 定义 (含 folder 特殊 tag)
                         │   └ noteTags:Y.Map<noteId, Y.Array<tagId>>│  ← 多对多关联
                         └──────────────┬───────────────────────────┘
                                        │ (note 列表/标题摘要, 正文不在此)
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
   ┌─────────────────────────────┐
   │ blob (content-addressed)    │  本地明文缓存(加密) + relay 密文暂存
   │ blobId = hash(ciphertext)   │  不进 CRDT, 不可变, 天然去重
   └─────────────────────────────┘

   Rust 端: 只见上面所有 Y.Doc 的不透明 update 字节 → at-rest 加密 → SQLite
            只见 blob 密文 → 本地缓存 / 转发 relay。永不解析 CRDT 结构。
```

---

### 1. 核心实体与关系

下面是**逻辑实体模型**（ER 关系），随后给出它们各自落在哪一层（CRDT 字段 / SQLite 派生表）。注意：实体≠表。多数实体活在 Yjs doc 里，SQLite 只是它们的加密落盘与查询索引。

```
Workspace (隐式, 单一)
   │ 1
   │
   ├──* Device ────────── 每设备 ED25519 身份 (S3), 进 group 名册
   │
   ├──1 IndexDoc ───────── 全局清单元数据 (Yjs)
   │       │
   │       ├──* Note (NoteMeta 在 index, 正文在独立 note doc)
   │       │      │ *      *
   │       │      └────────── Tag   (多对多, noteTags 关联)
   │       │      │ 1      *
   │       │      └────────── Attachment (引用, src=blob://)
   │       │
   │       └──* Tag (含 folder=单层特殊 tag, S2)
   │
   └──* Blob (content-addressed, 被 Attachment 引用, 跨 note 去重)
```

实体定义（TypeScript interface — 这是**逻辑模型**，下文再给 CRDT 内的实际 `Y.*` 表示）：

```ts
// ---- Workspace：单人单工作区，隐式存在，无独立表。仅记录 schema 版本与 group 元信息 ----
interface Workspace {
  schemaVersion: number;        // 迁移用
  groupId: string;              // 一次配对产生的 group 标识 (对 relay 可见, 不含明文)
  createdAt: number;            // epoch ms
}

// ---- Device：参与同步的一台设备 (S3) ----
interface Device {
  deviceId: string;             // 随机, 对 relay 可见
  ed25519PublicKey: string;     // base64; secsync 签名身份, 进 group 名册
  name: string;                 // 用户可读名 (如 "Wei 的 MacBook"), 仅本地/名册内, E2EE
  addedAt: number;
  addedBySig: string;           // 现有设备对该成员加入的 ED25519 签名 (名册权威不靠 relay, S3)
  revoked: boolean;             // 撤销标记 (墓碑, 不真删)
}

// ---- Note：一条便签。元数据在 index doc 的 NoteMeta；正文是独立 note doc ----
interface NoteMeta {
  id: string;                   // UUIDv7, 同时是 note doc 的 Document ID (S1) 与 SQLite 主键
  titleSummary: string;         // 标题/首行摘要 (用于清单渲染, 不是正文真值, 由正文派生回写)
  createdAt: number;            // epoch ms (UUIDv7 前缀也含, 这里冗余存便于查询)
  updatedAt: number;            // 最近编辑 (CRDT 收敛后由编辑侧写, max 合并见 §3)
  pinned: boolean;
  color: NoteColor;             // 便利贴颜色
  window: NoteWindow | null;    // 桌面便利贴小窗位置/尺寸 (null = 未作为独立小窗打开)
  trashedAt: number | null;     // 软删除墓碑时间 (null = 活跃)
  sortKey: string;              // 手动排序用的 fractional-index 字符串 (见 §3.3)
}

type NoteColor =
  | 'yellow' | 'pink' | 'green' | 'blue' | 'purple' | 'gray' | 'white';

interface NoteWindow {
  x: number; y: number; w: number; h: number;
  display?: string;             // 多显示器: 显示器标识 (可空)
  collapsed?: boolean;          // 便利贴折叠为标题条
}

// ---- Tag：标签 (S2)。folder 是 kind='folder' 的特殊 tag, 单层互斥 ----
interface TagMeta {
  id: string;                   // 随机短 id
  name: string;                 // E2EE
  kind: 'tag' | 'folder';       // folder = 单层、对 note 互斥的特殊 tag
  color?: NoteColor;
  createdAt: number;
  deletedAt: number | null;     // 墓碑
}

// ---- Attachment：便签内的附件引用 (不是 blob 本身) ----
//   附件 *不* 单独建 CRDT 节点; 它就是 note doc 内 ProseMirror image/file node 的 attrs。
//   下面 interface 描述这些 attrs 的形状 (见 §2.4)。
interface AttachmentRef {
  blobId: string;               // = hash(ciphertext) (D3)
  mime: string;                 // 'image/png' | 'image/jpeg' | 'application/pdf' ...
  size: number;                 // 密文前的明文字节数 (UI 显示用)
  width?: number;               // 图片像素宽 (布局占位, 避免加载抖动)
  height?: number;
  name?: string;                // 原始文件名 (非图片附件显示用)
  keyCtx: string;               // per-blob key 派生上下文 (HKDF info), 见 §2.4 与 D4
}

// ---- Blob：content-addressed 二进制 (跨 note 去重, 不可变) ----
//   不进 CRDT。本地有 SQLite blobs 表 (元数据) + 加密缓存文件; relay 有密文暂存。
interface BlobRecord {
  blobId: string;               // = hash(ciphertext)
  mime: string;
  size: number;                 // 明文字节
  localPathEnc: string | null;  // 本地加密缓存文件路径 (null = 仅在 relay)
  uploaded: boolean;            // 是否已上传 relay
  ttlAt: number | null;         // relay 暂存过期时间 (keepalive 续期)
  refcountHint: number;         // 本地估算的引用数 (真权威 = 扫 CRDT, 见 §2.4 GC)
}
```

实体到层的落点速查：

| 实体 | 落点 | 同步？ |
|---|---|---|
| `Workspace` | SQLite `meta` 表（单行） | 否（本地配置，配对时建立） |
| `Device` | index doc `devices: Y.Map` + 本地 `meta` | 是（名册需多设备一致） |
| `NoteMeta` | index doc `notes: Y.Map<id, Y.Map>` | 是 |
| note 正文 | 独立 note doc `content: Y.XmlFragment` | 是 |
| `TagMeta` / 关联 | index doc `tags` / `noteTags` | 是 |
| `AttachmentRef` | note doc 内 PM image/file node attrs | 是（随正文 update） |
| `BlobRecord` | SQLite `blobs` 表 + relay 暂存 | blob 二进制走 relay；元数据本地派生 |

---

### 2. CRDT 文档结构

#### 2.1 每便签一个 note doc（D2/S1）

每条便签是一个独立 `Y.Doc`，其 **Document ID = 该便签的 UUIDv7**（S1）。doc 内只放一个顶级共享类型：

```ts
// note doc 的构造 (webview 内)
const ydoc = new Y.Doc({ guid: noteId /* UUIDv7 */ });
const fragment = ydoc.getXmlFragment('content');   // 固定 key "content"
// fragment 即 Tiptap/ProseMirror 文档树的根, 由 y-prosemirror 绑定
```

约定：

- 顶级 key **固定为 `"content"`**（`y-prosemirror` 的默认绑定 key），全项目不变，便于 provider 与 Rust 端无歧义识别。
- note doc **不**在内部存 NoteMeta（title/color/pinned 等）——这些全在 index doc。理由：清单渲染要在"不打开/不解密正文"的前提下完成（D2 懒加载刚需），元数据必须独立于正文 doc。
- `updatedAt` 的真值在 NoteMeta（index doc），但由编辑 note doc 的那次操作**同事务回写** index（见 §3.2 一致性）。

#### 2.2 `Y.XmlFragment` ↔ Tiptap 节点映射

`y-prosemirror` 把 ProseMirror 文档双向映射到 `Y.XmlFragment`：每个 PM block/inline 节点 → 一个 `Y.XmlElement`（`nodeName` = PM node type），文本 → `Y.XmlText`，PM marks → `Y.XmlText` 上的 formatting attributes，PM node attrs → `Y.XmlElement` 的 attributes。我们**不手写这个映射**（`y-prosemirror` 全自动），但必须锁定 Tiptap schema，使两端节点名一致、可演进。

本项目锁定的 Tiptap schema 节点集（对标 Apple Notes 的富文本能力）：

| Tiptap / PM node | `nodeName`（XmlElement） | 子结构 | 备注 |
|---|---|---|---|
| `doc`（根） | —（即 `content` fragment 本身） | block+ | fragment 根，不是 element |
| `heading` | `heading` | inline* | attrs: `level: 1\|2\|3` |
| `paragraph` | `paragraph` | inline* | 默认 block |
| `bulletList` | `bulletList` | `listItem+` | |
| `orderedList` | `orderedList` | `listItem+` | attrs: `start` |
| `listItem` | `listItem` | `paragraph block*` | |
| `taskList` | `taskList` | `taskItem+` | 勾选清单（Tiptap `@tiptap/extension-task-list`） |
| `taskItem` | `taskItem` | `paragraph block*` | attrs: `checked: boolean` ← 勾选框状态 |
| `image` | `image` | —（atom） | attrs 见 §2.4（`src = stickynote-blob://...`） |
| `file`（自定 atom） | `file` | —（atom） | 非图片附件（PDF 等），attrs 同 image 家族 |
| `codeBlock` | `codeBlock` | text* | attrs: `language?`；可选，但纳入 schema 防漏 |
| `horizontalRule` | `horizontalRule` | —（atom） | 可选 |
| `text` | —（`Y.XmlText`） | — | 文本叶子 |

inline marks（落在 `Y.XmlText` 的 formatting attributes 上，由 `y-prosemirror` 管理）：

| Tiptap mark | formatting key | 备注 |
|---|---|---|
| `bold` | `bold` | |
| `italic` | `italic` | |
| `underline` | `underline` | |
| `strike` | `strike` | |
| `code` | `code` | 行内代码 |
| `link` | `link`（attrs: `href`） | href 是明文 URL，**随正文 E2EE**，relay 不见 |
| `highlight` | `highlight`（attrs: `color?`） | 可选高亮 |

> 重要正确性事实（来自 D1 / Peritext 背景）：**marks 的并发合并由 `y-prosemirror` + Yjs 的 `Y.XmlText` formatting attribute 模型处理**，不是我们手搓。Peritext 论文指出的"并发加粗 `The fox` / `fox jumped` 让 `fox` 丢失加粗"问题，在 Yjs+ProseMirror 成熟绑定里已工程化覆盖——这正是 D1 不选裸 Peritext、不选 Automerge+自搓 block 的核心理由。本章不重新设计 mark 合并语义，只锁定 schema 节点名集合，保证两端与未来迁移一致。

一个便签正文在 `Y.XmlFragment` 里的形状（伪 XML，便于理解 `y-prosemirror` 产出）：

```xml
<!-- ydoc.getXmlFragment('content') 的内容 -->
<heading level="1">买菜清单</heading>
<paragraph>这周要买的：</paragraph>
<taskList>
  <taskItem checked="true"><paragraph>鸡蛋</paragraph></taskItem>
  <taskItem checked="false"><paragraph>牛奶</paragraph></taskItem>
</taskList>
<image src="stickynote-blob://b7c3...e1" mime="image/png" w="800" h="600"
       keyCtx="blob:b7c3...e1"/>
<paragraph>备注 <text bold="true">重要</text>：周日前买完</paragraph>
```

#### 2.3 元数据放哪：title/created/updated/pinned/folder/color → index doc，不进 note doc

明确拍板（呼应 D2）：

| 元数据 | 位置 | 理由 |
|---|---|---|
| `title` / 首行摘要 | index doc `NoteMeta.titleSummary` | 清单要在不解密正文时渲染 |
| `createdAt` | index doc（UUIDv7 前缀冗余携带） | 排序/分页，懒加载下需在 index 可得 |
| `updatedAt` | index doc `NoteMeta.updatedAt` | 同上；编辑正文时同事务回写 |
| `pinned` / `color` / `window` | index doc `NoteMeta` | 清单/小窗渲染所需，与正文解耦 |
| folder / tag | index doc `tags` + `noteTags`（S2） | 组织关系是清单级，不属正文 |
| 正文（heading/list/image/text…） | **note doc `content`** | 唯一进 note doc 的东西 |

> `title` 的"真值"在哪？折中：**标题/首行是从正文派生的展示摘要**，存进 index 是为了懒加载下能渲染清单。编辑正文导致首行变化时，编辑侧在同一次本地事务里把新的 `titleSummary` 写回 index doc。它不是独立可编辑字段（用户不在清单里改标题，而是改正文首行），所以"派生 + 回写"不会产生双真值冲突。

#### 2.4 index doc 的 CRDT schema（Yjs 实际类型）

index doc 是一个固定/派生稳定 Document ID 的 `Y.Doc`（S1：`HKDF(Gk,"index")` 稳定串）。内部用 `Y.Map` 套 `Y.Map`，**不用普通 JS 对象**（普通对象整体替换会破坏并发合并；嵌套 `Y.Map` 才能做字段级 CRDT 合并）。

```ts
// index ydoc 的顶级共享类型 (webview)
const idx = new Y.Doc({ guid: indexDocId });

const notes    = idx.getMap<Y.Map<unknown>>('notes');     // noteId -> Y.Map(NoteMeta 字段)
const tags     = idx.getMap<Y.Map<unknown>>('tags');      // tagId  -> Y.Map(TagMeta 字段)
const noteTags = idx.getMap<Y.Array<string>>('noteTags'); // noteId -> Y.Array<tagId>
const devices  = idx.getMap<Y.Map<unknown>>('devices');   // deviceId -> Y.Map(Device 字段)
const meta     = idx.getMap<unknown>('meta');             // schemaVersion 等单值
```

各子结构的字段约定（每个 NoteMeta/TagMeta 是一个 `Y.Map`，字段级并发合并）：

```ts
// notes.get(noteId): Y.Map  —— 字段:
//   titleSummary: string
//   createdAt:    number     (写入后不变)
//   updatedAt:    number     (并发取 max, 见 §3.2)
//   pinned:       boolean
//   color:        NoteColor
//   window:       { x,y,w,h, display?, collapsed? } | null   (整体替换, 见 §3.3)
//   trashedAt:    number | null   (软删墓碑)
//   sortKey:      string     (fractional-index)

// tags.get(tagId): Y.Map  —— 字段: name, kind('tag'|'folder'), color?, createdAt, deletedAt|null

// noteTags.get(noteId): Y.Array<tagId>   —— 多对多关联 (S2)
//   并发加同 tag 幂等(去重在读侧), 加不同 tag 取并集(Y.Array 天然), 删用 §3.4 墓碑或直接移除
```

并发语义（S2 + §3 详述）：

- **新建 note**：`notes.set(id, meta)` —— 并发新建不同 id 不冲突。
- **删除 note**：设 `trashedAt`（墓碑），**不** `notes.delete(id)`。理由：直接 delete 在并发"一边删一边编辑"时会让编辑方的 update 找不到归属；墓碑保留可追溯、可恢复，符合 D2"软删除墓碑"。真正物化删除（清 note doc + blob GC）由本地后台在墓碑足够老（如 30 天）后做，且只删本地、relay 让其 TTL 自然过期。
- **打标**：`noteTags.get(noteId).push(tagId)`；读侧去重。删 tag 关联：从 `Y.Array` 移除该项（Yjs Array 删除是 CRDT 安全的）。
- **folder 互斥**：folder 是 `kind='folder'` 的 tag；UI 约束"一个 note 至多属一个 folder"，但**互斥不在 CRDT 层强制**（CRDT 不做约束求解）。并发把同一 note 放进两个 folder 时，合并后会出现两个 folder 关联——读侧按 `createdAt`/`updatedAt` 取"最后一个 folder"展示，多余的下次写入时清理。把约束放在应用读侧而非 CRDT，是单人开发者避免 move-tree/约束 CRDT 复杂度的务实选择（S2 精神）。

---

### 3. note 唯一 ID、索引维护与一致性

#### 3.1 note 唯一 ID（S1）

```ts
// UUIDv7: 48-bit 毫秒时间戳前缀 + 随机尾部; 客户端离线生成
import { uuidv7 } from 'uuidv7';        // 或等价实现
const noteId = uuidv7();                 // e.g. "018f9a2b-...-...."
// 同时是: note doc 的 Document ID(对 relay 可见) + SQLite 主键
```

- 离线可生成 → 多设备并发新建不撞（随机尾部）。
- 时间有序 → 按创建时间排序/分页、SQLite 索引局部性好。
- 不含明文语义 → 满足"relay 可见 ID 但不泄露内容"（D2 威胁模型）。代价：时间前缀泄露"大致创建时刻"，已在 ADR 接受。
- index doc ID 用 `HKDF(Gk,"index")` 派生的稳定串（S1）；blobId 用 `hash(ciphertext)`（D3）。

#### 3.2 便签列表/索引如何维护：index doc（CRDT）+ SQLite 派生缓存

明确分工（这是本章对 D2 的具体落地）：

```
                   清单的【真值】= index Y.Doc (CRDT, 多设备收敛)
                            │
                            │  本地物化 (单向, 可重建)
                            ▼
              SQLite 派生表 note_list_cache  ← 仅供 UI 快速查询/全文搜索
                            │
                            ▼
                         UI 渲染
```

- **真值 = index doc**（CRDT）。所有"有哪些便签、各自标题/置顶/tag/排序"的事实在这里收敛。
- **本地派生 = SQLite `note_list_cache` 表**（非同步）。它是 index doc 的物化视图：每次 index doc 变更（Yjs `observe`）增量更新这张表；丢了可从 index doc 全量重建。它的存在只为：(a) 不必把整个 index doc 常驻内存就能分页/过滤查询；(b) 挂全文搜索（FTS5）索引标题摘要。
- **绝不**反过来：UI 改置顶 → 改的是 index doc（CRDT）→ observe 触发 → 更新 cache。永远 index doc 单向流向 cache，杜绝双真值。

`updatedAt` 并发合并：两台设备并发编辑同一便签，各自写 `NoteMeta.updatedAt`。`Y.Map` 对同 key 并发写是 LWW（最后写者赢）——这里**可接受**，因为 `updatedAt` 只是展示用时间戳，不是数据真值（正文真值由 note doc 的 CRDT 收敛，不丢编辑）。读侧再用 `max(localUpdatedAt, remoteUpdatedAt)` 兜底，保证显示的总是较新时间。

#### 3.3 排序：fractional indexing，避免重排风暴

手动排序/拖拽用 **fractional index 字符串**（如 `fractional-indexing` 库的 base-62 key），存 `NoteMeta.sortKey`：

- 在 A、B 之间插入 → 生成 `key(A) < x < key(B)` 的新字符串，只改被插入项一个字段，不动其它便签 → 并发拖拽产生的 update 极小、互不覆盖。
- 退化（极端并发把两个 key 挤成相同）→ 读侧以 `(sortKey, createdAt, noteId)` 复合排序兜底稳定。

`window`（便利贴位置）整体替换即可（位置是单设备语义、并发少且无需字段级合并）；并发移动同一小窗 → LWW，可接受（位置不是关键数据）。

#### 3.4 删除/墓碑统一约定

| 对象 | 删除方式 | 物化删除时机 |
|---|---|---|
| note | `NoteMeta.trashedAt = now`（墓碑） | 墓碑 >30 天 → 本地清 note doc 行 + 触发 blob GC；relay 让 TTL 过期 |
| tag | `TagMeta.deletedAt = now`（墓碑） | 同步收敛后读侧忽略；本地后台清关联 |
| tag 关联 | 从 `noteTags[noteId]` 移除项（Yjs Array 删除安全） | 立即 |
| device | `Device.revoked = true`（墓碑 + 撤销签名） | 名册保留历史，不真删 |
| blob | 不在 CRDT，靠引用计数 GC（§4.3） | 引用归零 + 宽限期后删 |

> 统一原则：**同步语义里只加不删（墓碑），物化删除是本地后台行为**。这避免"一边删一边改"的并发歧义，也让"回收站/撤销"几乎免费。

---

### 4. 附件数据模型（D3）

#### 4.1 引用进 CRDT，二进制不进 CRDT

便签里的图片/附件 = note doc 内的 ProseMirror `image`/`file` atom node，其 attrs 携带对 blob 的**引用**（不是数据）：

```ts
// ProseMirror image node attrs (随正文 E2EE 同步)
interface ImageNodeAttrs {
  src: string;        // "stickynote-blob://<blobId>"  ← 不是 data-URL
  blobId: string;     // = hash(ciphertext) (D3)
  mime: string;       // 'image/png' ...
  w?: number;         // 像素宽 (布局占位, 避免加载抖动)
  h?: number;
  keyCtx: string;     // per-blob key 派生上下文 (HKDF info), e.g. "blob:<blobId>"
  alt?: string;
}
// 非图片附件用 'file' node, attrs 多一个 name (原始文件名), 少 w/h
```

> `src` 永远是 `stickynote-blob://<blobId>`，**绝不内嵌 base64 / data-URL**（D3 的核心，保住 Yjs "小 op 流"假设）。

#### 4.2 blob 的生成、寻址与加密（落地 D3/D4）

content-addressed 加密 blob 的写入流程（webview 端组织，密码学原语复用 clipsync `crypto.rs` 范式）：

```
本地选图/粘贴
   │ plaintext bytes
   ▼
① 派生 per-blob key:  k_blob = HKDF(Gk, info = "blob" || nonce_or_plaintextHashPrefix)   (D4)
   │
   ▼
② 加密:  ciphertext = XChaCha20-Poly1305-IETF(k_blob, plaintext)                          (与传输层同原语)
   │
   ▼
③ 寻址:  blobId = BLAKE3(ciphertext)   ← 对【密文】hash, 不是明文                          (D3, 防已知图片指纹攻击)
   │
   ▼
④ 本地缓存:  写加密缓存文件 (再套 D4 本地 blob 缓存 key, at-rest) + SQLite blobs 行
   │
   ▼
⑤ 上传 relay:  putBlob(blobId, ciphertext)  经 SyncProvider (S4), 分块续传复用 clipsync stash chunk  (D3)
   │
   ▼
⑥ 引用进 CRDT:  在 note doc 插入 image node, src=stickynote-blob://<blobId>, 同事务
```

> 注意 ③ 对密文 hash 带来一个细节：要让"同一张图去重"，相同明文必须产出相同密文 → per-blob key 派生须**确定性**（基于明文内容 hash 作 HKDF salt/info，而非随机 nonce）。这是 D3"content-addressed 天然去重"与"blobId=hash(密文)"两个目标的交汇点：**`k_blob = HKDF(Gk, "blob:" || BLAKE3(plaintext))`，nonce 也从该 key 确定性派生** → 同图同密文同 blobId，去重成立；不同 group（不同 Gk）下同图密文不同，blobId 不同（隔离正确）。此细节移交加密章最终敲定，本章只锁定"确定性派生 + 密文寻址"的约束。

#### 4.3 blob 读取（webview 渲染）

```
<img src="stickynote-blob://b7c3...e1">
   │ Tauri register_uri_scheme_protocol 拦截
   ▼
Rust handler: 查 SQLite blobs → 命中本地加密缓存? 
   ├ 是: 解密缓存文件 → 返回明文字节给 webview (内存流, 不落明文磁盘)
   └ 否: getBlob(blobId) 经 SyncProvider 从 relay 拉密文 → k_blob 解密 → 写本地缓存 → 返回
```

> 红线（D3）：**解密后的图片只在内存流里喂给 `<img>`，绝不写进任何 webview 可缓存到磁盘的明文路径**。Rust 在此只做"密文⇄明文搬运 + 缓存管理"，仍不解析 CRDT。

#### 4.4 blob 生命周期 / GC（D3 风险缓解）

- **引用计数权威 = 扫 CRDT**：真正"哪些 blobId 仍被引用"通过遍历所有活跃 note doc 的 image/file node 计算（webview 端，离线可做）。`BlobRecord.refcountHint` 只是缓存提示，不作删除依据。
- **本地 GC**：某 blobId 在所有活跃 note doc 中均无引用，且本地无墓碑便签可能恢复它 → 进入待删，宽限期（如 7 天）后删本地缓存。
- **relay GC**：blob 在 relay 设 TTL；客户端周期对"仍被引用的 blobId"发 keepalive 续 TTL；过期由 relay 清。**保守策略：宁可晚删不可错删**（D3）。
- **跨 note 去重**：content-addressed 保证同图多处引用只一份本地缓存 + 一份 relay 密文；删一处引用不删 blob，除非全局引用归零。

SQLite `blobs` 表 DDL（落地 S5；二进制不进库，只存元数据 + 加密缓存路径）：

```sql
CREATE TABLE blobs (
  blob_id        TEXT PRIMARY KEY,      -- = hash(ciphertext)
  mime           TEXT NOT NULL,
  size           INTEGER NOT NULL,      -- 明文字节
  local_path_enc TEXT,                  -- 本地加密缓存文件路径 (NULL=仅 relay)
  uploaded       INTEGER NOT NULL DEFAULT 0,
  ttl_at         INTEGER,               -- relay 暂存过期 (epoch ms)
  refcount_hint  INTEGER NOT NULL DEFAULT 0,
  updated_at     INTEGER NOT NULL
);
```

---

### 5. 富文本 CRDT 三模型对比与本项目选型落地

#### 5.1 三模型对比表

| 维度 | **Yjs（XML 树）** ← 本项目 | Automerge（spans + blocks 注解） | Peritext（inline-only，参考论文） |
|---|---|---|---|
| 文档表示 | `Y.XmlFragment` 原生树（block 一等公民） | 文本序列 + 格式 spans + block markers（后补的 block 支持） | 文本序列 + inline 格式注解（**不含 block**） |
| block 结构（清单/勾选框/标题） | 原生（XmlElement 即 block） | 需 block markers 模拟，工程化较新 | **不覆盖**（论文只解 inline 重叠格式） |
| inline 重叠格式并发正确性 | `y-prosemirror` + Y.XmlText formatting attr 工程化覆盖 | 注解模型论文上更"正统"，实战绑定少 | 论文级正确（专为此问题设计） |
| 与 Tiptap/ProseMirror 绑定 | **官方 `y-prosemirror`**（一等） | 无官方绑定（社区不成熟） | 无（论文 / 实验实现） |
| 运行侧（Tauri 下） | webview（JS），Rust 只存字节 | 可 Rust（automerge-rs）或 JS；想离 webview 持久化要建文档桥 | 实验性，无成熟跨端 |
| secsync 支持 | 是（自带 `tiptap-extension-y-awareness`） | 是 | 否（不是 secsync 适配目标） |
| 持久化契合 | `encodeStateAsUpdate`/`applyUpdate` 存字节回灌（S5） | `Automerge.save`/`load` 字节；Rust 端能原生持久化 | n/a |
| 光标 awareness | y-protocols awareness + secsync 扩展现成 | 需自接 | n/a |
| 单人开发者维护成本 | 低（链路预接好） | 中-高（Tiptap 绑定 + block 并发需自验证） | 不可用（要从论文造轮子） |
| 历史/分支语义 | snapshot + undo（够用） | 富历史/分支（便签用不到） | n/a |

#### 5.2 本项目选型落地细节（= D1 的工程化）

选 **Yjs（XML 树），doc 活在 webview**。落地要点：

1. **编辑器绑定**：Tiptap 的 `Collaboration` 扩展接 `ydoc.getXmlFragment('content')`（底层 `y-prosemirror`）；`CollaborationCursor` 接 awareness。schema 节点集 = §2.2 锁定的那套。
2. **正文真值在 webview**：note doc 是活的 `Y.Doc`；任何编辑先进 Yjs，再由 `ydoc.on('update', ...)` 把增量 update 字节交给：(a) SyncProvider（secsync，走 relay）；(b) Rust（at-rest 持久化）。
3. **Rust 只存字节**（D1/S5）：Rust 收到 `Uint8Array` update，at-rest 加密后 append 进 SQLite `docs` 行；周期性把多段 update compaction 成一个 full-state（`encodeStateAsUpdate`）以防无限增长。**Rust 永不调用任何理解 CRDT 内部的 API**。
4. **启动回灌**：打开便签时，Rust 把该 doc 的所有 update 字节解密 → 交 webview `Y.applyUpdate(ydoc, bytes)` 重建 → 再绑 Tiptap。懒加载（D2）：先只回灌 index doc 渲染清单，点开某便签才回灌其 note doc。
5. **block 并发正确性免费拿**：清单/勾选框/标题用 Tiptap 标准节点（§2.2），Y.XmlFragment 的树结构使并发 block 操作（一边加 taskItem、一边改 heading）原生收敛；inline marks 的重叠并发由 `y-prosemirror` 处理——**不写一行 mark 合并逻辑**（这正是不选 Automerge/Peritext 的省心点）。

SQLite `docs` 表 DDL（落地 D2/S5；一行一 doc，Rust 视字节为不透明）：

```sql
CREATE TABLE docs (
  doc_id          TEXT PRIMARY KEY,     -- note: UUIDv7 (S1); index: HKDF 派生稳定串
  kind            TEXT NOT NULL,        -- 'note' | 'index'
  enc_state       BLOB,                 -- at-rest 加密的 full-state (周期 compaction 产物)
  enc_update_log  BLOB,                 -- at-rest 加密的增量 update 段 (append, compaction 后清)
  state_vector    BLOB,                 -- 明文 state vector? 否: 同样 at-rest 加密; 仅本设备用于增量计算
  updated_at      INTEGER NOT NULL,
  tombstone       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_docs_kind ON docs(kind);
```

> 说明：`enc_state` + `enc_update_log` 是同一 doc 的两段——full-state 是上次 compaction 快照，update_log 是其后的增量；回灌 = 解密 enc_state 先 applyUpdate，再按序 applyUpdate enc_update_log。compaction 把两者合一重写 enc_state、清 update_log。整库再由 SQLCipher 整体 at-rest 加密（S5/D4）；字段级"enc_"前缀是冗余的防御层（即便有人拿到解密后的 DB 文件句柄，doc 字节仍可设计为再包一层——此点与加密章对齐，本章先留接口）。

#### 5.3 与 Apple Notes 富文本体验的对齐核对

| Apple Notes 能力 | 本 schema 落点 |
|---|---|
| 标题/小标题 | `heading` level 1/2/3（§2.2） |
| 加粗/斜体/下划线/删除线 | bold/italic/underline/strike marks |
| 项目符号/编号清单 | `bulletList` / `orderedList` + `listItem` |
| 勾选框清单（可勾） | `taskList` + `taskItem.checked`（§2.2）|
| 图片 | `image` node + blob 引用（§4） |
| 文件附件（PDF 等） | `file` node + blob 引用（§4） |
| 链接 | `link` mark（href 随正文 E2EE） |
| 高亮 | `highlight` mark（可选） |

---

### 6. schema 版本与迁移

- `meta.schemaVersion`（index doc）+ SQLite `meta.schema_version` 双记。
- **Tiptap schema 演进规则**：新增节点/mark 必须向后兼容——旧客户端遇未知 `nodeName` 应保留为不可编辑占位而非丢弃（`y-prosemirror`/PM 的未知节点处理需在编辑器章配置 `parseDOM`/fallback）。这保证"新客户端加了新 block 类型、老客户端同步到也不丢数据"。
- **不破坏性变更**：改字段含义/删节点类型视为破坏性，需 bump schemaVersion + 写迁移；CRDT 文档的就地迁移成本高（要重写所有 doc 字节），故节点集尽量一次锁定（§2.2 已含可选节点预留）。

---

### 7. 本章对其它章节的依赖与影响

见 manifest 的 `crossRefs`。要点：

- 依赖 **加密章（D4）**：per-doc key / per-blob key 的 HKDF 派生最终签名、blobId 确定性派生细节（§4.2 ③）在加密章敲定。
- 依赖/影响 **存储章（S5）**：`docs` / `blobs` / `note_list_cache` / `meta` 表 DDL、compaction 策略、FTS5 全文搜索索引由存储章实现。
- 影响 **编辑器章（D1）**：§2.2 锁定的 Tiptap schema 节点/mark 集合是编辑器扩展配置的契约；未知节点 fallback、自定义 `file` node、`stickynote-blob://` 渲染。
- 影响 **同步章（S4）**：index doc 与 note doc 各跑独立 secsync 流；`SyncProvider.putBlob/getBlob` 承接 §4 blob 传输。
- 影响 **relay 章（D3）**：blob 暂存端点（PUT/GET by blobId、TTL、keepalive）契约源自 §4.4。
- 影响 **UI 章**：清单/便利贴小窗渲染读 `note_list_cache`；tag 过滤 / folder 单层互斥的读侧处理（§2.4）。

---

### 8. 遗留待决问题（openIssues）

见 manifest 的 `openIssues`。
