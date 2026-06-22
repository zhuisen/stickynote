## 安全与威胁模型

> 本章是 stickynote 的安全宪法落地：完整威胁模型（资产 / 攻击者 / 攻击面 / 缓解矩阵）、E2EE 信任边界、密钥全生命周期（生成 / 派生 / 轮换 / 吊销 / 销毁），以及对 secsync"relay 不隐藏元数据"残余风险的明确可接受性结论。
> 全程遵守 [00-decisions.md](../00-decisions.md) 的宪法条款（D1–D4 / S1–S5）。凡与本章信任边界、密钥层级、威胁矩阵冲突的实现，视为安全 bug。
>
> **一句话定位**：信任锚在带外 SAS（不经 relay），明文域只在单台设备的进程内存（webview Yjs + Rust 临时 buffer），at-rest 由 OS-keychain 托管的分层密钥保护，传输由 secsync 的 AEAD + ED25519 双重保护；relay 是零信任、只见密文、但**承认看得到元数据**——这一残余面被显式纳入威胁模型并判定为可接受。
>
> 撰写本章前已 Read `00-decisions.md`、`02-system-architecture.md`（信任边界 ASCII 图、数据流）、`06-local-storage.md`（D4 密钥派生 §4 / 不变量 I1–I4 / 恢复矩阵）全文，本章与它们一致、不重复论证，只把安全面收口成一份可审计的威胁登记册。

---

### 1. 安全目标与非目标（先划清承诺什么、不承诺什么）

务实原则：单人开发者，不发明密码学，复用 clipsync `crypto.rs` 与 secsync 已验证的原语。安全目标按"必须保证 / 尽力而为 / 显式放弃"分三档。

| 档 | 目标 | 是否承诺 |
|---|---|---|
| **必须（C0）** | 便签正文 / 标题 / tag / 图片本体的**机密性**：relay、网络中间人、丢失的设备磁盘都拿不到明文 | ✅ 强承诺（E2EE + at-rest） |
| **必须（C0）** | **完整性 / 真实性**：对端只接受来自授权设备、未被篡改的更新（ED25519 验签 + AEAD tag） | ✅ 强承诺 |
| **必须（C0）** | **配对的抗 MITM**：恶意 relay 不能静默把自己或第三方设备加入同步组 | ✅ 强承诺（带外 SAS，S3） |
| **尽力（C1）** | 设备丢失后的**前向控制**：吊销该设备、轮换 group key，使其拿到的旧密钥不能再加入同步 | ✅ 承诺（吊销名册 + Gk 轮换；但旧密文若被该设备缓存，已读内容无法收回——见 §6） |
| **尽力（C1）** | **可用性 / 抗数据丢失**：本地库可丢弃，真值在云端密文 + 任一在线设备（I3） | ✅ 承诺（恢复矩阵 §6/§7） |
| **放弃（N0）** | **元数据隐私**：relay 看得到 Document ID 列表、各 doc 活跃度/帧数、blobId、密文长度、客户端公钥、secsync clock | ❌ 显式放弃（secsync 设计如此，§9 给可接受性结论） |
| **放弃（N0）** | **流量分析 / 时序匿名**：relay 能观察"谁在何时改了哪个 doc 房" | ❌ 显式放弃（不引入 mixnet/cover traffic，过度设计） |
| **放弃（N0）** | **抗被入侵设备的明文读取**：攻击者取得已解锁、运行中的设备 root，能读进程内存里的明文 | ❌ 端点沦陷不在 E2EE 威胁模型内（这是所有 E2EE 系统的共同边界） |
| **放弃（N0）** | **服务端托管的密钥恢复**：无任何服务端持有可解密用户数据的密钥 | ❌ 显式放弃（零知识取舍，§5 详述代价） |

> **承诺边界的一句话**：我们保护"静止的数据"（at-rest）与"传输中的数据"（in-transit）与"中转方"（relay）；我们不保护"一台已被攻陷、正在运行、已解锁的设备"，也不向 relay 隐藏"有活动在发生"这一事实。

---

### 2. 信任边界（E2EE 的核心：谁可信、谁不可信）

信任分四级。跨过 WebSocket 进入 relay 即从"可信明文域"进入"零信任密文域"。配对信任锚走带外 SAS，**不经过 relay**（S3）。

```
┌─────────────────────────── 单台设备（同一进程） ───────────────────────────┐
│  ★ 可信明文域 (TRUSTED PLAINTEXT)                                          │
│                                                                            │
│   webview (WKWebView/WebView2)        Rust 核心 (tauri::App)               │
│   ├─ 活的 Y.Doc（明文正文/标题/tag）   ├─ KeyHierarchy（KEK/db_key 在内存） │
│   ├─ 明文图片像素                       ├─ SQLCipher 已解锁连接（明文视图） │
│   └─ secsync 在此 AEAD 封装/解封        └─ blob 明文（临时 buffer，喂 <img>）│
│                                                                            │
│  信任假设：OS 进程隔离有效；设备未被 root 级攻陷；用户已认证登录            │
└───────────────────────────────────┬────────────────────────────────────────┘
                                     │  ← OS keychain 边界（半可信：见下）
                       ┌─────────────┴──────────────┐
                       │  ☆ OS keychain (TRUSTED)    │  存 DEK（设备根密钥）
                       │  macOS Keychain /           │  绑用户登录态 + 可选 TouchID
                       │  Windows DPAPI/Cred Manager │  不随 iCloud Keychain 上云
                       └─────────────────────────────┘
═══════════════════════ 信任边界（WebSocket 出口）═══════════════════════════
                                     │  只有密文 + 不可避免的路由元数据
                                     ▼
                       ┌─────────────────────────────┐
                       │  ✗ 不可信域 (UNTRUSTED)      │
                       │  VPS relay (Go, stateless)   │  无密钥 · 无明文 ·
                       │  网络中间人 / TLS 终止点      │  可见元数据=docId/活跃度/
                       │  ISP / 旁观者                 │  blobId/ct长度/pubkey/clock
                       └─────────────────────────────┘

带外信任锚（不经 relay）：配对时设备 A 与设备 B 通过人眼比对 SAS 短码 / 扫二维码建立信任
```

**三条信任假设（写死，违反即超出本模型）**：

1. **本地设备可信**：OS 进程隔离有效，设备未被 root/admin 级攻陷，磁盘加密（FileVault/BitLocker）作为额外纵深但**不依赖**它（我们自己整库加密）。已解锁运行中的设备内存里的明文不在保护范围（N0）。
2. **OS keychain 可信**：DEK 托管给 macOS Keychain（`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`）/ Windows DPAPI/Credential Manager。我们信任 OS 不把 DEK 泄露给其它本机进程、不随云同步外泄。这是"不自己发明密钥存储"的务实取舍（D4 理由 2）。
3. **relay 不可信**：relay 永不持有任何密钥、永不能解密、可能被攻陷或本身恶意。我们只信任它"尽力转发"，**不信任它的诚实性、保密性、名册权威**——成员变更必须由现有设备 ED25519 签名授权，不让 relay 当名册权威（S3，与 clipsync"relay 权威名册"在此处刻意不同）。

---

### 3. 资产清单（要保护什么）

威胁矩阵的行索引。按敏感度排序。

| ID | 资产 | 形态 / 位置 | 敏感度 | 一旦失守的后果 |
|---|---|---|---|---|
| A1 | 便签正文 / 标题 / tag 名 | webview 明文 / SQLCipher 密文 / secsync 传输密文 | 最高 | 用户私密内容泄露 |
| A2 | 图片 / 附件本体 | webview 明文像素 / `blobs/<id>.enc` 缓存密文 / relay blob 暂存密文 | 最高 | 同上（图片常含更敏感信息） |
| A3 | Group Key (Gk) | 内存（webview/Rust）/ `meta.group_key_wrapped`（被 KEK 封装） | 最高 | 持有者可解全部传输密文 + 可顶替成同步设备 |
| A4 | Local Master Key (KEK) | 内存（Zeroizing）/ `keys/kek.enc`（被 DEK + 可选口令封装） | 最高 | 持有者可解本地整库 + blob 缓存 |
| A5 | Device DEK | OS keychain | 最高 | 解开 KEK 封装的钥匙 |
| A6 | 设备 ED25519 身份私钥 | OS keychain（与 DEK 同托管）| 高 | 可伪造该设备签名的 update（冒充授权设备） |
| A7 | per-doc / per-blob 派生密钥 | 内存（用时 HKDF 现派生，不落盘）| 高 | 单 doc/单 blob 的密文可解 |
| A8 | recovery key / 助记词（§5）| 仅展示给用户、用户离线保管，**永不落盘** | 最高 | 持有者可在无任何旧设备时重建 KEK 接管 |
| A9 | 设备名册（devices 表）| SQLCipher 密文 + 各条带现有设备签名 | 中 | 名册被篡改 → 可能伪造"授权设备"记录 |
| A10 | 元数据（docId/活跃度/blobId/clock/pubkey）| relay 可见（明文路由字段）| 低-中 | 泄露便签数量、改动节奏、创建时刻、设备数（§9）|

---

### 4. 威胁矩阵（资产 × 攻击者 × 攻击面 × 缓解）

攻击者按能力分级：**T1** 被动网络旁观者（ISP/Wi-Fi 嗅探）、**T2** 主动网络中间人（MITM，能改包/伪造 TLS）、**T3** 妥协/恶意 relay（看到所有过它的流量但无密钥）、**T4** 物理获得离线设备（丢失/被盗，设备已锁屏/关机）、**T5** 供应链攻击者（污染依赖/构建产物）、**T6** 端点入侵者（取得运行中已解锁设备，**N0 范围外，仅列纵深**）。

| # | 威胁 | 攻击者 | 攻击面 | 受威胁资产 | 缓解 | 残余风险 |
|---|---|---|---|---|---|---|
| **TM-1** | relay 妥协，尝试读正文/图片 | T3 | relay 收到的所有 secsync 帧 + blob 暂存 | A1 A2 | secsync 帧体 = XChaCha20-Poly1305-IETF AEAD 密文（per-doc/per-blob key，HKDF(Gk,·)）；blob = 密文上传，blobId=hash(ct)；relay 无 Gk/KEK → 数学上不可解 | relay 仍见**元数据**（A10）→ §9 |
| **TM-2** | relay 篡改/注入伪造 update | T3 | 转发的 update 帧 | A1 完整性 | 每帧 ED25519 签名（发送设备身份，S3）；对端先验签再解密，签名失败丢弃；AEAD tag 防密文篡改 | relay 可**丢弃/重排**帧（可用性攻击，非机密性）→ §8 重放 |
| **TM-3** | relay 重放旧 update / 回滚 doc | T3 | 重发历史密文帧 | A1 完整性 | secsync clock（per-doc 单调）+ Snapshot 基线；对端按 clock 拒绝过期/乱序帧；CRDT 幂等（重复 apply 同一 update 无副作用） | relay 可"卡住"某 doc 不前进（可用性）→ 用户可见"未同步" |
| **TM-4** | relay 伪造名册 / 静默加新设备 | T3 | 成员变更帧 | A3 A9 | 成员变更需**现有授权设备 ED25519 签名**（S3）；relay 不是名册权威；新设备非经带外 SAS 不持 Gk | relay 可隐藏一条合法的"已撤销"广播 → 撤销传播延迟（§6） |
| **TM-5** | 被动网络嗅探 | T1 | TLS 隧道外的包 | A1 A2 A10 | **双层**：TLS（wss://，Caddy/nginx 反代，复用 clipsync 部署）封传输；E2EE 封内容。即使 TLS 被剥离，内容仍是 E2EE 密文 | 同 A10 元数据；包大小/时序可被旁观 |
| **TM-6** | 主动 MITM（伪 relay / 伪 TLS） | T2 | TLS 握手 + WS 连接 | A1 A3 | TLS 证书校验（系统信任链）；**关键**：即使 TLS 被攻破，MITM 拿到的也只是 E2EE 密文；要"加入同步组"必须过带外 SAS（看不到、改不了 SAS 比对），MITM 无法静默入组 | TLS 降级 + 拒绝服务（可用性） |
| **TM-7** | 配对时 MITM（中间人冒充对端设备） | T2 T3 | 首次配对的 X25519 ECDH 交换 | A3 | X25519 ECDH 协商共享密钥 + **SAS 认证**：双方人眼比对短数字串/二维码，SAS = 两端公钥 + 会话上下文的 commitment 派生；MITM 改了交换 → 两端 SAS 不一致 → 用户中止（S3，复用 clipsync 双向 key confirmation 范式） | 用户**不比对就确认**（社会工程）→ UI 强制比对、不可跳过（§5） |
| **TM-8** | 设备丢失/被盗，攻击者读磁盘 | T4 | `store.db` / `blobs/*.enc` / `keys/kek.enc` | A1 A2 A4 | 整库 SQLCipher 加密（db_key←KEK）；blob 缓存 per-blob key 加密；KEK 被 DEK 封装，DEK 在 keychain（`WhenUnlockedThisDeviceOnly`，设备锁屏/关机时 keychain 不可读）；磁盘上无任何明文（I2） | 若设备**已解锁且运行中**被夺（T6，N0）→ 内存明文可读；若用户无锁屏密码 → keychain 防护弱化 |
| **TM-9** | 丢失设备事后仍能同步/解新内容 | T4→T3 | 被盗设备用缓存的 Gk 继续连 relay | A1 A3 | **远程吊销**：任一在线设备签发"撤销设备 X"名册变更 → **轮换 Gk**（X25519 重协商，新 Gk 不发给被撤设备）→ 此后新 update 用新 Gk，被盗设备拿不到 | 被盗设备**已缓存的旧密文/旧 Gk** 不可收回（前向不保护已读，C1 边界，§6） |
| **TM-10** | 暴力破解本地库（离线字典攻击） | T4 | `keys/kek.enc` 的口令封装（若用户设了应用口令） | A4 | KEK 的口令封装走 **Argon2id**（m=64 MiB, t=3, p=1，OWASP 区间）；DEK 封装路径无口令、靠 keychain 硬件级保护 | 弱口令仍可被暴破（§10 强度分析）；无口令时安全完全依赖 keychain/OS 登录 |
| **TM-11** | 供应链：secsync(beta)/依赖 CVE/恶意 Tauri 插件 | T5 | `npm`/`cargo` 依赖树、构建产物 | A1 A3 全栈 | 依赖锁定（lockfile）+ 周期 `dep-audit`/`npm audit`/`cargo audit`；secsync 锁版本 v0.5.0 且藏在 `SyncProvider` 后（S4）可替换；Tauri allowlist 最小化 capability；产物签名 + notarization（macOS）/MSVC 自包含（Windows）| secsync 未经第三方大规模审计（§11 专节）；构建机本身被攻陷不在防护内 |
| **TM-12** | 密钥丢失导致数据不可恢复 | —（非攻击，可用性）| keychain 清空 / kek.enc 损坏 / 忘口令 / 无在线设备 | A1 可用性 | 恢复矩阵（§6/§7）：本地库可丢弃，真值在云端密文 + 在线设备；**recovery key（§5）**作为"无任何旧设备"时的最后凭据 | 同时丢失"所有设备 + recovery key + 无在线设备" → 数据**永久不可恢复**（零知识的固有代价，§5） |
| **TM-13** | 已知图片指纹攻击（relay 比对已知图 hash） | T3 | blobId | A2 | blobId = `hash(ciphertext)` 而非 `hash(plaintext)`（D3）；同图在不同组用不同派生 key 加密 → 密文不同 → blobId 不同 → relay 无法用明文图 hash 库匹配 | 同组内同图去重 → relay 知"组内两条便签引用同一 blob"（弱关联，可接受） |
| **TM-14** | awareness 泄露光标/在线状态明文 | T3 | `tiptap-extension-y-awareness` 经 relay 中转的状态 | A1（光标位置）A10（在线）| awareness 走 secsync 的 awareness 加密路径（E2EE），relay 只见密文 | "某 doc 房此刻有人在线"这一**在线事实**仍属 A10 元数据（不可避免） |
| **TM-15** | 端点入侵读运行内存（纵深，非承诺）| T6 | 进程内存明文 | A1–A7 全部 | **N0 范围外**。纵深措施：`Zeroizing` 抹除用完的密钥；KEK/db_key 不长驻多于必要；锁屏自动 lock（清内存密钥，下次需重 unlock）| 接受：任何 E2EE 系统都防不住已 root 的活设备 |

---

### 5. 密钥分发与配对（E2EE 最薄弱点：首次信任建立）

E2EE 系统的薄弱点几乎总在"首次配对"。relay 不可信，故信任锚必须带外（S3）。本节把 TM-7 的防护展开成可实现的流程。

#### 5.1 配对流程（带外 SAS + X25519 ECDH）

```
设备 A（已在组，持 Gk）                      设备 B（新设备）
   │                                            │
   │ 1. 各自生成 ephemeral X25519 keypair (eA/eB)，B 已有长期 ED25519 身份 idB
   │                                            │
   │ 2. 经 relay 交换 ephemeral 公钥 epkA ←→ epkB（relay 可见但改不了——见步 4）
   │◄──────────────── epkB ─────────────────────┤
   ├──────────────── epkA ─────────────────────►│
   │                                            │
   │ 3. 双方 ECDH: ss = X25519(e_self, epk_peer)；HKDF(ss) → 配对会话密钥 + SAS 种子
   │                                            │
   │ 4. ★带外认证★ 双方各自从 (epkA‖epkB‖ctx) 算 SAS（6 位数字 / 二维码）
   │    设备 A 屏幕显示 SAS_A；设备 B 屏幕显示 SAS_B
   │    用户人眼比对 SAS_A == SAS_B（或 B 扫 A 的二维码）
   │    ── 若 MITM 改了 epk → 两端 SAS 不同 → 用户中止（TM-7 防护核心）──
   │                                            │
   │ 5. 比对一致 → A 用配对会话密钥 AEAD 封装 Gk + 组元数据 → 发给 B
   │──────────── seal(sessionKey, {Gk, group_id, 现有 devices 名册}) ─────►│
   │                                            │
   │ 6. A 把 B 加入名册：devices += {idB.pub, added_by_sig=Sign(idA, "add idB")}
   │    广播名册变更（带 A 的 ED25519 签名，TM-4 防伪）
   │                                            │
   │ 7. B 解出 Gk → 派生 per-doc/per-blob key → 开始同步；B 本地生成自己的 KEK/DEK（at-rest 独立，I4）
```

**关键不变量**：
- **SAS 比对不可跳过**：UI 上"确认配对"按钮在用户主动表示"两端短码一致"前禁用；不提供"跳过验证"选项（防 TM-7 社会工程）。
- **Gk 只在 SAS 认证通过后才传**：步 5 在步 4 之后，恶意 relay 改了 epk 会被 SAS 拦在步 4，拿不到 Gk。
- **新设备 at-rest 密钥本地独立生成**（步 7）：B 的 KEK/DEK 不从 A 导入（I4 分离）；B 只从配对拿传输 Gk。换言之配对**只传传输层信任**，本地 at-rest 链各机独立。

#### 5.2 密钥恢复（recovery key / 助记词，无服务端托管的取舍）

零知识架构（N0：无服务端持有可解密钥）的代价是"忘了就没了"。我们用 **recovery key** 兜底，但明确其取舍。

| 方案 | 机制 | 取舍 | 决策 |
|---|---|---|---|
| **A. 服务端托管恢复**（被否） | 服务端存可解密用户数据的密钥 | 违反零知识（N0）；relay 一旦妥协即全盘失守 | ❌ 不做 |
| **B. recovery key（选）** | 首次建组时生成一个高熵 recovery key（256-bit，编码成 BIP39 风格助记词 24 词 / 或一串 base32），**只展示给用户一次**，用户离线抄写保管 | 用户须自己保管；丢了无法找回 | ✅ 采用 |
| C. 纯"靠另一台在线设备"恢复 | 无 recovery key，丢全部设备即丢数据 | 体验差（多设备用户尚可，单设备用户灾难） | 作为 B 的补充，非替代 |

**recovery key 如何工作**：

```
建组时（设备 A 首次成为组的第一台）：
  1. 生成 256-bit 随机 recovery_secret  R
  2. 用 R 派生一个 recovery KEK-wrap key：rwk = HKDF(R, "recovery-kek-wrap")
  3. 用 rwk AEAD 封装一份 {Gk, group_id, 名册根签名公钥} → recovery_blob
  4. recovery_blob 上传到 relay（密文，relay 不可解，只是存第二份密文备份）
  5. R 编码成 24 词助记词，全屏展示，要求用户抄写确认（输入校验位）；R **永不落盘、永不上云、内存用完即 Zeroizing 抹除**（A8）

无任何旧设备时恢复（新设备 + 助记词）：
  1. 用户在新设备输入 24 词 → 还原 R
  2. 新设备从 relay 拉 recovery_blob → rwk = HKDF(R, ...) → 解出 Gk + 组信息
  3. 新设备生成自己的 ED25519 身份，但**入组仍需现有逻辑**：因无旧设备签名，
     recovery 路径用 R 派生的"恢复授权密钥"作为名册根，自签入组（这是预先在步 3 埋的根签名权限）
  4. 拿到 Gk → 从云端拉全部 doc 密文 → 重建本地库（I3：本地库本就可丢弃重建）
```

**显式取舍声明（写进产品 UI 与本章）**：
- recovery key 是**用户对自己数据可恢复性负全责**的凭据。丢失"所有设备 + recovery key + 无任何在线设备" = 数据**永久不可恢复**。这是零知识 E2EE 的固有代价，不接受任何"客服找回"后门（任何后门都等于给 relay 一把万能钥匙，违反 N0）。
- UI 在建组时**强制**用户抄写并回填校验，不允许"稍后设置"地跳过（否则单设备用户首次丢机即灾难）。
- recovery_blob 上传 relay 是"第二份云端密文备份"，与 I3"本地库可丢弃、真值在云端密文"一致；relay 仍只见密文。

---

### 6. 设备丢失 / 被盗的完整应对（at-rest + 远程吊销 + Gk 轮换）

TM-8/TM-9 的展开。分"设备锁屏/关机被盗"（at-rest 防护生效）与"事后阻止继续同步"（远程吊销）两层。

```
设备丢失，攻击者拿到磁盘
  ├─ 设备锁屏/关机：
  │    store.db 整库 SQLCipher 密文 ✔  blobs/*.enc per-blob 密文 ✔
  │    keys/kek.enc 被 DEK 封装，DEK 在 keychain (WhenUnlockedThisDeviceOnly)
  │      → 锁屏/关机时 keychain 不可读 → 无 DEK → 解不出 KEK → 解不出库
  │    ✅ 静态数据安全（前提：用户有 OS 登录密码 / FileVault/BitLocker；无密码则 keychain 防护弱）
  │
  └─ 设备已解锁运行中被夺（T6，N0）：内存明文可读 → 超出 E2EE 承诺

事后：在任一其它在线设备上「远程吊销被盗设备」
  1. 现有设备签发名册变更：devices[X].revoked_at = now，带 ED25519 签名（TM-4）
  2. 广播吊销 → 其它设备拒绝此后来自 X 签名的 update（验签时查 revoked_at）
  3. ★轮换 Group Key★：现有在线设备重跑 X25519 协商出 Gk'，把 Gk' 只封装发给「未撤销」设备
     （被撤设备 X 不在分发名单 → 拿不到 Gk'）
  4. 此后所有新 snapshot/update 用 Gk' 派生的 per-doc key 加密 → X 即使重连 relay 也解不了新内容
  5. recovery_blob 用 Gk' 重新封装上传（旧 recovery_blob 作废）

前向边界（C1 诚实声明）：
  - X 在被吊销前已缓存到本地的旧密文 + 旧 Gk → 已读内容无法事后收回（任何 E2EE 都如此）
  - 轮换只保护「轮换之后」的新内容前向安全
  - relay 可能延迟/丢弃吊销广播（TM-4 残余）→ 吊销传播非实时，但 Gk 轮换后被撤设备自然解不了新内容（双保险：名册拒收 + 密钥隔离）
```

**Gk 轮换的实现约束**：Gk 轮换 ≠ 重新全员配对。复用 §5.1 的 X25519 协商，但在已互信的现有设备间进行（它们已有彼此 ED25519 身份，可直接签名认证，无需再走 SAS 带外）。轮换是 §8 密钥生命周期"轮换"的一个触发场景。

---

### 7. 重放 / 篡改防护（ED25519 签名 + secsync clock）

TM-2/TM-3 的展开，把"完整性 + 真实性 + 抗重放"三件事钉死。

| 防护 | 机制 | 防住什么 | 实现位置 |
|---|---|---|---|
| **真实性** | 每个 snapshot/update 帧由发送设备 ED25519 私钥签名；对端用名册里该设备公钥验签 | relay/MITM 伪造来源（TM-2）；已撤销设备（验签时查 revoked_at，TM-9） | secsync 签名层（S3 喂身份） |
| **完整性** | XChaCha20-Poly1305-IETF 的 Poly1305 AEAD tag | 密文被篡改（任何 bit 翻转 → tag 校验失败 → 丢弃） | secsync AEAD 封装 |
| **抗重放/回滚** | secsync per-doc clock 单调 + Snapshot 基线；对端拒绝 clock 低于已知水位的帧 | relay 重发旧帧、回滚 doc 到旧态（TM-3） | secsync clock + 对端水位检查 |
| **重复幂等** | Yjs CRDT 的 update 幂等：同一 update 重复 apply 无副作用（CRDT 结构保证） | relay 重发同一帧造成的状态错乱 | Yjs `applyUpdate` |
| **nonce 唯一** | XChaCha20 的 24-byte nonce（随机或计数器，per-key 不复用） | nonce 复用导致的 keystream 重用攻击 | secsync 加密层（复用 clipsync 范式：每帧新 nonce） |

**验证顺序（对端收帧，必须先验签后解密）**：

```
收到帧 {type, docId, seq, ct, sig, pubkey}
  1. 查名册：pubkey ∈ devices 且 revoked_at IS NULL？否 → 丢弃（TM-9）
  2. ED25519 verify(pubkey, sig, 帧规范化字节)？失败 → 丢弃（TM-2）
  3. clock/seq 检查：是否 ≥ 该 doc 已知水位？是过期/重放 → 丢弃（TM-3）
  4. AEAD_open(per_doc_key=HKDF(Gk, "doc:"||docId), ct)？tag 失败 → 丢弃（完整性）
  5. 得到 Yjs update 字节 → Y.applyUpdate（幂等，CRDT 合并，无 LWW 丢数据）
```

> **顺序不可调换**：先验签（廉价、挡掉伪造/撤销设备）再解密（较贵）。AEAD tag 校验失败也丢弃。任何一步失败都静默丢帧 + 记审计日志（不向 relay 回错误细节，避免 oracle）。

---

### 8. 密钥生命周期（生成 / 派生 / 轮换 / 吊销 / 销毁）

把 §3 的密钥资产（A3–A8）的全生命周期钉成可审计表。密钥派生链已在 [06-local-storage.md §4](06-local-storage.md) 定义，本节补"生命周期事件"维度。

| 密钥 | 生成 | 派生来源 | 存储 | 轮换 | 吊销 | 销毁 |
|---|---|---|---|---|---|---|
| **Gk**（A3，传输 group key）| 建组时 X25519 ECDH（S3）| ECDH 共享密钥 → HKDF | `meta.group_key_wrapped`（被 KEK 封装）+ 内存 | 设备吊销时轮换（§6）；可周期主动轮换（可选）| 整组解散时弃用 | 轮换后旧 Gk 从内存 Zeroizing 抹除；封装条目覆盖 |
| **per-doc key**（A7）| 用时现派生 | `HKDF(Gk, "doc:"‖docId)` | **不落盘**，每次用时算 | 随 Gk 轮换自动更新（HKDF 输入变） | 随 Gk | 用完 Zeroizing |
| **per-blob key**（A7）| 用时现派生 | `HKDF(Gk, "blob:"‖blobId)` | 不落盘 | 随 Gk 轮换 | 随 Gk | 用完 Zeroizing |
| **KEK**（A4，本地 master）| 首启随机生成（per-install，256-bit）| CSPRNG（OS rng）| `keys/kek.enc`（DEK 封装 + 可选口令封装）+ 内存 Zeroizing | `rotate_kek()`：重封装 db_key/blob（独立于 Gk，D4）| 设备弃用/重装 | drop 即 Zeroizing；重装时旧 kek.enc 删除 |
| **DEK**（A5，设备根）| 首启随机生成（256-bit）| CSPRNG | **OS keychain**（`WhenUnlockedThisDeviceOnly`，不上云）| 可重生成（伴随 KEK 重封装）| 设备弃用时从 keychain 删 | 删 keychain 条目 → KEK 不可解（触发重配对/口令路径，I3）|
| **db_key**（内容密钥）| 用时派生 | `HKDF(KEK, "sqlcipher")` | 不落盘（喂 SQLCipher PRAGMA）| 随 KEK 轮换 | 随 KEK | Zeroizing |
| **blob_cache key**（内容密钥）| 用时派生 | `HKDF(KEK, "blobcache:"‖blobId)` | 不落盘 | 随 KEK | 随 KEK | Zeroizing |
| **ED25519 设备身份**（A6）| 首次安装生成长期 keypair | OS rng | 私钥 OS keychain（与 DEK 同托管）；公钥进名册 | 一般不轮换（长期身份）；泄露则吊销该设备重生成新身份重入组 | 设备吊销时名册标 revoked_at | 设备弃用删 keychain 私钥 |
| **recovery_secret R**（A8）| 建组时随机（256-bit）| CSPRNG | **永不落盘**，仅展示助记词给用户离线保管 | Gk 轮换后 recovery_blob 重封装（R 不变，除非用户主动重置）| 用户主动重置 recovery key | 内存用完 Zeroizing；重置则旧 recovery_blob 作废 |
| **应用口令派生 key**（可选）| 用户设口令时 | `HKDF(Argon2id(pw, salt), "kek-wrap")` | 不落盘（盐存 kek.enc）| 改口令即重派生重封装 | 取消口令保护即移除 wrap_by_pw | Zeroizing |

**生命周期关键规则**：
1. **所有内容密钥（per-doc/per-blob/db_key/blob_cache）都是"用时 HKDF 现派生、不落盘"**——磁盘上只有 Gk（被 KEK 封装）、KEK（被 DEK 封装）、DEK（keychain）三个根/中间密钥的封装态。
2. **Gk 与 KEK 两条链独立轮换**（D4/I4）：吊销设备轮换 Gk 不必动 KEK；本地库迁移轮换 KEK 不必动 Gk。单点泄露不双杀（D4 理由 1）。
3. **销毁一律用 `zeroize`/`Zeroizing`**：Rust 端所有密钥类型包 `Zeroizing<[u8;32]>`，drop 即抹内存（防 swap/core dump 残留）。
4. **DEK/ED25519 私钥用 `WhenUnlockedThisDeviceOnly`**：绝不随 iCloud Keychain 上云（根密钥上云等于把信任锚交给 Apple，违反 N0 精神）。

---

### 9. relay 元数据不隐藏的残余风险与可接受性结论

这是 secsync 设计的**显式特性**（"relay 只见密文但不隐藏元数据"），不是缺陷，但必须诚实纳入威胁模型并给可接受性结论（N0）。

#### 9.1 relay 究竟能看到什么（精确清单）

| 元数据 | 暴露内容 | 推断出什么 | 缓解（已做的） |
|---|---|---|---|
| Document ID 列表 | 每个 doc 房的 UUIDv7 | 便签**数量**；UUIDv7 时间前缀 → 各便签**大致创建时刻**（S1 承认）| ID 不含明文语义（随机尾部不可枚举）；正文/标题全 E2EE |
| 各 doc 活跃度 / 帧数 / clock | 哪个房此刻在动、改了多少次 | 用户**编辑节奏**、哪条便签最活跃、在线/离线时段 | 不可避免；不引入 cover traffic（过度设计） |
| blobId（=hash(ct)）| 密文哈希 | 有多少张图、同组内哪些便签共享同图（TM-13 残余） | blobId=hash(**密文**)，防已知明文图指纹（D3/TM-13）|
| ct 长度 | 每帧/每 blob 密文字节数 | 便签**大致长度**、图片**大致大小** | 不做 padding（务实；padding 成本高、收益边际） |
| 客户端 ED25519 公钥 | 各设备身份公钥 | 这个组有**几台设备**、各设备活跃模式 | 公钥本就需公开（验签用）；不泄露私钥 |
| 连接 IP / 时序 | 谁从哪连、何时连 | 用户**地理位置**、在线时段（TLS 外层） | TLS 封内容，但 IP/时序属网络层，relay/ISP 可见 |

#### 9.2 可接受性结论

**结论：可接受，但必须显式告知用户。**

理由链：
1. **机密性（C0）完整保住**：所有"内容"（正文/标题/tag/图片本体/光标位置）全 E2EE，relay 数学上不可解。泄露的全是"有活动在发生"这一类**元数据**，不含任何业务内容。
2. **威胁模型匹配真实威胁**：本 app 的现实威胁是"VPS 被入侵/relay 提供方好奇"，而非"国家级对手做流量分析"。对前者，密文 + 不可解元数据已足够；对后者（mixnet/cover traffic 级别防护）是**过度设计**，单人开发者养不起，且用户群不需要（违反务实原则即是更大的失败）。
3. **缓解到位且无更优低成本方案**：ID 随机不含明文（S1）、blobId=密文 hash（TM-13）、内容全加密——这些把元数据面压到了"secsync 模型的理论下限"。再往下（padding、cover traffic、ID 频繁轮换）的边际收益远低于复杂度成本。
4. **可替换性兜底**：若未来对元数据隐私有更高要求，`SyncProvider`（S4）允许换成元数据更少的同步后端，编辑器/存储/UI 不动。

**行动项**：在产品的隐私说明（about/设置页）用一句话诚实告诉用户——"我们的服务器看不到你便签的任何内容，但能看到你有多少条便签、何时编辑、有几台设备。"（不夸大成"零元数据"。）

---

### 10. at-rest 密码强度分析

TM-10 的展开。回答"本地库被离线攻击时能扛多久"。

| 防护层 | 密钥/口令 | 强度 | 离线攻击成本 |
|---|---|---|---|
| **默认路径（无应用口令）** | KEK 被 DEK（256-bit 随机）封装，DEK 在 keychain | DEK 是 256-bit CSPRNG 随机 → **不可暴破** | 攻击者**拿不到 DEK**（在 keychain，锁屏不可读）→ 整库不可解。安全完全锚定在 OS keychain + OS 登录密码强度 |
| **可选路径（用户设了应用口令）** | KEK 额外被 `Argon2id(pw)` 派生密钥封装 | 取决于**用户口令熵** × Argon2id 工作因子 | Argon2id m=64 MiB, t=3, p=1：每次猜测需 ~64 MiB 内存 + 数十 ms → GPU/ASIC 暴破被内存硬度严重拖慢 |

**Argon2id 参数选择（OWASP 桌面区间）**：
```
m = 65536 KiB (64 MiB)   ← 内存硬度，抗 GPU/ASIC 并行
t = 3 (iterations)        ← 时间成本
p = 1 (parallelism)       ← 桌面单用户，无需并行
变体 = Argon2id           ← 抗侧信道 + 抗 GPU 的折中
```

**强度结论**：
- **默认无口令时**：安全 = OS keychain + OS 登录密码强度。若用户设备无登录密码（macOS 自动登录 / Windows 无密码账户），keychain 防护弱化 → at-rest 防护退化。**缓解**：首启检测并建议用户启用 OS 登录密码 + 提供"应用口令"选项作为不依赖 OS 的纵深。
- **设了应用口令时**：弱口令（<8 位、字典词）仍可被 Argon2id 暴破，只是慢。**缓解**：UI 在设口令时做强度提示（不强制，避免体验灾难），并说明"应用口令是离线攻击的最后一道防线"。
- **不引入"口令即一切"的单点**：应用口令是**额外**封装层（双封装，DEK 与口令任一可解 KEK，见 06-local-storage §4），不是唯一路径——避免"忘口令 = 锁死"（DEK 在时仍可无感解锁并重设口令）。

---

### 11. 供应链安全（secsync beta / 依赖 CVE / Tauri 插件可信）

TM-11 的展开。单人开发者无法审计整个依赖树，但可做"低成本高杠杆"的防护。

| 风险 | 具体面 | 缓解（务实、可执行）|
|---|---|---|
| **secsync 是 beta（最大单点）** | 单作者、~230 stars、未经第三方大规模安全审计；v0.5.0 | (1) `SyncProvider` 抽象层（S4）使其**可替换**——任何文件不得直接 import secsync，停更/出洞可换自建 Yjs-on-VPS（marklite 经验）；(2) 锁死版本，升级前 review changelog/diff；(3) 生产前对其加密路径（AEAD/签名/nonce 管理）做一次定向 code review（重点：nonce 是否每帧唯一、签名是否覆盖全部可篡改字段、clock 单调实现）；(4) 把它当"不完全可信组件"对待——对端解密前的验签/clock 检查（§7）是我们自己的第二道防线，不完全依赖 secsync 内部 |
| **依赖 CVE（npm/cargo）** | Yjs/Tiptap/ProseMirror/rusqlite/SQLCipher/argon2/keyring 等传递依赖 | (1) lockfile 锁定 + CI/本地周期 `npm audit` / `cargo audit` / `dep-audit`（发版前安全检查必跑）；(2) 关键密码学依赖（argon2/x25519-dalek/ed25519-dalek/chacha20poly1305）优先选维护活跃、被广泛审计的 RustCrypto/dalek 生态；(3) 不引非必要依赖（攻击面最小化）|
| **Tauri 插件 / capability** | Tauri allowlist 给前端的能力（fs/shell/http 等） | (1) **最小 capability**：只开实际用到的 command，关闭 `shell`/任意 `fs`/任意 `http`；(2) 自定义 `stickynote-blob://` scheme handler 严格校验 blobId 格式（防路径穿越）；(3) IPC command 输入在 Rust 边界验证（blobId/docId 必须是合法 UUIDv7/hash 格式，拒绝非法）|
| **构建产物完整性** | 分发的二进制被替换 | (1) macOS：Developer ID 签名 + notarization（防 ad-hoc 身份不稳 + Gatekeeper）；(2) Windows：MSVC via cargo-xwin + crt-static 自包含（无外部 DLL 注入面）+ 签名（若有证书）；(3) 发布产物附 checksum |
| **构建机/开发机被攻陷** | 源头投毒 | 超出单人现实防护范围，诚实列为残余风险；缓解仅靠"开发机本身的卫生 + secret-hygiene 扫描防密钥泄露" |

> **secsync 风险的核心态度**：锁定它，但**不把全部安全押在它上**。我们自己在对端做验签 + clock + AEAD 三重检查（§7），即使 secsync 内部某处有瑕疵，"接受伪造/重放帧"也需要同时绕过我们这层——这是纵深防御。生产前的定向 review 是把这个 beta 依赖"降险到可上线"的关键一次性投入。

---

### 12. 自洽性回查（对照宪法条款）

| 宪法条款 | 本章如何满足 |
|---|---|
| 1. CRDT=Yjs，Rust 不解析字节 | 信任域内明文只在 webview Y.Doc / Rust 临时 buffer；持久化的全是密文，Rust 不解析（§2/§7 验证顺序产出 Yjs 字节交 webview apply）|
| 2. 每便签独立 doc + index doc | relay 按 docId 分房 → 元数据面是 per-doc（A10/§9）；ID=UUIDv7 不含明文（TM-13/S1）|
| 3. 图片=加密 blob+引用 | A2/TM-1/TM-13：blob 密文上传、blobId=hash(ct)、per-blob key 派生；缓存 per-blob key 加密不进库 |
| 4. 密钥两层、同源分离、HKDF 派生 | §8 全生命周期表 + §2 信任边界：Gk(传输)/KEK(at-rest) 独立轮换，单点不双杀（I4/D4）|
| 5. 单 SQLCipher + blob 缓存独立加密 | TM-8 at-rest 防护：整库 db_key←KEK，blob 缓存 per-blob key（§6/§10）|
| 6. tag 多对多、folder 单层 | 名册/tag 在已加密库内，relay 只见 index doc 密文（A1/§9）|
| 7. 同步走 SyncProvider 抽象 | secsync 藏在 provider 后（TM-11/§11），可替换降险（S4）|
| 8. 不照搬 LWW，并发走 CRDT | §7 步 5：Y.applyUpdate 幂等 + CRDT 合并，重放幂等不丢数据 |
| 9. relay 见元数据是已知威胁面 | §9 整节：精确清单 + 可接受性结论 + 用户告知 |

---

### 13. 本章对其它章的依赖与影响（crossRefs）

| 关系 | 章节 | 说明 |
|---|---|---|
| 依赖 | `00-decisions.md` | D1–D4 / S1–S5 全部条款是本章前提；威胁矩阵逐条映射到具体决策 |
| 依赖 | `02-system-architecture.md` | 信任边界 ASCII 图、数据流（本地编辑→加密→relay→对端）、relay per-doc 分房与 blob 暂存能力；§1 的 openIssue 5（awareness E2EE）在本章 TM-14 收口 |
| 依赖 | `06-local-storage.md` | D4 密钥派生链（§4）、不变量 I1–I4、恢复矩阵、Argon2id 双封装、`keychain WhenUnlockedThisDeviceOnly`——本章 §8/§10 引用并补"生命周期事件"维度，不重定义 |
| 影响 | 加密章（待写，约 05-crypto） | 本章 §5 配对/SAS/X25519 ECDH 流程、§7 验签顺序、§8 密钥生命周期是该章实现规约；`KeyHierarchy`、HKDF info 串约定与该章/存储章须统一为单一常量表 |
| 影响 | 同步章 / SyncProvider（S4） | §7 对端"先验签后解密"的检查、clock 水位、awareness E2EE（TM-14）须在 provider 实现里落地；secsync 帧的 docId/seq/clock 路由字段对齐（02 章 openIssue 1）|
| 影响 | relay 章（D3/02 章 4.2） | §9 元数据暴露清单 = relay 能力边界规约；relay 永不解密/永不 log 明文/blobId=hash(ct) 校验是 relay 实现红线 |
| 影响 | 产品/UI 章（01-product-spec） | §5.2 recovery key 强制抄写 UI、§9.2 隐私告知文案、§10 应用口令强度提示、§5.1 SAS 比对不可跳过——都是 UI 必须落地的安全交互 |
| 影响 | 打包/构建章 | §11 签名/notarization、MSVC crt-static、Tauri capability 最小化、checksum——构建产物完整性规约 |

---

### 14. 遗留待决问题（openIssues）

1. **secsync v0.5.0 的实际加密实现需定向 review**：本章假设 secsync 做到了"每帧 ED25519 签名覆盖全部可篡改字段 + per-key nonce 不复用 + clock 单调"。生产前必须读 secsync 源码核实这三点；若有缺口，在 `SyncProvider` 实现或对端检查层补齐。**这是 TM-11 最大未验证假设。**
2. **awareness 是否真走 E2EE**：TM-14 假设 `tiptap-extension-y-awareness` 的状态经 secsync awareness 加密路径中转。需核实 secsync 是否对 awareness 也加密（而非仅对 doc update 加密）；若 awareness 明文中转，则光标位置/选区会泄露给 relay（超出已承认元数据面），须在同步章修正或自行加密 awareness payload。
3. **Gk 轮换的"已读密文不可收回"边界对用户的呈现**：§6 诚实声明前向保护不覆盖已读内容。需在产品层决定如何向用户表达"吊销设备只防新内容，旧的它已经看过的收不回"——避免用户误以为吊销=远程擦除。
4. **无 OS 登录密码时 at-rest 退化的处理策略**：§10 指出无 OS 登录密码时 keychain 防护弱化。是"强制要求应用口令"还是"仅警告"待产品定（强制提升安全但伤体验，单人 app 倾向"强警告 + 默认建议开应用口令"，未拍板）。
5. **recovery_blob 在 relay 的可用性 vs 元数据**：§5.2 把 recovery_blob 存 relay 作第二份云端密文备份。这让 relay 多知道"该组存在一份恢复密文"。需评估是否改为"导出 recovery 包让用户自存"（更私密但体验差），还是接受这点额外元数据（倾向接受，与 §9 一致）。
6. **ED25519 身份私钥与 DEK 同存 keychain 的隔离**：A5/A6 都托管在 OS keychain。需确认两者是独立条目（独立可删/可轮换），且签名身份私钥的访问控制（是否需 TouchID）与 DEK 一致还是更严，待加密章定。
7. **secsync 名册权威 vs 本章"现有设备签名授权"的对齐**：S3/TM-4 要求成员变更由现有设备 ED25519 签名（不让 relay 当权威），但 secsync 自身的成员/信任模型是否原生支持这点未核实；若 secsync 默认信任 relay 的名册，需在其上自建签名名册层（与 clipsync"relay 权威名册"刻意分歧处）。
