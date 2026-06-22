# stickynote 优化建议清单（多窗口 Stickies 代码综合审查）

> 综合 6 个维度（性能/启动·Tauri 原生正确性·数据持久化一致性·security·UX·可维护性）的独立审查，去重合并后按 impact-vs-effort 排序。
> 聚焦本次新写的多窗口 Stickies 代码：`app.ts` / `sticky.ts` / `main.rs`（tray / shortcut / manifest / 事件 / 几何 / GC）。
>
> 日期：2026-06-20 · 范围已对照真实代码逐条核验 · 已排除「已实现」与无新落地细节的「已知 deferred」项。
>
> 文件锚点速查：
> - `apps/desktop/src/app.ts`（manager / manifest / openSticky / GC / 事件）
> - `apps/desktop/src/sticky.ts`（单便签窗：boot / 几何 / 折叠 / 关闭 flush）
> - `apps/desktop/src/store.ts`（IPC 包装 call / callStrict）
> - `apps/desktop/src/snImage.ts`（图片 NodeView）
> - `apps/desktop/src-tauri/src/main.rs`（atomic_write / 命令 / tray / data_dir）
> - `apps/desktop/src-tauri/capabilities/default.json`（单一 capability，覆盖 main + sticky-*）

图例：【新发现】= 本轮新提出 · 【deferred 细化】= 已知 deferred 项的更具体落地 · impact/effort 三档（低/中/高）。

---

## P0 — 该尽快做（数据丢失 / 进程级正确性）

### P0-1 关闭便签时 `saveNote` 是 fire-and-forget，最后一次编辑可能丢失 【新发现】

- **问题**：`sticky.ts:131-136` 的 `onCloseRequested` 里 `void saveNote(noteId, Y.encodeStateAsUpdate(doc))` 不 await，紧接着 `await win.destroy()` 立刻摧毁 webview。saveNote 是异步 IPC，destroy 会丢弃底层 invoke future，Rust 端 `atomic_write` 可能尚未完成 → 最后一次编辑静默丢失。「快速编辑后点 ✕ 关闭」是高频路径。两个维度（Tauri 正确性 + 数据安全）同时独立命中，确认为真。
- **建议**：
  ```ts
  void win.onCloseRequested(async (e) => {
    e.preventDefault()
    await saveNote(noteId, Y.encodeStateAsUpdate(doc)) // void → await
    void emit(EV_CLOSED, { id: noteId })               // save 之后再标 open=false
    await win.destroy()
  })
  ```
  同时把 `store.ts` 的 `saveNote` 底层调用从 `call` 改为 `callStrict`（见 P1-4），让写失败能向上抛而非静默返回 null。
- **impact**：高 — 直接消除最后一次编辑丢失。对笔记型工具属硬数据丢失。
- **effort**：低 — `void`→`await` + 一处 callStrict 切换。

### P0-2 托盘「退出」`app.exit(0)` 跳过所有 sticky 的 flush 【新发现】

- **问题**：`main.rs:161` 的 quit 分支是 `app.exit(0)` 硬退出，不触发任何 sticky webview 的 `onCloseRequested`。debounce(400ms) 窗口内的未落盘编辑、manager 的 persist(300ms) 排队写，全部随退出丢失。这是「编辑后立刻托盘退出」的真实丢数据路径，与 P0-1 互补（P0-1 只覆盖单窗口点 ✕，覆盖不到全局退出）。
- **建议**（择一，按改动量从小到大）：
  1. **前端协调（最小）**：Rust quit 分支先 `app.emit("app:quit", ())`，每个 sticky 监听后同步 `await saveNote(...)` + `emit(EV_CLOSED)`；manager 监听后 `clearTimeout(saveTimer); await saveManifest(manifest)`。Rust 侧 emit 后 `std::thread::sleep(~600ms)` 再 `app.exit(0)` 作为兜底。
  2. **Rust 同步兜底（更稳）**：用 `on_exit_requested` / `RunEvent::ExitRequested` hook，在退出前给前端一个 flush 窗口；或直接在 Rust 侧不依赖前端，仅作为时间兜底。
- **impact**：高 — 托盘退出时编辑丢失。
- **effort**：中 — 需跨进程协调退出时序，约 30-40 行（Rust emit + sleep + 各窗口 listener）。

---

## P1 — 值得做（持久化损坏 / 多窗口边界 / 安全纵深 / 启动体验）

### P1-1 `atomic_write` 固定 `.tmp` 文件名，并发写同一文件互相截断 → manifest 可损坏 【新发现】

- **问题**：`main.rs:44` `path.with_extension("tmp")` 对同一目标始终生成同一 tmp（如 `index.tmp`、`notes/abc.tmp`）。几何更新风暴（拖拽 onMoved 每帧触发，叠加 debounce flush 与 timer 同时到达）会让两个并发 `save_index`/`save_note` 都 `File::create` 同一 tmp，后者截断前者，rename 后落盘的是混合/截断字节。manifest 损坏后下次启动 `loadManifest` JSON.parse 失败 → 回退空数组 → 便签列表清空（内容文件仍在但 UI 不可见）。三个维度（Tauri 正确性 / 数据安全 / 持久化一致性）独立命中。
- **建议**：tmp 名加进程内唯一序列号，保证并发各用独立 tmp，rename 仍原子：
  ```rust
  use std::sync::atomic::{AtomicU64, Ordering};
  static SEQ: AtomicU64 = AtomicU64::new(0);
  // 在 atomic_write 内：
  let n = SEQ.fetch_add(1, Ordering::Relaxed);
  let tmp = path.with_extension(format!("tmp{n}"));
  // 写完 rename(&tmp, path)；rename 失败时 let _ = fs::remove_file(&tmp);
  ```
  注意 `list_blobs` 的 `.tmp` 过滤要改成 `name.contains(".tmp")` 或前缀判断，避免 `.tmp0`/`.tmp1` 被当成 blob 列入。
- **impact**：中高 — manifest 损坏=便签列表清空；几何风暴是真实高频触发场景。
- **effort**：低 — 约 10 行 Rust + 同步 list_blobs 过滤。

### P1-2 `openSticky` 的 `getByLabel` 竞态：快速双击可创建两个同名窗口 【新发现】

- **问题**：`app.ts:70-95` 先 `await getByLabel(label)`（IPC 往返），null 才 `new WebviewWindow`。在第一次 getByLabel 往返期间用户再次点击同条目，第二次也拿到 null（窗口尚未注册到 Tauri 窗口表），于是发出第二个 `new WebviewWindow`，触发 `tauri://error` 或偶发重复窗口。
- **建议**：JS 层加 in-flight 集合，对同 id 串行化：
  ```ts
  const opening = new Set<string>()
  async function openSticky(m: NoteMeta): Promise<void> {
    const label = `sticky-${m.id}`
    if (opening.has(label)) return
    const existing = await WebviewWindow.getByLabel(label)
    if (existing) { await existing.setFocus(); return }
    opening.add(label)
    try { /* new WebviewWindow(...) */ } finally { opening.delete(label) }
  }
  ```
- **impact**：中 — 偶发重复窗口 / tauri://error。
- **effort**：低 — 一个 Set + try/finally。

### P1-3 EV_META `Object.assign(m, patch)` 无字段白名单，`id`/`createdAt` 可被覆盖 【新发现】

- **问题**：`app.ts:44-50` `mergeMeta` 直接 `Object.assign(m, patch)`，patch 是事件总线原始 JSON。`core:event:default` 允许 capability 内任一窗口 emit。被注入或行为异常的 sticky 窗口可 emit `{ id: targetId, patch: { id: '别的id', createdAt: 0, open: true } }`，污染内存 manifest（改 id 破坏映射、强制 open 打开任意便签），下次 persist 即落盘。
- **建议**：白名单可变字段，零运行时成本：
  ```ts
  const MUTABLE = new Set<keyof NoteMeta>(['title','color','x','y','w','h','open','updatedAt'])
  function mergeMeta(id: string, patch: Partial<NoteMeta>): void {
    const m = find(id); if (!m) return
    for (const k of Object.keys(patch) as (keyof NoteMeta)[])
      if (MUTABLE.has(k)) (m as Record<string, unknown>)[k] = (patch as Record<string, unknown>)[k]
    persist(); renderList()
  }
  ```
  顺带把 `renderList()` 改成只在可见字段（title/color/open）变化时触发（见 P2-2），同时解决性能与污染两问题。
- **impact**：中 — 防止内存 manifest 被污染，`id`/`createdAt` 事实不可变。
- **effort**：低 — 约 5 行。

### P1-4 manifest / note 写失败被 `call()` 静默吞掉 【新发现】

- **问题**：`store.ts:42-52` `saveManifest`、`saveNote` 走 `call()`（非 `callStrict`），后端 Err 时只 `console.error` 返回 null。磁盘满 / 权限拒绝 / iCloud 同步冲突时，内存状态继续跑但磁盘与内存分叉，重启回退到上次成功写入点，用户无任何反馈。对比 `putBlob` 已正确用 `callStrict`——manifest/note 同等重要却没对齐。
- **建议**：`saveManifest`、`saveNote` 改用 `callStrict`；在 `persist()` 的 debounce 回调与 `onCloseRequested` flush 处 catch 后展示一个轻量可见错误（manager 底栏 `#foot` 显示「⚠️ 保存失败」）。
- **impact**：中 — 把静默丢数据变为可感知。
- **effort**：低 — 改两处调用 + 一个底栏错误显示路径。

### P1-5 关闭 manager 窗口会退出整个 app，违背 macOS 常驻 app 约定 【新发现】

- **问题**：`tauri.conf.json` 的 main 窗口未设关闭行为，Tauri 默认最后一个窗口关闭即退出进程。用户点 manager 红叉或 Cmd+W → 整个进程退出、所有浮动便签消失。但 tray 已有「便签列表」可重新显示 manager，说明常驻设计已在规划，只是关闭行为没跟上。macOS Stickies 是常驻 Dock app，关列表窗只是隐藏。
- **建议**：Rust setup 里对 main 窗口拦截 `WindowEvent::CloseRequested`：
  ```rust
  let main = app.get_webview_window("main").unwrap();
  let m2 = main.clone();
  main.on_window_event(move |e| {
    if let tauri::WindowEvent::CloseRequested { api, .. } = e { api.prevent_close(); let _ = m2.hide(); }
  });
  ```
  只有 tray「退出」走 `app.exit(0)`（已实现，但先做 P0-2 的 flush）。
- **impact**：高 — 当前一次误点关闭=丢整个工作区，与用户心智完全相反。
- **effort**：低 — Rust 约 12 行。

### P1-6 `scaleFactor` 在 boot 时只取一次，跨 DPI 显示器后几何/折叠尺寸算错 【新发现】

- **问题**：`sticky.ts:113` `const sf = await win.scaleFactor()` 在 boot 捕获一次存入闭包，供 `reportGeom`（121-124）与 `toggleCollapse`（146-158）复用。便签拖到第二块显示器（Retina 2x ↔ 普通 1x 混排）时 sf 不更新 → manifest 写入错误逻辑像素 x/y/w/h；折叠/展开 setSize 偏差 2 倍。
- **建议**：监听 `win.onScaleChanged(...)` 更新模块级 `let sf`（最省 IPC），或在 `reportGeom`/`toggleCollapse` 用时 `await win.scaleFactor()` 重取。前者优先。
- **impact**：中 — 多显示器几何持久化错、折叠高度异常。
- **effort**：低 — 一个 onScaleChanged 监听更新闭包变量。

### P1-7 启动时 `openSticky` 串行逐个等待窗口创建 【新发现】

- **问题**：`app.ts:210` `for (const m of manifest) if (m.open) await openSticky(m)` 串行。每次 `await openSticky` 内含 `getByLabel` IPC + `new WebviewWindow` 系统调用，N 个打开的便签顺序等待，3-10 张≈线性放大启动耗时。
- **建议**：`await Promise.all(manifest.filter(m => m.open).map(m => openSticky(m)))`，所有窗口并发创建。`openSticky` 内部已有 `getByLabel` 幂等检查，并 P1-2 加 in-flight Set 后并发安全。
- **impact**：中 — 多便签启动时间线性改善，窗口出现明显加快。
- **effort**：极低 — 1 行。

### P1-8 二进制 IPC：图片字节 JSON `number[]` 往返成性能悬崖 【deferred 细化】

> 已知 deferred 项（二进制 IPC），此处给更具体落地。

- **问题**：`store.ts:44,52,58` 所有写都 `Array.from(bytes)` 把 `Uint8Array` 转 JS number 数组，经 Tauri IPC 序列化为 JSON 字符串（`[72,101,...]`）传 Rust；读回 `number[]` 再 `new Uint8Array(r)`。图片 blob（几十-几百 KB）经此膨胀 3-5 倍，序列化/反序列化额外烧 CPU+内存。纯文本便签影响小，**有图片的便签是真实瓶颈**。
- **建议**：Tauri 2 支持二进制 IPC。Rust 侧返回值用 `tauri::ipc::Response::new(bytes)`（raw body），入参用 `tauri::ipc::Request` / `Vec<u8>` 配合二进制 payload；前端 `invoke` 直接传 `Uint8Array`，读回拿 `ArrayBuffer` wrap。先只迁移 blob 路径（`put_blob`/`get_blob`），note/index 是小 JSON 可后做。落地前用 context7 查 Tauri 2 `ipc::Response` / raw-request 当前签名。
- **impact**：中高（仅含图片便签）— 插入/加载大图的 IPC 延迟与内存峰值显著下降。
- **effort**：中 — Rust 命令签名 + 前端调用方式，约 30-50 行，需验证 Tauri 2 binary IPC 路径。

### P1-9 CSP `csp:null` 移除浏览器级 XSS 兜底 【deferred 细化】

> 已知 deferred 项（CSP 收紧），此处给可直接粘贴的 CSP 串。

- **问题**：`tauri.conf.json` `security.csp: null` 完全关闭 CSP。ProseMirror schema 解析虽在粘贴时剥离未知节点，但 Collaboration、color-picker、manager list 多处 `innerHTML` 注入；任一未来扩展/粘贴规则回归即无浏览器级兜底，default-src 实际为 `*`（本地优先 app 的隐私面也受影响）。
- **建议**：设具体 CSP（兼容 Tauri IPC + Vite dev）：
  ```
  default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src ipc: http://ipc.localhost
  ```
  `blob:` 是 `snImage.ts` 的 `URL.createObjectURL` 所必需；`unsafe-inline` 给 Vite 内联模块/内联样式。生产可进一步 script-src 换 nonce。
- **impact**：中 — 恢复 XSS 纵深防御兜底。
- **effort**：低 — 改 1 个配置值（需回归验证 dev/prod 都不破 IPC 与图片）。

### P1-10 capability 不分窗口：sticky-* 拿到 global-shortcut 注册 + 建窗权限 【新发现】

- **问题**：单一 `default.json`（windows `["main","sticky-*"]`）把 `global-shortcut:allow-register/unregister`、`core:webview:allow-create-webview-window` 授予所有窗口，但只有 manager(main) 实际用。任一 sticky 被注入（粘贴 XSS / 未来扩展回归）即可注册系统级热键或 spawn 任意新 webview。
- **建议**：拆两个 capability —
  - `capabilities/manager.json`（windows `["main"]`）：global-shortcut:* + create-webview-window + 全量 index/blob/note 命令。
  - `capabilities/sticky.json`（windows `["sticky-*"]`）：仅 `core:event:default` + window close/destroy/set-size/set-position/start-dragging/scale-factor/outer-position/outer-size + note 级命令（save_note/load_note/put_blob/get_blob）。**不授** sticky 窗口 `save_index`/`load_index`/`delete_note_file`/`delete_blob`/`list_blobs` 与 global-shortcut/create-window。
- **impact**：中 — 把 sticky 内容注入的爆炸半径压到 note 级 I/O。
- **effort**：低 — 拆配置文件，无代码改动。

---

## P2 — 锦上添花（健壮性 / 内存 / 性能微调 / 维护性）

### P2-1 snImage NodeView：每次渲染都解密 + 新建 ObjectURL，从不回收 → 内存泄漏 【新发现】

- **问题**：`snImage.ts:42-63` 工厂函数每次被 ProseMirror 调用（节点重渲染、transaction、甚至光标移动触发的 NodeView update）都执行 `decryptBlob`（XChaCha20-Poly1305，真实 CPU）+ `URL.createObjectURL`。后者**无任何 `revokeObjectURL`**，每次 NodeView 重建泄漏一个 Object URL（引用的 Blob 常驻内存到窗口关闭）。有图便签长期使用会累积。
- **建议**：
  1. 加 `objectUrlCache: Map<string, string>`（blobId→objectUrl），命中直接赋值跳过解密 + createObjectURL。
  2. NodeView 返回对象加 `destroy()` 钩子，缓存淘汰时 `URL.revokeObjectURL`。
  修正后解密只发生一次，后续 transaction 零成本。
- **impact**：中 — 防 Object URL 泄漏 + 去掉反复解密 CPU。
- **effort**：低 — 约 15 行。

### P2-2 EV_META 每次几何变化都 `renderList()`（innerHTML 全量重建）【新发现】

- **问题**：`app.ts:44-50` `mergeMeta` 每次都 `renderList()`（全量 innerHTML）+ `persist()`。拖动窗口时不可见的 x/y/w/h 变化也触发 DOM 全量重建；多便签同时移动时 EV_META 连续到达，每条立即 renderList。
- **建议**：与 P1-3 合并实现 —— `mergeMeta` 内判断 patch 是否含可见字段（title/color/open），不可见的几何变更只更新内存 + persist，不 renderList；或给 renderList 加 100ms debounce。
- **impact**：低-中 — 便签多时 CPU 略降，主要是维护性。
- **effort**：低 — 加条件判断（已并入 P1-3 的改法）。

### P2-3 启动 `gcBlobs` 串行全量 loadNote + CRDT 重放，阻塞首屏 【新发现】

- **问题**：`app.ts:138-155, 212` boot 末尾 `void gcBlobs()` 对 manifest 每条 `await loadNote` + `Y.applyUpdate` + `collectBlobRefs`，全部串行在 main 窗口 JS 线程、发生在 openSticky 循环之后的启动路径上。N 张=N 次磁盘 IPC + N 次 CRDT 重放。GC 非用户感知路径，不该阻塞启动。
- **建议**：
  1. 并发化：`await Promise.all(manifest.map(async m => { ... }))` 替换 `for...of`+`await`。
  2. 推迟到 idle：`requestIdleCallback(() => void gcBlobs())` 或 `setTimeout(() => void gcBlobs(), 2000)`。
  3. 进一步：用 manifest 脏位 `gcPending`，只在上次运行发生过删除后才在 idle 跑。
- **impact**：低-中 — 5+ 便签首屏阻塞消除。
- **effort**：低 — 并发化 5 行 + idle 包裹 1 行。

### P2-4 `data_dir()` 每次命令调用都重算路径 + 两次 `create_dir_all` 【新发现】

- **问题**：`main.rs:17-26` 每个 Tauri command 都调 `data_dir`，内含 `app_data_dir()` + 两次 `create_dir_all`（notes/、blobs/）。高频 `save_note`（400ms debounce）每次多 2 次 stat syscall。
- **建议**：setup 时算一次并 `app.manage(DataDir(path))`（managed state），各命令从 `state: tauri::State<DataDir>` 取；`create_dir_all` 只在 setup 调一次。或用 `OnceLock<PathBuf>` 缓存。
- **impact**：低 — 每次读写省 2 次 syscall，代码也更清晰。
- **effort**：低 — 约 20 行。

### P2-5 删除便签的落盘顺序：manifest debounce 晚于 deleteNoteFile，崩溃留不一致 【新发现】

- **问题**：`app.ts:122-130` `deleteSticky` 先内存过滤 + `persist()`（debounce 300ms，不阻塞），再 `await deleteNoteFile(id)`。若 deleteNoteFile 完成后 300ms 内崩溃 → 磁盘 manifest 仍含已删 note，下次启动打开幽灵空便签；GC 阶段也可能误判引用。正确顺序应 manifest 先落盘、内容文件后删。
- **建议**：把 `persist()` 换成同步落盘并重排：
  ```ts
  manifest = manifest.filter((m) => m.id !== id)
  await saveManifest(manifest)   // manifest 先落盘（配合 P1-4 callStrict）
  await deleteNoteFile(id)
  renderList()
  void gcBlobs()
  ```
- **impact**：低 — 低频但消除崩溃后幽灵条目 / GC 误判。
- **effort**：低 — `persist()` → `await saveManifest(manifest)` 一行 + 顺序。

### P2-6 `createSticky` 先 saveNote 后 push manifest，崩溃留孤儿 note 文件 【新发现】

- **问题**：`app.ts:97-120` 有 seed 时先 `await saveNote(id, ...)` 写 note 文件，再 `manifest.push` + `persist()`。saveNote 成功、manifest debounce 触发前崩溃 → 磁盘留 .bin 但 manifest 不含该 note，GC 只清 blob 不清 note 文件 → 孤儿永久占空间。目前仅影响有 seed 路径（欢迎便签）。
- **建议**：重排为 ①push manifest + `await saveManifest`；②saveNote；③openSticky。即使 saveNote 失败，manifest 里也是空内容便签而非幽灵文件。
- **impact**：低 — 仅 seed 路径，孤儿文件不影响可见数据，长期占空间。
- **effort**：低 — 重排三行。

### P2-7 `save_note` / `put_blob` 无字节上限，磁盘耗尽时静默丢 【新发现】

- **问题**：`main.rs:78,96` 入参 `Vec<u8>` 无长度检查。Yjs CRDT 历史累积删除 op 可无界增长，大图粘贴也产大 blob；磁盘满时 `atomic_write` 失败但被 JS `call()` 吞为 null，用户无反馈。
- **建议**：Rust 侧在 atomic_write 前加上限：`const MAX_NOTE_BYTES = 10*1024*1024`、`const MAX_BLOB_BYTES = 50*1024*1024`，超限 `Err("note exceeds 10 MB limit")`。`putBlob` 已 callStrict 会冒泡；`saveNote` 配合 P1-4 改 callStrict 后亦可见。
- **impact**：低 — 防磁盘近满时静默丢 + 给 Yjs 历史膨胀一个兜底。
- **effort**：低。

### P2-8 折叠态 `collapsed` + `expandedH` 跨重启丢失 【deferred 细化】

> 已知 deferred 项（折叠态持久化），此处给具体落地：连 `expandedH` 一并修。

- **问题**：`sticky.ts:34-35,145-163` `collapsed`/`expandedH` 纯内存，NoteMeta 无 `collapsed` 字段。重启后全展开，桌面整理布局丢失；`expandedH` 丢失使重展开 fallback 到 260px，与折叠前尺寸不符。
- **建议**：
  1. `types.ts` NoteMeta 加 `collapsed?: boolean`（并加入 P1-3 的 `MUTABLE` 白名单）。
  2. `toggleCollapse` 改 collapsed 后 `emit(EV_META, { id, patch: { collapsed, h: expandedH } })`。
  3. `openSticky` 时若 `m.collapsed`，初始 height 传 `COLLAPSED_H`，boot 后通过 URL 参数或一次性事件令界面与状态一致。
- **impact**：中 — 折叠是桌面整理主手段，不持久化几乎无实用价值。
- **effort**：中 — NoteMeta 字段 + EV_META patch + openSticky 初始高度分支，约 30 行。

### P2-9 新建便签无 cascade，多张堆叠在屏幕中央 【新发现】

- **问题**：`app.ts:104-111` createSticky 把 x/y 设 null，`openSticky:88` 仅在 x/y 非 null 时附坐标，否则 Tauri 默认放屏幕正中。连续新建 ≥2 张全叠同一位置，用户看不出有多张。macOS Stickies 用 cascade（每张右下偏移 ~24px）。
- **建议**：app.ts 维护 `let cascadeOffset = 0`，createSticky 时若 x/y 为 null：用 `currentMonitor()` 取可用区起点，`x = baseX + cascadeOffset*24; y = baseY + cascadeOffset*24; cascadeOffset = (cascadeOffset+1)%12`，并把算出的 x/y 写进 NoteMeta（重启回原位而非 cascade 位）。
- **impact**：中 — 多便签基础可用性，当前实际无法同时看到多张新便签。
- **effort**：低 — 约 10 行 JS，无 Rust 改动。

### P2-10 `reportGeom` 每次两次串行 IPC（outerPosition + outerSize）【新发现】

- **问题**：`sticky.ts:116-117` 串行 `await win.outerPosition()` 再 `await win.outerSize()`，两次独立 IPC 往返（虽 debounce 350ms 已降频）。
- **建议**：`const [pos, size] = await Promise.all([win.outerPosition(), win.outerSize()])`，延迟减半。
- **impact**：低 — geometry 上报延迟减半。
- **effort**：极低 — 1 行。

---

## 建议先做的 3-5 项

按「数据安全 > 用户工作区完整性 > 低成本高收益」排序，建议本批先落这 5 项：

| # | 项 | 为什么先做 | effort |
|---|---|---|---|
| 1 | **P0-1** 关闭 flush `void`→`await` + callStrict | 最高频丢数据路径，单行改动即堵 | 低 |
| 2 | **P0-2** 托盘退出前 flush | 与 P0-1 互补，堵住唯一剩余的全局丢数据口 | 中 |
| 3 | **P1-1** atomic_write tmp 唯一序列号 | 防 manifest 损坏=便签列表清空，几何风暴真实触发 | 低 |
| 4 | **P1-5** 关 manager 改为 hide（常驻 app） | 一次误点丢整个工作区，与心智完全相反，改动极小 | 低 |
| 5 | **P1-7** 启动 openSticky 并发化（1 行） | 极低成本、立竿见影的多便签启动提速 | 极低 |

> 这 5 项全部 effort ≤ 中，且覆盖「丢最后编辑 / 丢全局未存 / manifest 损坏 / 误退整个工作区 / 启动慢」五条最痛路径。
> 建议同一批顺手带上 **P1-2（建窗竞态 Set）** 与 **P1-3+P2-2（EV_META 白名单 + 条件 renderList，一处改）**——都是 ≤10 行、与上面改动同文件、零额外验证成本。
> P1-8（二进制 IPC）、P1-9（CSP）、P2-8（折叠持久化）是已知 deferred 的更细落地，可按图片使用频率/安全需求排进后续批次。
