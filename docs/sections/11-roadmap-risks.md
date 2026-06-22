# 11 — 路线图 / 里程碑 / 风险登记册 / spikes

> 本章是 stickynote 的**实施计划与不确定性管理**章。它不重新论证任何架构决策——D1–D4 / S1–S5 在 `00-decisions.md` 已拍板，01–06 各章已落地"怎么做"。本章只回答三个排期级问题：
>
> 1. **先做哪些 spike** 把最大的技术不确定性提前击穿（避免到 M5 才发现 secsync 不可用 / SQLCipher 在 Windows 链不上 / nspanel 形态起不来，那时已无退路）。
> 2. **里程碑怎么切**（M0..M8），每个里程碑的交付物 + 可验证的验收标准（沿用 01 §7.3 的验证语言）。
> 3. **一名单人开发者的工作量粗估与执行顺序**，含务实的"砍/延"边界。
>
> 排期序的地基来自 01 §7.4、04 §10、05 §10、06 §0——本章把它们对齐成一条单一时间线，并把分散在各章 openIssues 里的"未验证假设"显式编成 spike 与风险条目。

---

## 路线图

### 0. 总体形状：spike 先行 → 单机加密闭环 → 同步层 → 打包分发

设计哲学（呼应 01 §7.4 / 05 §10 的"反过度设计"）：

- **同步放最后**（M6），但**同步的可行性 spike 放最前**（S-2）。区分"实现"与"验证可行性"：实现可以晚，但"secsync 到底能不能用、relay 用什么语言"这个会推翻 04 章的假设必须早知道。
- **前 5 个里程碑做完即一个可用的单机加密便签 app**（M0–M5）——这是 01 §7.4 标注的"安全中间态":即便同步无限期延后，前置物有独立产品价值，不是半成品。
- **安全基础设施一旦做就必须正确**（01 §7.1）：at-rest 加密（M3）、E2EE/配对（M6）即使工作量大也不后补、不"先明文跑通再加密"的例外仅限 M2 的本地 dev 临时态（见 M2 验收注）。

```
spike 阶段(并行/前置)         交付里程碑(串行主线)
────────────────────         ──────────────────────────────
S-1 CRDT×Tauri 持久化  ──┐
S-2 secsync E2EE PoC   ──┼──► M0 外壳骨架(三窗形态)
S-3 nspanel/多窗形态   ──┘     │
S-4 Windows 交叉编译   ──────► │ (S-4 解锁 Windows 目标,M7 前必须绿)
                               ▼
                              M1 编辑器单机(Tiptap+Yjs,内存)
                               ▼
                              M2 本地持久化(SQLite Yjs 字节,先明文)
                               ▼
                              M3 at-rest 加密(SQLCipher+KeyHierarchy)
                               ▼
                              M4 富文本 must 集 + 贴图 blob(本地)
                               ▼
                              M5 组织/搜索/Pin/便利贴(index doc)
                               ▼  ★ 此处已是可用单机加密 app
                              M6 同步层(SyncProvider+secsync+relay+配对)
                               ▼
                              M7 打包/签名/Windows 分发
                               ▼
                              M8 加固/Beta(回收站/应用锁/撤销设备/GC)
```

### 1. ASCII 甘特（单人开发者,周为单位,粗估）

时间是**全职等效周**的乐观-悲观区间；单人非全职请按实际投入比例拉长。spike 与 M0 可重叠（spike 产出直接喂 M0 骨架）。

```
周次:        1   2   3   4   5   6   7   8   9  10  11  12  13  14  15  16  17  18  19  20
            ┌───┬───┬───┬───┬───┬───┬───┬───┬───┬───┬───┬───┬───┬───┬───┬───┬───┬───┬───┬───┐
S-1 CRDT    │███│                          (spike,2-3d,与 S-2 串)
S-2 secsync │   │███│███│                  (spike,~1wk,最高不确定性)
S-3 nspanel │███│███│                       (spike,可与 S-1/S-2 并行做)
S-4 xwin    │       │███│                   (spike,2-4d,出第一个能跑的 win exe)
            │
M0 外壳     │   │███│███│                   壳+三窗空路由
M1 编辑器   │           │███│███│           Tiptap+Yjs 内存闭环
M2 持久化   │                   │███│       SQLite 存 Yjs 字节(明文)
M3 加密     │                       │███│███│ SQLCipher+KeyHierarchy
M4 富文本   │                               │███│███│ must 集+blob 本地
M5 组织     │                                       │███│███│ index doc/tag/搜索/便利贴
M6 同步     │                                               │███│███│███│███│ 最高风险,放最后
M7 打包     │                                                               │███│███│ 双平台签名分发
M8 加固     │                                                                       │███│███│ beta 前补强
            └───┴───┴───┴───┴───┴───┴───┴───┴───┴───┴───┴───┴───┴───┴───┴───┴───┴───┴───┴───┘
```

> 关键依赖箭头：**S-2 必须在 M6 开工前结论明确**（用不用 secsync / relay 用 Node 还是 Go）。**S-4 必须在 M7 前绿**（否则 Windows 分发无路）。**S-1 喂 M2**（持久化形态）。**S-3 喂 M0**（窗口形态）。若 S-2 判定 secsync 不可用，则 M6 改走 fallback（自建 Yjs-on-VPS，marklite 经验），M6 区间翻倍——这是本路线图最大的时间风险节点（见风险 R-1）。

---

## 里程碑

每个里程碑 = **交付物（做出什么）** + **验收标准（怎么算过，必须可执行验证）** + **关联章/决策**。验收标准刻意写成"能跑的断言"，呼应 01 §7.3。

### M0 — 外壳骨架（三类窗口形态）

| 项 | 内容 |
|---|---|
| 交付物 | Tauri 2 工程；macOS `tauri-nspanel + ActivationPolicy::Accessory`（无 Dock）；Windows `tray + 无边框窗口`；三类窗口空路由（主面板 A / 便利贴 B / 快速记 C，05 §6）同一前端 bundle 不同路由；全局热键唤起空面板（`tauri-plugin-global-shortcut`，05 §7）。 |
| 验收标准 | (1) macOS 启动后**无 Dock 图标**、菜单栏有图标、点开下拉空面板；(2) Windows 托盘有图标、点开无边框空窗；(3) 全局热键 <300ms 弹出空窗（01 §7.3-1）；(4) 单实例（05 §8）：二次启动不开新进程而是激活已有；(5) 三类窗口能各自开关、便利贴可 always-on-top。 |
| 关联 | 05 §4/§5/§6/§7/§8；S-3 spike 的产出直接落这里 |

### M1 — 编辑器单机闭环（Tiptap + Yjs，内存态）

| 项 | 内容 |
|---|---|
| 交付物 | Tiptap 集成（StarterKit `history:false` + Collaboration，05 §3）；`y-prosemirror` 绑定 Tiptap ↔ `Y.XmlFragment`（D1）；一条 note = 一个 `Y.Doc`；编辑产生 Yjs update（**先只在内存,不落盘**）。 |
| 验收标准 | (1) 能在便利贴窗里输入富文本、所见即所得；(2) `y-prosemirror` 绑定正确：撤销/重做走 `Y.UndoManager`；(3) 程序内构造两个 `Y.Doc` 互发 update（模拟两端），并发编辑同段落 CRDT 收敛、**勾选框状态一致**（01 §7.3-6 的本地版前置验证，此处不接网络）；(4) Rust 端只见 `encodeStateAsUpdate` 字节、不解析（D1 铁律）。 |
| 关联 | 03 §2/§5；05 §3；D1；S-1 spike 的持久化结论喂 M2 |

### M2 — 本地持久化（SQLite 存 Yjs update 字节，先明文）

| 项 | 内容 |
|---|---|
| 交付物 | Rust `store` crate（06 §7）；`docs(doc_id, kind, encrypted_update_log/state, ...)` 表（先**不加密**，明文 SQLite 跑通字节往返）；IPC 契约 `persist_update` / `load_doc`（05 §2，06 §3）；启动时 Rust 把 doc 的 update 字节回灌 webview `applyUpdate` 重建（D4/S5）；周期 full-state snapshot + 增量 update 段 + 基础 compaction 骨架（06 §3.1）。 |
| 验收标准 | (1) 编辑 → 关窗 → 重启 → 便签内容完整回灌（关窗即存,01 §7.3-4）；(2) 写 1000 条 update 后 compaction 成新 state，update log 不无限增长；(3) Rust 端日志确认只 append 不透明字节，无 CRDT 解析；(4) **明文是临时态**：本里程碑产物绝不分发，M3 必须把它加密化（见下注）。 |
| 关联 | 06 §2/§3/§7；S5；S-1 spike 验证的持久化路径 |
| 注 | 这是全项目**唯一**允许"先明文跑通"的例外（05 §10、06 §0 的实用主义），且严格限于本地 dev、不进任何分发包；M3 立即收口。安全基础设施的"不后补"原则（01 §7.1）在此的解释是:加密化在紧邻的下一个里程碑完成,不跨越任何对外交付。 |

### M3 — at-rest 加密（SQLCipher + KeyHierarchy）

| 项 | 内容 |
|---|---|
| 交付物 | `rusqlite` `bundled-sqlcipher` 整库加密（S5）；`KeyHierarchy`（06 §4，02 §3）：DEK 存 OS keychain（macOS Keychain / Windows DPAPI，`keyring` crate）→ 解封 KEK（per-install 随机）→ 派生 SQLCipher DB key / blob 缓存 key（D4）；可选 Argon2id 口令解锁（06 §4）；HKDF info 常量表统一（06 crossRef）。 |
| 验收标准 | (1) DB 文件用十六进制编辑器看是密文、无明文便签；(2) DEK 在 keychain（`security find-generic-password` / Windows 凭据管理器可见条目，值不可读）；(3) 清空 keychain 条目后 app 无法解库但可重配对重建（D4 恢复矩阵）；(4) `unlock()` → `db_key()` → `per_doc_key(id)` → `per_blob_key(ctx)` 接口齐备（02 §3）；(5) **macOS 上 keychain 访问不因 ad-hoc 签名反复弹窗**（依赖 M7 签名,M3 阶段用 self-signed 临时验证,见风险 R-6）。 |
| 关联 | 06 §4；02 §3；D4；S5 |

### M4 — 富文本 must 集 + 贴图 blob（本地路径）

| 项 | 内容 |
|---|---|
| 交付物 | 富文本 must 集（01 §7.2）：H1–H3 / 段落 / 加粗 / 斜体 / 无序-有序-勾选框三种清单；图片走 **D3 blob 路径**——贴图 → 加密成 content-addressed blob 存本地缓存（per-blob key,06 §1/§4），note doc 内只存 `stickynote-blob://<blobId>` 引用（`Image` 扩展 `allowBase64:false`，05 §3）；Tauri `register_uri_scheme_protocol` 自定义协议从本地解密喂 `<img>`（D3,绝不写明文到 webview 可缓存路径）；**relay blob 暂存先不接，纯本地**。 |
| 验收标准 | (1) 三种清单 + 勾选框可勾、状态持久；(2) 贴图后 doc JSON 内是 `stickynote-blob://` 引用而非 base64（01 §7.3-3）；(3) 同一张图贴两条便签只在 blob 缓存存一份（content-addressed 去重，D3）；(4) 重启后图片仍能本地解密显示；(5) blobId = `hash(ciphertext)`（避免明文指纹，D3）。 |
| 关联 | 03 §4；05 §3；D3；06 §1/§4 |

### M5 — 组织 / 搜索 / Pin / 便利贴（index doc 落地）

| 项 | 内容 |
|---|---|
| 交付物 | `index` doc（D2,Yjs）：`notes` 列表 + `tags: Y.Map` + `noteTags: Y.Map<noteId, Y.Array<tagId>>`（S2）+ 排序/置顶/墓碑/便利贴位置（03 §2，01 §7.2 must 列）；主面板 A 只渲染 index doc 投影到 `note_list_cache`（06 §5，03 §2）；打 tag / 按 tag 过滤 / 标题搜索 / 最近编辑排序；置顶 + 钉桌面便利贴 + 软删除墓碑（01 §7.2 must）。 |
| 验收标准 | (1) 主面板秒开渲染清单（懒加载:先 index 后 note,D2）；(2) 打 tag、按 tag 过滤、标题搜索、最近编辑排序全可用（01 §7.3-5）；(3) 删除走墓碑不真删（S2）；(4) index doc 也是 CRDT:程序内模拟两端并发新建/打标不互相覆盖（D2，此处仍单机模拟,网络版在 M6 验）；(5) 便利贴钉桌面 always-on-top、关窗即存（01 §7.3-4）。 |
| 关联 | 03 §1/§2/§3；S2；D2；06 §5（投影一致性 watermark, 06 openIssue 5） |
| ★ 里程碑意义 | **此处即"可用的单机加密便签 app"**（01 §7.4）。即便后续同步延期,这是有独立价值的可发布中间态。 |

### M6 — 同步层（SyncProvider + secsync + relay + 配对）★最高风险

| 项 | 内容 |
|---|---|
| 交付物 | `SyncProvider` 接口先行（S4,04 §8,业务代码只依赖接口、不直接 import secsync）；secsync 作首个实现（04 §1）；relay（04 §4,02 §4——语言由 **S-2 spike** 定:Node `secsync-server` 兜底 / Go 复刻 wire format）；per-doc 多房路由（房间 = Document ID,02 §4）；index doc + note doc 双 doc 懒加载同步（04 §1.4）；blob 暂存端点（PUT/GET by blobId + 分块续传,复用 clipsync `stash chunk`,D3）+ 自定义协议 handler 接 relay 拉取；S3 配对：ED25519 设备身份 + 带外 SAS/QR + X25519 ECDH 建 group key（复用 clipsync `crypto.rs`）+ 成员名册签名授权（04 §3）；离线编辑重连 CRDT 合并（04 §5,无 LWW）。 |
| 验收标准 | (1) 两台设备经 SAS/QR 配对成功,index 清单先同步可见,打开某便签拉正文,**勾选框状态两端一致**（01 §7.3-6）；(2) 两端离线各改一处 → 联网 → CRDT 合并不丢数据（无 LWW,04 §5）；(3) relay 抓包确认**只见密文 + Document ID + clock**,看不到正文/标题/tag 明文（01 §7.3-7,04 §7 威胁模型）；(4) 贴图在 A 设备 → B 设备能解密显示（blob 经 relay 暂存往返,D3）；(5) **secsync 全程藏在 SyncProvider 后**,grep 业务代码无直接 secsync import（S4 铁律）；(6) `Gk` 暴露面核实（04 openIssue 4:能否 Rust 派生 Kdoc 只把 Kdoc 给 webview)。 |
| 关联 | 04 全章；02 §4；03 §4；D2/D3/D4/S3/S4；S-2 spike 是本里程碑的可行性前提 |
| 务实排序（来自 04 §10） | P0 单 doc + 固定 documentKey + 本地 relay 打通 secsync 往返 → P1 多设备 SAS 配对 + 双 doc 路由 + blob 暂存 → P2 awareness/撤销/GC（推到 M8）。**不要一上来实现 Gk 轮换矩阵**（04 §10）。 |

### M7 — 打包 / 签名 / Windows 分发

| 项 | 内容 |
|---|---|
| 交付物 | macOS 签名（Developer ID 或 Self-Signed）+ notarization（否则 ad-hoc 身份不稳定致 TCC/keychain 反复弹窗,05 §10,memory）；Windows **MSVC via cargo-xwin + crt-static** 出自包含 exe（gnu 是死路,memory）；WebView2 Runtime bootstrap 进安装器（Win11 预装说法已被证伪,必须装/验,memory）；版本规范落地——Release=`X.Y.Z`（仅此被 tag/CI/发布）,本地 build=`X.Y.Z+B`（B 每次本地构建+1、发版重置、**绝不进 manifest**,memory）;`tauri-nspanel` git 依赖 **pin commit hash**（非浮动 branch,05 openIssue 3）。 |
| 验收标准 | (1) macOS 产物在**全新用户账户**安装后,首启不反复弹 TCC/keychain 授权（签名正确,风险 R-6）；(2) Windows exe 在**无 Rust/无 VC++ runtime 的干净 Win11/Win10 目标机**双击能跑（crt-static 自包含,S-4 spike 已先验）；(3) 干净目标机若无 WebView2 Runtime,安装器自动 bootstrap 后能跑（memory 证伪项）；(4) `release-cut` 类校验:所有版本声明点一致,manifest 内无 4 段串；(5) SQLCipher 在 Windows MSVC 目标静态链接通过（06 openIssue 1,S-4 spike 已先验）。 |
| 关联 | memory（Tauri win 交叉编译 / Smark 签名 / 版本规范）；05 §10 crossRef；06 openIssue 1；S-4 spike 是本里程碑的前提验证 |

### M8 — 加固 / Beta 前补强（v1 should 批）

| 项 | 内容 |
|---|---|
| 交付物 | 01 §7.2 的 should 批中"同步相关后补":同步状态指示、设备列表/撤销设备 + Gk 轮换 + 强制 Snapshot（04 §10 P2）、墓碑 GC + blob keepalive/TTL 清理（04 §10 P2,D3）；回收站恢复 UI + 永久删除；正文全文搜索（FTS5,06 §5）；应用锁（TouchID/Hello）；便利贴位置/颜色持久化。**按价值挑,不全做**。 |
| 验收标准 | (1) 撤销某设备后,该设备无法再产出被接受的 update（名册签名,04 §3.4）；(2) 删便签 → blob 引用归零 → 保守 GC（晚删不错删,D3,02 openIssue 2）；(3) 全文搜索能命中正文（CJK 召回口径见 06 openIssue 3）；(4) 同步状态指示反映 offline/connecting/online（S4 `DocSession.status`）。 |
| 关联 | 01 §7.2 should；04 §10 P2；06 §5；D3 GC |

### 里程碑总表（一屏速查）

| M | 名称 | 核心交付 | 一句话验收 | 是否对外可发 |
|---|---|---|---|:---:|
| M0 | 外壳骨架 | 三窗形态 + 热键 | 无 Dock 菜单栏 / 托盘起得来,热键 <300ms | 否 |
| M1 | 编辑器内存闭环 | Tiptap+Yjs+y-prosemirror | 富文本可编 + 程序内并发收敛 | 否 |
| M2 | 本地持久化 | SQLite 存 Yjs 字节(明文) | 重启回灌完整 + compaction 不爆 | 否(临时态) |
| M3 | at-rest 加密 | SQLCipher+KeyHierarchy+keychain | DB 是密文 + DEK 在 keychain | 否 |
| M4 | 富文本+blob | must 集 + 贴图 blob 本地 | doc 内是 blob:// 引用非 base64 | 否 |
| M5 | 组织/搜索/便利贴 | index doc + tag + 便利贴 | **可用单机加密 app** | **是(单机版)** |
| M6 | 同步层 | SyncProvider+secsync+relay+配对 | 两端勾选框一致 + relay 只见密文 | 是(同步版) |
| M7 | 打包分发 | 双平台签名 + win 自包含 exe | 干净目标机双击能跑 | **是(分发)** |
| M8 | 加固 beta | 撤销/GC/全文搜索/应用锁 | 撤销设备生效 + GC 保守 | 是(beta) |

---

## spikes

**为什么先做 spike**：本项目最大的四个不确定性都不是"会不会写错代码",而是"这条路到底通不通"——通不通的答案会反推架构。在 M2/M6/M7 才撞墙的代价是已经盖了几层楼。每个 spike 是一个**抛弃式最小原型**(throwaway),目标是拿到一个**布尔结论 + 一个具体参数**,不是产出可复用代码。spike 失败不丢人,失败得早才值钱。

四个 spike 按"不确定性 × 推翻成本"排序,建议执行序 **S-2 > S-1 ≈ S-3 > S-4**(S-2 最可能推翻整章,优先)。

### S-1 — Yjs×Tauri 持久化 + at-rest 集成最小原型

| 维度 | 内容 |
|---|---|
| 击穿的不确定性 | D1 选了"Yjs 活 webview、Rust 只存不透明字节"。**未验证**:webview ↔ Rust 之间 `encodeStateAsUpdate`/`applyUpdate` 字节往返的 IPC 开销与正确性;SQLCipher 整库加密下存/取字节是否顺畅;启动回灌重建大 doc 的耗时。 |
| 最小原型 | Tauri 2 空壳 + 一个 webview 里的 `Y.Doc`,编辑触发 `encodeStateAsUpdate` → IPC 传 Rust → 存进 `rusqlite` `bundled-sqlcipher` 加密库;重启 → Rust 读字节 → IPC 回 webview → `applyUpdate` 重建。**不接编辑器 UI**(纯脚本驱动 doc),**不接同步**。 |
| 验收 / 拿到什么 | (1) 字节往返无损、重建后 `Y.encodeStateVector` 一致;(2) 拿到 1 万 op 级 doc 的回灌耗时数字(决定 compaction 阈值,喂 M2);(3) 确认 `bundled-sqlcipher` 在 **macOS** 本机链得上(Windows 留给 S-4)。 |
| 失败信号 / fallback | IPC 大 doc 传输卡顿明显 → 评估改用 Tauri 的 resource/二进制通道而非 JSON IPC;SQLCipher 本机都链不上 → 提前触发 06 openIssue 1 的备选(SQLite + 应用层字段加密)。 |
| 工期 | 2–3 天 |
| 关联 | D1/D4/S5;06 §3/§7;喂 M2 |

### S-2 — secsync 端到端打通 PoC（Tiptap+Yjs → secsync → 自托管 relay）★最高优先

| 维度 | 内容 |
|---|---|
| 击穿的不确定性 | secsync 是 **beta、单作者、~230 stars、无正式 release**(00 风险登记册,04 openIssue 1)。**这是全项目最可能推翻整章的不确定性**:若 secsync 实际不可用/装不上/API 与文档不符,04 章整章要改走 fallback(自建 Yjs-on-VPS)。还有四个连带未知:relay 默认是 Node `secsync-server` 而既定栈偏好 Go(04 openIssue 2);blob 暂存与 secsync-server 同进程还是独立(04 openIssue 3);`Gk` 在 webview 的暴露面(04 openIssue 4);awareness 是否走 E2EE(02 openIssue 5)。 |
| 最小原型 | 跑通**一条便签、单 group、固定 documentKey、本地 relay**的 secsync 往返(04 §10 P0):Tiptap+Yjs(`y-prosemirror`)→ secsync `useYjsSync` → 官方 Node `secsync-server`(本地)→ 第二个 client 收到并合并。两个浏览器 tab 模拟两端,看 Snapshot+Update 是否如文档收敛。 |
| 验收 / 拿到什么 | (1) 布尔结论:**secsync v0.5.0 能不能在我们的栈里跑通往返**;(2) pin 到的确切 commit hash(防上游 force-push,04 openIssue 1) + 是否需 vendor 一份;(3) relay 帧里 relay 能 peek 到哪些字段(`docId`/`seq`?02 openIssue 1)→ 决定 Go relay 复刻可行性;(4) `getSnapshotKey` 是否强制 webview 持有超过 `Kdoc` 的密钥(04 openIssue 4)。 |
| 失败信号 / fallback | secsync 装不上/API 与文档背离/同步不收敛 → **立即转 fallback 评估**:自建 Yjs-on-VPS(marklite 已有经验,`SyncProvider` 抽象层 S4 让编辑器/存储/UI 不动,只换 provider)。**此 spike 的核心价值就是在 M6 投入前给出这个 go/no-go**。 |
| 工期 | ~1 周(最该多投的 spike;含 relay 语言选型预研) |
| 关联 | 04 全章;S4;00 风险 R-1;喂 M6 |

### S-3 — tauri-nspanel 菜单栏面板 + 桌面便利贴多窗口 PoC

| 维度 | 内容 |
|---|---|
| 击穿的不确定性 | `tauri-nspanel` 是 **git 依赖(非 crates.io 发布、锁 v2.1 分支)**(05 openIssue 3),供应链/可复现性风险;`ActivationPolicy::Accessory` 无 Dock 模式 + 菜单栏面板 auto-hide vs 便利贴常驻的失焦行为差异(05 openIssue 2)是否如预期;Windows `tray + 无边框 always-on-top` 多窗等价实现是否对得上;macOS 辅助功能权限对全局热键的首启拦截(05 openIssue 4)。 |
| 最小原型 | macOS:nspanel + Accessory 起一个菜单栏下拉面板(失焦 auto-hide)+ 一个独立便利贴窗(always-on-top、失焦不收)。Windows:tray + 两个无边框窗等价。全局热键唤起。**纯空窗、无编辑器**。 |
| 验收 / 拿到什么 | (1) 无 Dock 图标确认;(2) 面板 auto-hide / 便利贴常驻两种失焦行为都能配出来(05 openIssue 2 拍板);(3) `tauri-nspanel` pin 到的 commit hash(05 openIssue 3);(4) macOS 全局热键在未授辅助功能时的失败现象 + 引导检测点(05 openIssue 4);(5) 多便利贴窗能同时 always-on-top。 |
| 失败信号 / fallback | `tauri-nspanel` v2.1 分支与当前 Tauri 2 不兼容/已停更 → 评估自维护 fork(风险 R-7) 或退化为普通无边框窗 + 手动 always-on-top(失去原生 NSPanel 行为但可跑)。 |
| 工期 | 3–5 天(可与 S-1/S-2 并行,不互相阻塞) |
| 关联 | 05 §4/§5/§6/§7;openIssue 2/3/4;喂 M0 |

### S-4 — Windows cargo-xwin 交叉编译 + WebView2 bootstrap + SQLCipher 链接验证

| 维度 | 内容 |
|---|---|
| 击穿的不确定性 | 从 macOS 出 Windows exe 唯一正解 = **MSVC via cargo-xwin + crt-static**,gnu 是死路(memory)——但**本项目特有的拦路虎是 SQLCipher**:`rusqlite` `bundled-sqlcipher` 在 MSVC/cargo-xwin 目标能否 crt-static 静态链接、SQLCipher 依赖的 OpenSSL/CommonCrypto 在交叉编译下怎么解(06 openIssue 1,**06 章自评"最大未验证假设"**);`keyring`/`argon2`/`zeroize` 跨平台编译(06 crossRef);WebView2 Runtime 在干净目标机的 bootstrap(memory 证伪 Win11 预装说法)。 |
| 最小原型 | 一个含 `rusqlite bundled-sqlcipher` + `keyring` + `argon2` 的最小 Rust+Tauri2 工程,`cargo-xwin` 交叉编译出 win exe(crt-static),拷到**干净 Win11/Win10 目标机**(无 Rust、无 VC++ runtime、可选无 WebView2)双击运行,验证能开 SQLCipher 加密库 + 弹窗。 |
| 验收 / 拿到什么 | (1) 布尔结论:SQLCipher 能不能 crt-static 静态链进 win exe(06 openIssue 1 的 go/no-go);(2) OpenSSL 依赖的处理方式记录(vendored OpenSSL? CommonCrypto 不可用于 win?);(3) 干净目标机无 WebView2 时安装器 bootstrap 的可行路径;(4) exe 在无 DLL 依赖下自包含运行确认。 |
| 失败信号 / fallback | SQLCipher 无法 crt-static 链上 → 触发 06 openIssue 1 备选:换普通 SQLite + 应用层字段加密(失去整库一刀切的简洁,与 06 §4 注1 密文复用方案冲突,需加密章重新拍)。WebView2 bootstrap 不通 → 安装器内嵌 Evergreen Bootstrapper。 |
| 工期 | 2–4 天(SQLCipher×OpenSSL 交叉编译可能吃掉大部分时间) |
| 关联 | memory(win 交叉编译/签名/版本);06 openIssue 1;喂 M7 |

### spike 与里程碑的依赖矩阵

| spike | 击穿 | 喂哪个里程碑 | 若失败,推翻的章 |
|---|---|---|---|
| S-1 | Yjs 字节往返 + SQLCipher 存取 | M2 | 06(持久化形态) |
| S-2 | **secsync 可用性 + relay 语言** | M6 | **04 整章**(改 fallback) |
| S-3 | nspanel 形态 + 多窗失焦 | M0 | 05(外壳形态) |
| S-4 | **SQLCipher×cargo-xwin** + WebView2 | M7 | 06(at-rest 方案) + 构建可行性 |

> 单人务实建议:S-1/S-3 可在 1 周内并行扫掉(它们独立、低耦合);S-2 单独投 ~1 周(最贵也最该投);S-4 在动 M7 之前任何空档插入(越早知道 SQLCipher 链不链得上越好,因为它的 fallback 会反推 06/加密章)。**四个 spike 全绿之前不要进 M6**——同步是依赖外部不可控组件最多的里程碑。

---

## 风险登记册

本登记册**扩展**而非重复 `00-decisions.md` 的风险表(那里已登记 secsync beta / 元数据泄露 / blob GC / move-tree / SQLCipher×win / 密钥丢失 / SAS 摩擦的**缓解**)。本表补充各章 openIssues 暴露的**新风险**,并为每条加 **触发信号(怎么提前发现它正在发生)** 这一在 00 表里缺失的列——触发信号是单人开发者的"早期预警",比缓解措施更稀缺。

| ID | 风险 | 概率 | 影响 | 缓解 | 触发信号(早期预警) |
|---|---|:---:|:---:|---|---|
| R-1 | **secsync beta 不可用/停更/API 背离**(单作者、无正式 release) | 中 | 高 | S-2 spike 提前 go/no-go;`SyncProvider`(S4) 抽象层使可换;pin commit + vendor;fallback=自建 Yjs-on-VPS(marklite 经验) | S-2 跑不通往返;GitHub 仓库 >6 月无提交;issue 无人应答;`useYjsSync` API 与 v0.5.0 文档对不上 |
| R-2 | **relay 元数据泄露超出已承认面**(Document ID/clock 是已知泄露,但 awareness 光标/在线状态、UUIDv7 时间前缀可能额外泄露) | 中 | 中-高 | UUIDv7 不含明文(S1,接受时间前缀泄露大致创建时刻);正文/标题/tag 全 E2EE;awareness **必须走 secsync E2EE 路径**(02 openIssue 5,在 S-2 核实) | S-2 抓包发现 awareness 帧含明文光标/选区;relay 日志能聚类出某 group 的便签活跃画像 |
| R-3 | **跨端 CRDT 一致性 bug**(并发重叠格式标记错误合并——Peritext 论文警示的纯文本 CRDT 缺陷;index doc 并发新建/删除/打标覆盖) | 低-中 | 高 | 用 Yjs `Y.XmlFragment` + `y-prosemirror`(D1,marks 落 ProseMirror schema,工程化验证多,规避 Peritext 缺陷);M1/M5/M6 都设"程序内模拟两端并发收敛"验收;勾选框状态一致是硬验收(01 §7.3-6) | M1 程序内并发测试中 `fox 丢加粗`类格式丢失;两端勾选框状态不一致;离线合并后段落重复/丢失 |
| R-4 | **SQLCipher × cargo-xwin 交叉编译失败**(OpenSSL 依赖、crt-static 静态链接)——06 章自评"最大未验证假设" | 中 | 高 | S-4 spike 在真实 win 目标实测;fallback=SQLite + 应用层字段加密(06 openIssue 1,但与 §4 注1 冲突需加密章重拍) | S-4 链接报 OpenSSL 符号未定义;crt-static 与 bundled-sqlcipher 冲突;win exe 在干净机缺 DLL |
| R-5 | **WebView2 Runtime 在目标机缺失**(Win11 预装说法已被证伪) | 中 | 中 | 安装器内嵌 Evergreen Bootstrapper;S-4 在无 WebView2 的干净机验证 bootstrap | 干净 Win10/早期 Win11 目标机白屏/启动即崩;安装器未触发 WebView2 安装 |
| R-6 | **macOS ad-hoc 签名致 TCC/keychain 反复弹窗**(身份不稳定,Smark 教训,memory) | 中 | 中 | M7 用 Developer ID 或稳定 Self-Signed 重签 + notarization;M3 阶段用稳定 self-signed 临时验证 keychain 访问 | M3 每次启动 keychain 都重新授权;TCC(辅助功能/全局热键)权限在重签后失效;新用户账户首启反复弹窗 |
| R-7 | **关键 git 依赖成熟度**(`tauri-nspanel` v2.1 git 分支,非 crates.io,与 secsync 同类) | 低-中 | 中 | pin commit hash 非浮动 branch(05 openIssue 3);S-3 验证与当前 Tauri 2 兼容;fallback=自维护 fork 或退化为普通无边框 always-on-top 窗 | nspanel 分支与 Tauri 2 新版编译报错;上游 >6 月无提交;Accessory 模式行为变更 |
| R-8 | **跨窗口同 doc 双开一致性**(菜单栏预览 + 便利贴同开一便签,两份 `Y.Doc` 进程内不同步) | 中 | 低-中 | MVP 用"单活动编辑实例 + 另一处只读"绕过(05 openIssue 1);不一上来搭跨窗口 CRDT 广播(05 §10) | 同便签两窗同开时编辑互不可见;关一窗丢另一窗未存改动 |
| R-9 | **compaction 依赖 webview 在场**(从未打开的冷 doc 的 update log 无法压实) | 低 | 低 | 接受冷 doc 不 compaction,或后台隐藏 webview"静默打开-重算-关闭"(05 openIssue 5,06 openIssue 4);compaction 跑 Web Worker 防阻塞编辑 | 长期未打开的便签 update log 膨胀;大 doc compaction 时编辑卡顿 |
| R-10 | **投影一致性失效**(index doc CRDT → `note_list_cache` SQL 投影单向刷新,刷新失败致清单与真值短暂不一致) | 低 | 低 | 用 index doc state vector 摘要作 watermark 对账,启动校验、不一致全量重投影(06 openIssue 5) | 主面板清单与实际便签数对不上;打 tag 后清单不刷新;重启后清单与 doc 真值偏离 |
| R-11 | **单人开发者带宽/范围蔓延**(8 里程碑 + 4 spike + E2EE 全栈对一人是大工程,易在 M6 同步层耗尽热情) | 中 | 中 | M5 即"可用单机加密 app"是天然的可发布止损点;严守 01 §7.2 must/should/later 切分,should 推 M8、later 不碰;不在 M6 前实现 Gk 轮换矩阵(04 §10) | 在非关键路径(便利贴颜色/拖拽排序/分享单条)上花时间;M6 反复重写同步层;迟迟不发 M5 单机版 |

### 风险热力图（概率 × 影响）

```
影响 高 │        R-3        R-1 R-4
        │                   
影响中高 │        R-2        
        │                   
影响 中 │   R-9 R-10  R-8    R-5 R-6 R-7 R-11
        │                   
影响 低 │                   
        └──────────────────────────────────
          概率低    概率低-中   概率中
```

> **最该盯的三条**:R-1(secsync,推翻 04 整章)、R-4(SQLCipher×win,推翻 06 at-rest 方案)、R-3(CRDT 一致性,是产品正确性的命根)。前两条由 S-2/S-4 spike 提前击穿,第三条由 M1/M5/M6 的"并发收敛"硬验收持续把守。R-11(单人带宽)是元风险,缓解靠 M5 止损点 + 严守切分。

---

## 单人开发者工作量粗估与建议顺序

### 工作量粗估（全职等效）

| 阶段 | 全职等效区间 | 备注 |
|---|---|---|
| 4 个 spike | 2–3 周 | S-1/S-3 并行 ~1 周 + S-2 ~1 周 + S-4 插空 2–4 天;可与 M0 重叠 |
| M0–M2(外壳→编辑器→持久化) | 3–4 周 | 形态 + Tiptap+Yjs + SQLite 字节往返 |
| M3(at-rest 加密) | 1.5–2 周 | KeyHierarchy + keychain + SQLCipher,安全代码慢工 |
| M4–M5(富文本+blob→组织/便利贴) | 3–4 周 | ★做完即可发单机版 |
| M6(同步层)★ | 4–6 周 | 最高方差:secsync 顺=4 周,走 fallback 自建=翻倍 |
| M7(打包分发) | 1.5–2 周 | 双平台签名 + win 交叉编译(S-4 已先验则快) |
| M8(加固 beta) | 2–3 周 | 按价值挑做,可裁剪 |
| **合计到可发分发版(含同步)** | **~17–24 周全职等效** | 非全职按投入比例拉长;M5 单机版可在 ~11–15 周先发 |

> 区间宽是因为 M6 的 secsync go/no-go 是最大方差源(R-1)。**S-2 spike 的价值正在于把这个方差提前 ~1 周锁定**,而不是到第 11 周才发现要翻倍。

### 建议执行顺序（一条线）

```
1. spike 扫雷       S-2(go/no-go secsync) 优先 + S-1/S-3 并行 + S-4 插空
                    └─ 四个全绿前不进 M6;S-2 红则现在就规划 fallback
2. 单机闭环         M0 壳 → M1 编辑器(内存) → M2 持久化(明文临时态)
3. 加密收口         M3 SQLCipher+KeyHierarchy  ← M2 明文态在此立即收口
4. 产品 must        M4 富文本+blob本地 → M5 组织/便利贴/index doc
                    ★★ 发 M5:可用的单机加密便签 app(止损点,有独立价值)★★
5. 同步             M6 SyncProvider+secsync+relay+SAS 配对(P0→P1,P2 推 M8)
6. 分发             M7 双平台签名 + win 自包含 exe + WebView2 bootstrap
7. 加固 beta        M8 撤销/GC/全文搜索/应用锁(按价值挑,later 不碰)
```

### 给单人开发者的三条务实纪律（贯穿全程）

1. **spike 失败得早才值钱**:四个 spike 的唯一目的是在盖楼前知道地基通不通。S-2 红了,现在转 fallback 只损失 1 周;M6 才发现,损失 4 周。
2. **M5 是止损点**:做到 M5 就有一个**能用、能加密、能发**的单机便签 app。即便 M6 同步因 secsync 崩盘无限期延后,你已交付了有价值的东西,而非半成品。这是抵御"单人热情在最难的同步层耗尽"(R-11)的结构性保险。
3. **严守 01 §7.2 切分,不在 later 项上偷时间**:便利贴颜色/拖拽排序/分享单条/Gk 轮换矩阵都是 later 或 P2,在关键路径打穿前碰它们就是范围蔓延。"做完不 gold-plate"。

---

## 依赖与影响的其它章节（crossRefs）

- **00-decisions.md(宪法)**:本章排期严格服从 D1–D4 / S1–S5;spike 与风险条目逐一映射 00 风险登记册的缓解项(本章补"触发信号"列与各章 openIssue 暴露的新风险)。
- **01-product-spec.md**:M0–M8 的范围 = 01 §7.2 切分总表的 must/should/later 落到时间线;里程碑验收语言沿用 01 §7.3;本章是 01 §7.4 显式延后的"实施计划/里程碑章"的兑现。
- **02-system-architecture.md**:M6 的 relay 多房路由 + blob 暂存 = 02 §4 的 Go 骨架落地;R-2(元数据)/R-10(投影一致性) 承接 02 openIssue 1/3/4/5。
- **03-data-model.md**:M1/M5 的 Yjs schema(note doc / index doc / tag) = 03 §2;M4 的 blob 数据模型 = 03 §4。
- **04-sync-e2ee.md**:M6 整体 = 04 全章落地;S-2 spike 的 go/no-go 决定 04 是否需走 fallback;M6 务实排序 = 04 §10 P0→P2;R-1/R-2 承接 04 openIssue 1–7。
- **05-client-architecture.md**:M0 = 05 §4–§8 形态落地;S-3 spike 承接 05 openIssue 2/3/4;R-7(nspanel git 依赖)/R-8(同 doc 双开)/R-9(compaction 需 webview) 承接 05 openIssue 1/3/5;M5–M8 的"先做/后做"对齐 05 §10。
- **06-local-storage.md**:M2/M3 = 06 §2/§3/§4/§7 落地;S-1/S-4 spike 承接 06 openIssue 1(SQLCipher×win,06 自评"最大未验证假设");R-4/R-9/R-10 承接 06 openIssue 1/4/5。
- **构建/打包章(07,待写)**:M7 是其执行体;memory 的 Tauri win 交叉编译(cargo-xwin+crt-static)/Smark 签名/版本规范(X.Y.Z+B)在此兑现;S-4 spike 是该章的前置验证。
- **加密/安全章 + 配对/设备身份章(待写)**:M3 的 KeyHierarchy 与 M6 的 SAS/X25519 配对是其执行体;HKDF info 常量表需该章统一(06 crossRef)。

---

## 遗留待决问题（openIssues）

本章新增/上提的排期级未决问题（各章自身的技术 openIssue 仍在原章，此处只列**牵动排期或里程碑边界**的）：

1. **S-2 spike 的 go/no-go 截止点未硬定**:secsync 多深的问题算"不可用"该转 fallback?建议设硬门槛——S-2 投入 ~1.5 周仍跑不通单 doc 往返,即判 no-go 转自建 Yjs-on-VPS,不无限投入(防 R-1 拖垮排期)。门槛值待用户确认。
2. **relay 语言选型的拍板时机**:04 openIssue 2 建议"P0 先用官方 Node relay 验证链路,relay 语言留到 P1"。本章把它绑在 M6 内部(P0 Node 兜底 → P1 决定是否复刻 Go)。但若团队/运维强约束只跑 Go(既定栈偏好),需在 S-2 阶段就预研 Go 复刻 secsync wire format 的工作量——该工作量当前未估,可能使 M6 区间再增 1–2 周。
3. **M5 单机版是否真的对外发布**:本章把 M5 设为"可发布止损点",但单机版无同步是否构成可上架的产品形态(还是仅内部里程碑)是产品决策,非技术决策。若决定 M5 不对外发,则止损点的"结构性保险"价值下降,R-11 缓解减弱——需用户拍板 M5 是真发布还是仅 checkpoint。
4. **spike 与 M0 的重叠程度**:甘特把 spike 与 M0 画成可重叠,但单人无法真并行——实际是上下文切换。是否严格串行(spike 全做完再 M0,更慢但更专注)还是边 spike 边搭 M0(快但易乱)取决于开发者偏好,影响前 4 周的实际进度,本章不强定。
5. **M7 双平台签名的证书获取前置期**:Apple Developer ID($99/年 + 审核)、Windows 代码签名证书(EV/OV,可能数天到数周签发)的获取有外部前置期,不在编码工作量内。若走正式签名,需在 M5 前就启动证书申请流程,避免 M7 卡在等证书。当前 memory 用 Self-Signed 兜底,正式分发是否升级到真证书待用户决定。
