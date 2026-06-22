# 桌面 app 两方代码评审 + 优化 — 2026-06-20

**对象**：`apps/desktop`（Tauri 2 桌面便签 app，本地持久化，已编译运行）
**两方**：Codex（gpt-5.5 via `omc ask codex`）+ Claude（`code-reviewer`，opus）
**brief**：`scratch/desktop_review_brief.md`；Codex artifact：`.omc/artifacts/ask/codex-*tauri*.md`
**测试校准**：`packages/core/test/persistence.test.ts`（5 例，验证 encode→存→读→decode 往返保形 + 图片密文往返解密 + 全量重写等价）→ 全套 **27/27 green**

## 总判断（两方一致）
原始实现**不能**直接作 M5 单机基线——两个 P0 是"重开不丢"承诺的硬伤。修掉 P0 + 防损坏 try/catch 后**即可作 M5 基线**。已全部修复并重编通过。

## 已应用修复（本轮优化）

| 严重度 | 共识问题 | 修复 |
|---|---|---|
| **P0** | `fs::write` 非原子 → 崩溃留半截文件 → 重开 `applyUpdate` 抛错白屏 | `atomic_write`（temp + `sync_all` + `rename`），`save_index/save_note/put_blob` 全走它 |
| **P0** | 读用 `fs::read().ok()` 吞错（把 I/O 错当文件不存在） | `read_opt`：NotFound→None，其它→Err |
| **P0** | debounce 400ms 无退出 flush → 关窗丢最近编辑 | `flushAll()` + `onCloseRequested`(preventDefault→flush→destroy) + `visibilitychange` 兜底；capability 加 `core:window:allow-destroy` |
| **P0** | 删除：index 存盘是 debounce + pending note save 可能写回已删文件 | saver 可 `cancel()` + 删除时 cancel + 立即 `await saveIndex` + `doc.destroy()` |
| **P1 真bug** | `collectBlobRefs` 只认 `image` 节点，但 app 插的是 `snImage` → 图片重启不显示 | core 统一 `IMAGE_NODE='snImage'`，`collectBlobRefs` 认 snImage(兼容 image) |
| **P1** | putBlob 失败被吞 → 仍插入节点 → 永久缺图 | `callStrict` putBlob 抛错；insertImage 失败回滚 cache + 不插入 |
| **P1** | applyUpdate 无 try/catch → 单损坏文件崩 app/白屏 | boot index + openNote 两处包 try/catch，损坏则空起 |
| **P1** | selectNote / insertImage async 竞态（快切便签错插） | `selectSeq` token + insertImage 校验 editor 未变 |
| **P1 安全** | `safe()` 黑名单（拒 / \ .） | 改 hex+dash 白名单（与 UUIDv7/blobId 字符集一致） |
| **P1 正确性** | 复用已开 doc 跳过 blob 预加载 → 图片"未就绪" | 抽 `ensureBlobs()`，selectNote 每次 buildEditor 前都调 |

## Deferred（下一里程碑，已记录非阻塞）
- **HLC 时间戳**：`now()=Date.now()*1000+counter` 跨重启/时钟回拨非单调；跨设备同步前必须换 HLC（持久化 lastTs=max(physical,lastTs+1)，存进 index doc）。
- **blob GC**：content-addressed blob 删便签后不清 → 孤儿密文堆积 + 隐私残留。必须**全局 mark-sweep**（不能按便签删，因多便签可共享同 blob）；需 Rust `list_blobs`/`gc_blobs(keep)` 命令。
- **二进制 IPC**：`Array.from(bytes)` JSON 数组传字节，大图性能/内存悬崖；换 Tauri 2 原生二进制（`ArrayBuffer`/`tauri::ipc::Response`）。
- **CSP 收紧**：`csp:null` + 渲染粘贴 HTML → XSS 可调持久化命令。设 `default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'`（注意别破坏 dev 的 vite 注入与 Tauri IPC，需在打包态验证）。
- **at-rest 文本加密**：note 文本仍明文落盘（blob 是密文）；SQLCipher / D4 分层密钥是 S-4 之后。

## 验证
- `pnpm --filter @stickynote/core test` → 27/27
- `pnpm --filter @stickynote/desktop exec tsc --noEmit` → clean
- `cd apps/desktop/src-tauri && cargo build` → clean（atomic_write + allow-destroy capability 编译通过）
- `pnpm --filter @stickynote/desktop app`（tauri dev）→ 原生窗口启动
