# 两方设计评审（实现前最后一道闸）— 2026-06-19

**对象**：`docs/BUILD_PLAN.md` + `docs/00-decisions.md`（stickynote 富文本便签 app）
**两方**：Codex（gpt-5.5 via `omc ask codex`，跑自有 key）+ Claude（`code-modernization:architecture-critic`，opus，读真实方案文件）
**评审 brief**：`scratch/design_review_brief.md`
**Codex artifact**：`.omc/artifacts/ask/codex-*.md`

## 总判断（两方一致）
**可以开工**，方案质量高、决策自洽、风险登记完整。但开工前/开工第一步必须做两件事：(1) **修 D3 blob 加密设计**（真 bug）；(2) **先建纯 TS Yjs 核心 + 收敛 property 测试**（最便宜、最早证明 D1/D2/D3 正确性），再进 secsync。

## 收敛发现（两方都指）

### 🔴 BLOCKER-1 — D3 blob 加密不可实现（已修，见 00-decisions D3-AMENDED）
原 `Kblob = HKDF(Gk, plainHash)` + `plainHash` 不出本机 → 第二台设备解不开图片；残留 `HKDF(Gk, blobId)` 自相矛盾。
**两方同款修复**：random `blobKey + nonce` per blob，`blobId = BLAKE2b-256(密文)`，`{blobId,blobKey,nonce,mime,size,w,h}` 存进 E2EE 的 note doc 图片节点 metadata。放弃跨设备去重 → 删掉确定性 nonce 特例（§8.6）。**已写入 00-decisions.md D3-AMENDED，core 实现以此为准。**

### 🟠 HIGH-2 — SyncProvider 接口太薄（Codex 阻塞#2 / Claude P0-1）
只有 `openDoc/putBlob/getBlob` 不足以隔离 secsync。secsync 真实边界 = Document/Snapshot/Update/clock/proof/pending cursor。
**修复**：provider own `cursor / pendingChanges / activeSnapshotId / lastServerVersion / rosterEpoch` 为 opaque state，SQLite 只存 opaque provider state；加一套 **provider compliance tests**。否则换自建 Yjs-on-VPS 时业务层仍被 secsync 状态模型污染。→ core 的 `SyncProvider` 接口按此加厚。

### 🟠 HIGH-3 — D2 多 doc 必须严格懒加载 + 硬上限（Codex 逐问2 / Claude P0-2）
数百~上千便签可行，但**绝不**启动开 1000 个 Y.Doc + 1000 个 secsync session。
**硬约束**：常驻只开 `index doc + 可见/钉住/最近的少数 note doc`；活跃 note session 默认 **≤ 20**，后台 hydration 并发 3-5，LRU 关冷 doc。
**不变量（必须点名，否则重构易击穿）**：`index doc` 的 `updatedAt/titleSummary` 是**编辑设备回写的权威值**，不订阅 note doc 也能更新清单——这是懒加载成立的地基，写成 I-clause。

### 🟠 HIGH-4 — S-2 spike 必须验"双 doc 双 key 独立收敛 + 轮换后旧 key 解不开新 Snapshot"（Claude P0-1）
原 S-2 用"单 doc 固定 documentKey"验证，**绕过了真正押注的 per-doc 独立可控密钥模型**——通过也是假绿。secsync 若假设"一把稳定 documentKey 贯穿所有 doc"，则 D2+D4+撤销轮换整链塌、逼回单大 doc。
**Codex 补充**：S-2 还必须测 多 doc/断线重连/pending 持久化/authorized roster/撤销后拒收旧设备 update/抓帧确认明文边界；**客户端 apply 前也要用本地 E2EE 名册验 signer 公钥**，不能只靠 relay `hasAccess`。

### 🟢 OK-5 — D1 站得住（两方一致）
Yjs in webview + Rust 只存不透明字节 **优于** Rust 跑 Automerge-rs（后者经 Tiptap bridge 会造双真值源）。
**Caveat**：后台同步/compaction 需要隐藏 webview 或 worker runtime，**Rust 不能 headless 解析 CRDT**。

### 🟡 MED-6 — compaction 不能只靠 `mergeUpdates`（Codex 阻塞#3）
`Y.mergeUpdates` 不 GC 删除内容；真正压实 tombstone 需 Web Worker 里 `Y.Doc(gc=true)` + `encodeStateAsUpdateV2`。常规轻压实用 mergeUpdates，周期性/大 doc 走 gc snapshot。

### 🟡 MED-7 — secsync fallback「自建 Yjs-on-VPS」不是 1 周（Claude P2-2）
要维持 E2EE，需自实现 Snapshot 加密 + 签名链，**≥4-6 周**。诚实修正止损策略：S-2 跑不通 → **先发 M5 单机版、择期再战 secsync**，别冲自建坑（恰好契合 M5 止损点）。

### 🟡 MED-8 — 跨窗口 emit 回环（Claude P2-1）+ index doc 单点千便签膨胀（Claude P2-3）
emit 回环防护要从"约定级"升"结构级"+ 测试（3 窗 emit 风暴断言不重复落盘）。index doc 是全局常驻单点，S-0 顺手量 1000 NoteMeta 回灌耗时（>100ms 则 M5"秒开"有险）。

## 实现序（采纳两方共识，已调整）
**S-0（先做，1-2 天，纯 TS，无原生依赖）**：Yjs note 模型 + index 模型 + 修订后 blob envelope metadata + §13.2 收敛 property 测试（D1 marks 不丢格式 / D2 index 并发收敛 / U3 taskItem 并发 / 1000-note index 回灌基准）→ 拿到 D1/D2/D3 正确性布尔。
→ **S-2**（真实 secsync，按 HIGH-4 重写验收）→ **S-1≈S-3**（Tauri 持久化；SQLCipher×Windows 链接验证提前到第 1 周）→ **S-4**。

## S-0 实测结论（本轮已落地，`packages/core`，18/18 测试通过 + typecheck 干净）

实现 `@stickynote/core`（纯 TS，零原生依赖）：Yjs note 模型（`noteDoc.ts`）、index 模型（`indexDoc.ts`）、**修正后的 blob envelope**（`blob.ts`，D3-AMENDED）、加厚的 `SyncProvider` 接口（`syncProvider.ts`，HIGH-2）、`LoopbackHub` 多端模拟（`loopback.ts`，含 emit 回环守卫）。测试覆盖 §13.2 收敛 / blob 往返与防篡改 / index 并发 / 千便签基准。

实测三布尔：
- ✅ **收敛性成立**（200-run property + 多端 loopback + index 并发增删/墓碑）——D1/D2 正确性地基锁住，无分叉无损坏。
- ✅ **D3 修复验证**：第二台设备仅凭 note doc（E2EE）即可解密图片，relay 只见密文 + blobId；同明文两次加密产出不同 blobId（确认非 convergent）。
- ⚠️ **Yjs 富文本格式合并 LOSSY 已证实**（并发重叠加粗丢失非重叠延伸）——已 `it.fails` 钉为 tripwire，升级 D1-openIssue（详见 00-decisions D1-FINDING）。

附带发现：byte 级 update 相等不是可靠收敛 oracle（改用 toDelta + state vector）；index doc 1000 便签 = 166KB / 34ms 回灌（P2-3 解除）。

### 下一步（两方共识，未做）
- **S-2**（重写验收，HIGH-4）：真实 secsync **双 doc 双 key 独立收敛 + 轮换后旧 key 解不开新 Snapshot** + 500-doc 连接/内存量化 + 客户端名册验签。
- **S-4 拆分**（P1-3）：第 1 周先验 `rusqlite bundled-sqlcipher` × cargo-xwin × crt-static **链接通过**（决定第 6 章 at-rest 形态），WebView2 bootstrap 留后段。
- 之后才进 Tauri 外壳 + Tiptap 绑定（S-1/S-3）。
