## 客户端应用架构(Tauri + 编辑器 + 系统集成)

> 本章设计 stickynote 的桌面客户端外壳:Rust core ↔ webview 前端的职责划分与 IPC 边界、Tiptap 编辑器集成、macOS 菜单栏 NSPanel 与 Windows tray/无边框便利贴的等价实现、桌面便利贴多窗口模型、全局热键、开机自启、单实例、状态持久化与崩溃恢复。
>
> 本章严格遵守 `docs/00-decisions.md`:CRDT = **Yjs 活在 webview**,Rust 端只存不透明字节、**永不解析 CRDT 结构**(D1);每条便签 = 一个独立 Yjs doc + 一个 index doc(D2);图片走 `stickynote-blob://` 引用(D3);密钥分层、OS keychain 托管 DEK(D4);本地持久化 = 单 SQLite/SQLCipher(S5);同步必须走 `SyncProvider` 抽象层(S4)。任何与上述冲突的设计都视为 bug。
>
> 本章是单人开发者向的务实设计:能用平台官方/成熟插件就不自研,把复杂度集中在"不得不自研"的 keychain/blob/persistence 上。

---

### 1. 整体分层与职责边界

stickynote 是一个 **Rust core(host)+ 单一 webview UI** 的 Tauri 2 app。所有便签窗口(菜单栏面板 + 桌面便利贴)共享同一份前端 bundle,通过 `WebviewUrl::App` 指向不同路由(`/panel`、`/note/<id>`)。**真值源(Yjs doc)在 webview**,Rust 是它的"加密存储 + 系统集成"宿主。

```
┌─────────────────────────────────────────────────────────────────────┐
│  Rust core (host process)                                            │
│                                                                      │
│  window/         系统集成              storage/        crypto/        │
│  ├ panel(nspanel)├ tray icon          ├ SQLite(SQLCipher)├ KeyHierarchy│
│  ├ sticky windows├ global-shortcut    │  (Yjs update 字节)│ (D4 分层) │
│  ├ multi-window  ├ autostart          ├ blob cache(明文,│ ├ keychain  │
│  └ position持久化 ├ single-instance    │  per-blob 加密) │ │  DEK/KEK  │
│                  └ blob:// protocol    └ compaction      │ └ HKDF子密钥│
│                                                          │           │
│  sync/  ── SyncProvider trait(S4):secsync 在 webview 侧,Rust 只代理 │
│            blob put/get(走 relay)+ 转发 awareness/状态(可选)        │
│                                                                      │
└───────────────────────▲──────────────────────────┬──────────────────┘
              IPC: invoke(command)    │   emit(event) │
                                      │               ▼
┌─────────────────────────────────────────────────────────────────────┐
│  webview 前端 (TypeScript + 单一 bundle,多路由)                      │
│                                                                      │
│  Tiptap(ProseMirror)  Yjs(Y.Doc per note + index doc)               │
│  ├ StarterKit         ├ y-prosemirror 绑定 Y.XmlFragment             │
│  ├ TaskList/TaskItem   ├ secsync provider(藏在 SyncProvider 后)      │
│  ├ Image(blob://)      ├ Y.encodeStateAsUpdate → 交 Rust 落盘         │
│  └ Collaboration       └ tiptap-extension-y-awareness(光标)          │
│                                                                      │
│  UI: 菜单栏清单 / 便利贴编辑器 / tag 过滤 / 配对 SAS                  │
└─────────────────────────────────────────────────────────────────────┘
```

**职责分配表**(谁负责什么,是本章最重要的契约):

| 关注点 | Rust core | webview 前端 |
|---|---|---|
| 富文本编辑/渲染 | — | **Tiptap + ProseMirror** |
| CRDT 文档(真值源) | 只存不透明 update 字节 | **持有活的 `Y.Doc`** |
| CRDT 合并/冲突收敛 | — | **Yjs 自动合并** |
| E2EE 加解密(传输) | — | **secsync(webview 内)** |
| at-rest 加解密(本地) | **SQLCipher + per-blob key** | — |
| 密钥层级 / keychain | **`KeyHierarchy`(D4)** | 只拿到一次性 blob key(经 IPC) |
| 窗口/面板/tray/热键 | **全部** | 发指令、收事件 |
| blob 上传/下载(relay) | **代理 put/get** | 触发 + 加密 + 引用计数 |
| blob:// 协议解密喂 `<img>` | **`register_uri_scheme_protocol`** | 用 `src="stickynote-blob://<id>"` |
| 窗口位置/置顶/颜色 | 持久化进 index doc(经前端) | 改时写 index doc |
| 配对 SAS / X25519 握手 | **crypto 原语(复用 clipsync)** | 显示/输入 SAS UI |

**为什么这样切**(与 D1 一致):编辑器在 webview → 文档真值源必须在 webview。让 Rust 也持有一份 CRDT = 维护双份真值 + 文档桥,复杂度爆炸。所以 Rust **不碰 CRDT 语义**,只做两件机器活:(a) 把 webview 发来的 update 字节 at-rest 加密落盘;(b) 启动时解密回灌。这条边界是后续所有简化的地基。

---

### 2. IPC 边界:command 与 event 清单

Tauri 2 的 IPC 有两个方向:前端 `invoke('cmd', args)` 调 Rust `#[tauri::command]`(请求/响应),Rust `app.emit`/`window.emit` 推 event 给前端(单向通知)。下面是 stickynote 的完整 IPC 契约。**字节流(Yjs update / blob)通过 `Vec<u8>`(前端 `Uint8Array`/`ArrayBuffer`)传递,不走 JSON base64**——避免 IPC 序列化把二进制撑大。

#### 2.1 Command(前端 → Rust,有返回值)

```rust
// --- 解锁 / 密钥(D4)---
#[tauri::command] async fn unlock(app: AppHandle) -> Result<UnlockState>;
//   打 keychain 拿 DEK → 解 KEK → 派生 DB key,打开 SQLCipher。app 启动后第一件事。

#[tauri::command] async fn per_doc_blob_key(doc_id: String, ctx: String) -> Result<Vec<u8>>;
//   前端加密 blob 前,向 Rust 索要从 Gk 派生的 per-blob 子密钥(实际派生仍在 Rust,
//   只把一次性 key 交给 webview;Gk 本体从不进 webview 明文长存)。

// --- CRDT 持久化(D1/D5/S5)---
#[tauri::command] async fn load_doc(doc_id: String) -> Result<Vec<u8>>;
//   返回该 doc 解密后的合并 update(full state),前端 Y.applyUpdate 重建。
#[tauri::command] async fn persist_update(doc_id: String, update: Vec<u8>) -> Result<()>;
//   前端每产生一个 Yjs update 就调一次;Rust at-rest 加密后 append 进 SQLite。
#[tauri::command] async fn list_doc_ids() -> Result<Vec<DocMeta>>;
//   启动时枚举本地有哪些 doc(供 index doc 校验)。

// --- blob(D3)---
#[tauri::command] async fn blob_put_local(blob_id: String, ciphertext: Vec<u8>) -> Result<()>;
//   先落本地明文缓存(per-blob key 加密)+ 标记待上传。
#[tauri::command] async fn blob_get(blob_id: String) -> Result<BlobAvailability>;
//   查 blob 本地是否就绪;未就绪则触发后台 relay 下载。

// --- 同步(S4,薄代理)---
#[tauri::command] async fn relay_blob_upload(blob_id: String) -> Result<()>;
#[tauri::command] async fn relay_blob_download(blob_id: String) -> Result<()>;

// --- 窗口管理 ---
#[tauri::command] async fn open_sticky(doc_id: String) -> Result<()>;     // 弹独立便利贴窗口
#[tauri::command] async fn close_sticky(doc_id: String) -> Result<()>;
#[tauri::command] async fn save_window_state(doc_id: String, st: WinState) -> Result<()>;
#[tauri::command] async fn toggle_panel() -> Result<()>;                  // 显示/隐藏菜单栏面板

// --- 配对(S3)---
#[tauri::command] async fn pairing_start() -> Result<SasCode>;            // 本机出短码 + X25519 公钥
#[tauri::command] async fn pairing_join(peer_pub: Vec<u8>, sas: String) -> Result<()>;
```

返回类型用 `Result<T, AppError>`,`AppError` 实现 `serde::Serialize`,**对前端只暴露稳定错误码 + 用户可读消息,绝不暴露内部细节/堆栈**(与全局工程默认一致)。

#### 2.2 Event(Rust → 前端,单向)

| event 名 | payload | 触发时机 | 前端动作 |
|---|---|---|---|
| `global-hotkey://new-note` | `{}` | 全局热键按下 | 新建便签 + 弹便利贴 |
| `global-hotkey://toggle-panel` | `{}` | 全局热键按下 | (Rust 已切面板,前端聚焦搜索框) |
| `tray://open` | `{}` | 点 tray 图标 | 聚焦菜单栏面板 |
| `blob://ready` | `{ blobId }` | blob 下载/解密完成 | 刷新对应 `<img>` |
| `sync://status` | `{ docId, status }` | 同步状态变化 | 更新便签角标(离线/同步中/已同步) |
| `sticky://focus` | `{ docId }` | 别处请求聚焦某便签 | `getByLabel` 后 `setFocus` |
| `app://second-instance` | `{ args }` | single-instance 拦截到二次启动 | 把传入参数当 deep-link 处理 |
| `lock://relock` | `{}` | keychain 锁屏/超时 | 清 webview 内 key 缓存,回锁屏 UI |

**IPC 设计三原则**:
1. **字节流不走 JSON**:Yjs update、blob 密文用 `Vec<u8>`/`ArrayBuffer`,Tauri 会零拷贝传 raw bytes,不 base64。
2. **写操作幂等**:`persist_update` 重复提交同一 update 安全(Yjs update 本就可重放),崩溃恢复时不怕重复。
3. **命令一律 `async`**:Tauri 2 在 Windows 上**同步 command 里创建窗口会死锁**(WebView2 已知问题),故所有命令(尤其 `open_sticky`/`toggle_panel`)必须 `async fn`,窗口创建放独立线程或 async 任务。

---

### 3. Tiptap 编辑器集成

#### 3.1 扩展集

对标 Apple Notes 的富文本体验(标题/加粗/勾选框/清单/图片),配 Yjs 协同绑定。扩展集如下:

```ts
// editor/extensions.ts
import StarterKit from '@tiptap/starter-kit'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import Image from '@tiptap/extension-image'
import Collaboration from '@tiptap/extension-collaboration'
import CollaborationCursor from '@tiptap/extension-collaboration-cursor'
import * as Y from 'yjs'

export function buildExtensions(ydoc: Y.Doc, awareness: Awareness) {
  return [
    // StarterKit 含 Document/Paragraph/Text/Heading/Bold/Italic/BulletList/
    // OrderedList/ListItem/Blockquote/CodeBlock/HardBreak/History 等。
    StarterKit.configure({
      // ⚠️ 关键:协同时必须禁用 StarterKit 内置的 History——
      // 撤销/重做由 Yjs 的 UndoManager 负责,否则两套历史互相打架。
      history: false,
      heading: { levels: [1, 2, 3] },   // 便签标题用 H1,小节用 H2/H3
    }),
    TaskList,
    TaskItem.configure({ nested: true }), // 勾选框清单,允许嵌套
    Image.configure({ inline: false, allowBase64: false }), // ⚠️ 禁 base64,只走 blob://
    Collaboration.configure({
      document: ydoc,
      field: 'content',                 // 绑定到 ydoc.getXmlFragment('content')
    }),
    CollaborationCursor.configure({      // 等价 secsync 的 tiptap-extension-y-awareness
      provider: { awareness },           // 远端光标/选区
    }),
  ]
}
```

**与 D1/D3 的硬约束对齐**:
- `Image.allowBase64: false` + 自定义 paste/drop handler → 图片落盘成 content-addressed blob,编辑器节点 `src = "stickynote-blob://<blobId>"`(D3)。绝不让 base64 进 CRDT。
- `StarterKit` 的 `history: false` 是协同场景的必踩坑:Yjs 自带 `Y.UndoManager`,与 ProseMirror history 冲突会导致撤销错乱。撤销/重做改用 `y-prosemirror` 的 `undo()/redo()` 命令(基于 `UndoManager`)。
- 标题语义:每条便签的第一个 H1 = 便签标题,前端从 `Y.XmlFragment` 抽首个 heading 文本写进 **index doc** 的标题摘要字段(D2:正文不进 index,但"标题摘要"是 index 的合法元数据)。

#### 3.2 文档生命周期(打开一条便签)

```ts
// editor/openNote.ts —— 打开便签时的标准流程
async function openNote(docId: string) {
  const ydoc = new Y.Doc()

  // 1) 本地先回灌:Rust 解密返回该 doc 的合并 state,离线即可编辑
  const stateBytes = await invoke<Uint8Array>('load_doc', { docId })
  if (stateBytes.byteLength) Y.applyUpdate(ydoc, stateBytes, 'local-load')

  // 2) 监听本地 update → 交 Rust 落盘(origin 过滤避免回环)
  ydoc.on('update', (update: Uint8Array, origin) => {
    if (origin === 'remote') return // 远端 update 由 provider 落盘路径处理,避免双写
    invoke('persist_update', { docId, update })
  })

  // 3) 接同步层(S4 抽象,secsync 是首个实现)——不直接 import secsync 类型
  const session = syncProvider.openDoc(docId, ydoc, perDocKeys, {
    onAwareness: renderRemoteCursors,
    onError: showSyncBanner,
  })

  // 4) 挂 Tiptap
  const editor = new Editor({ extensions: buildExtensions(ydoc, session.awareness) })
  return { editor, ydoc, session }
}
```

#### 3.3 blob 协议 handler(Rust 侧)

图片不走磁盘明文,由自定义协议在内存里解密后喂给 webview:

```rust
// window/blob_protocol.rs
tauri::Builder::default()
  .register_uri_scheme_protocol("stickynote-blob", |ctx, req| {
    let blob_id = req.uri().path().trim_start_matches('/');
    // 从本地加密缓存读密文 → per-blob key 解密 → 返回明文字节(内存,不落明文磁盘)
    match blob_cache::decrypt_to_memory(blob_id) {
      Ok((bytes, mime)) => http::Response::builder()
        .header("Content-Type", mime)
        .header("Cache-Control", "no-store")   // ⚠️ 禁 webview 把明文图片缓存到磁盘
        .body(bytes).unwrap(),
      Err(_) => http::Response::builder().status(404).body(Vec::new()).unwrap(),
    }
  })
```

**安全约束**(D3):响应头 `Cache-Control: no-store`,确保解密后的明文图片不被 WKWebView/WebView2 写进磁盘缓存。

---

### 4. macOS 菜单栏面板(tauri-nspanel + Accessory)

#### 4.1 目标形态

- 无 Dock 图标、无 App Switcher 条目 → `ActivationPolicy::Accessory`。
- 菜单栏 tray 图标,点击弹出一个**不抢焦点、悬浮于其它窗口之上、可跨 Space**的面板(NSPanel),展示便签清单(index doc 渲染)。
- 桌面便利贴是另一类窗口(见 §6),也可做成 NSPanel(常驻不进 cycle)。

#### 4.2 依赖与 Accessory 策略

```toml
# Cargo.toml —— nspanel v2.1 分支(当前 Tauri 2 对应)
[target.'cfg(target_os = "macos")'.dependencies]
tauri-nspanel = { git = "https://github.com/ahkohd/tauri-nspanel", branch = "v2.1" }
```

```rust
// 在 setup() 里设 Accessory(也可写进 tauri.conf.json 的 app.macOS.activationPolicy)
#[cfg(target_os = "macos")]
app.set_activation_policy(tauri::ActivationPolicy::Accessory);
```

`tauri.conf.json` 等价写法(二选一,推荐配置式更声明化):
```json
{ "app": { "macOS": { "activationPolicy": "accessory" } } }
```

#### 4.3 创建面板(v2.1 macro + PanelBuilder)

```rust
use tauri_nspanel::{tauri_panel, ManagerExt, PanelBuilder, PanelLevel};

// 1) 用 macro 定义面板类型(不抢主键、浮动面板)
tauri_panel! {
  panel!(StickyPanel {
    config: {
      can_become_key_window: true,   // 面板内编辑需要键盘焦点
      is_floating_panel: true        // 浮动,不进普通窗口层级
    }
  })
}

// 2) 用 PanelBuilder 直接建面板(避免"先建窗口再转换"的中间态抖动)
let panel = PanelBuilder::<_, StickyPanel>::new(app.handle(), "menubar-panel")
  .url(tauri::WebviewUrl::App("panel.html".into()))
  .level(PanelLevel::Floating)
  .build()?;

// 3) 跨 Space + 不进 cycle(便利贴/面板的常驻语义)
//    经 raw NSPanel 设 collectionBehavior: can_join_all_spaces | ignores_cycle
```

#### 4.4 已知粗糙边与对策(本节是 nspanel 的核心价值)

| 粗糙边 | 现象 | 对策 |
|---|---|---|
| **raw conversion panic / 线程** | 旧 API "先建普通 window 再 `to_panel`"在非主线程或时序错时 panic | v2.1 改用 `PanelBuilder` 直接建面板(库内部保证主线程执行,"thread-safe operations handled on main thread");所有面板操作走主线程(`app.run_on_main_thread`) |
| **窗口创建抢焦点** | Accessory 下建 window 仍会瞬时夺取焦点,打断用户当前 app | PanelBuilder 创建期把 activation policy 临时设 `Prohibited`,静默建好再呈现;这正是 nspanel 为 Accessory 设计的能力 |
| **焦点/key window** | 面板若不能成 key window,编辑器收不到键盘 | `can_become_key_window: true` + 显示用 `panel.show_and_make_key()`(需要编辑)或 `panel.show()`(只看清单) |
| **定位需手动** | 面板默认不锚定 tray 图标下方 | 自己算位置:取 tray icon 的屏幕坐标(`TrayIconEvent` 的 `rect`)+ 面板尺寸 → `panel.set_position`,把面板贴在菜单栏图标正下方 |
| **跨 Space / 全屏** | 默认面板不在所有 Space 出现 | 设 collection behavior `can_join_all_spaces().ignores_cycle()` |

#### 4.5 tray 集成(macOS)

```rust
use tauri::tray::{TrayIconBuilder, TrayIconEvent, MouseButton};

let tray = TrayIconBuilder::with_id("main-tray")
  .icon(app.default_window_icon().unwrap().clone())
  .icon_as_template(true)                 // macOS 模板图标,自动适配明暗菜单栏
  .on_tray_icon_event(|tray, event| {
    if let TrayIconEvent::Click { button: MouseButton::Left, rect, .. } = event {
      let app = tray.app_handle();
      let panel = app.get_webview_panel("menubar-panel").unwrap();
      if panel.is_visible() { panel.order_out(); }   // 再点收起
      else {
        position_panel_under_tray(&panel, rect);      // §4.4 手动定位
        panel.show();
      }
    }
  })
  .build(app)?;
```

---

### 5. Windows tray + 无边框便利贴(等价实现)

Windows 没有 NSPanel,用 **tray icon + 无边框 always-on-top 窗口**做等价物。同一份前端 bundle,行为对齐 macOS 面板。

| 能力 | macOS(NSPanel) | Windows(等价) |
|---|---|---|
| 菜单栏/托盘常驻 | tray + Accessory | `TrayIconBuilder` + 隐藏任务栏条目 |
| 不抢焦点的浮动面板 | NSPanel + Accessory | `WebviewWindowBuilder` + `.decorations(false).always_on_top(true).skip_taskbar(true)` |
| 跨 Space | `can_join_all_spaces` | N/A(Windows 虚拟桌面默认每桌面独立,接受差异) |
| 点托盘弹面板定位 | tray rect → set_position | tray `rect` → `.position()`,贴托盘附近(右下角) |
| 无 Dock/任务栏图标 | Accessory | `skip_taskbar(true)` + 主窗口不创建可见任务栏项 |
| 失焦自动收起 | 面板 resign key 事件 | 监听 `WindowEvent::Focused(false)` → `hide()` |

```rust
// Windows 菜单栏等价面板
#[cfg(target_os = "windows")]
fn build_panel_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
  WebviewWindowBuilder::new(app, "menubar-panel", WebviewUrl::App("panel.html".into()))
    .decorations(false)          // 无边框
    .always_on_top(true)         // 悬浮
    .skip_taskbar(true)          // 不进任务栏
    .resizable(false)
    .visible(false)              // 先建好再按 tray 点击显示
    .inner_size(360.0, 520.0)
    .build()
}
```

**共享抽象**:在 Rust 端定义一个 `PanelHost` trait,`#[cfg(macos)]` 用 nspanel 实现、`#[cfg(windows)]` 用无边框窗口实现,上层 `toggle_panel` command 不感知平台差异。

```rust
trait PanelHost {
  fn toggle(&self, anchor: Option<Rect>);   // anchor = tray 图标矩形
  fn show(&self);
  fn hide(&self);
}
```

---

### 6. 桌面便利贴多窗口模型

每条便签可"撕下来"成一个独立桌面便利贴窗口(对标贴在桌面的纸条)。窗口 ↔ 便签是 **label = `note-<docId>`** 的一一映射。

#### 6.1 窗口模型与创建

```rust
// window/sticky.rs
#[tauri::command]                  // ⚠️ 必须 async:Windows 同步 command 建窗会死锁
async fn open_sticky(app: AppHandle, doc_id: String) -> Result<()> {
  let label = format!("note-{doc_id}");
  // 已存在 → 聚焦,不重复建(label 必须唯一,重复 build 返回 Err)
  if let Some(w) = app.get_webview_window(&label) {
    w.set_focus().ok();
    return Ok(());
  }
  let st = load_window_state(&doc_id).unwrap_or_default(); // 从 index doc 取上次位置/尺寸/颜色
  let mut b = WebviewWindowBuilder::new(
      &app, &label, WebviewUrl::App(format!("note.html?id={doc_id}").into()))
    .title("")                     // 便利贴无标题栏文字
    .decorations(cfg!(windows) == false) // macOS 可保留极简标题栏或自绘;Windows 无边框
    .inner_size(st.w, st.h)
    .min_inner_size(180.0, 160.0)
    .always_on_top(st.pinned)      // 置顶 = 钉住
    .skip_taskbar(true);
  if let (Some(x), Some(y)) = (st.x, st.y) { b = b.position(x, y); }
  let win = b.build()?;
  // macOS:可进一步转 NSPanel(常驻、跨 Space、不进 cycle)
  Ok(())
}
```

#### 6.2 多窗口管理要点

| 关注点 | 设计 |
|---|---|
| **label 唯一性** | `note-<UUIDv7>`,UUIDv7 全局唯一(S1)天然满足唯一 label;打开前先 `get_webview_window` 去重 |
| **每窗口独立 Yjs doc** | 每个便利贴窗口的 webview 独立 `new Y.Doc()` + `load_doc` 回灌 + 独立 `SyncProvider.openDoc`;窗口间不共享 webview 状态 |
| **菜单栏面板 ↔ 便利贴一致性** | 同一 doc 可能在面板预览和便利贴里同时打开 → **两份 Y.Doc 通过同一 doc 的 update 流收敛**(本地经 `persist_update` 落盘 + 跨窗口 `emit('sticky://doc-updated')` 触发对方 applyUpdate;或更简单:同 doc 只允许一个活动编辑实例,另一处显示只读预览) |
| **置顶/颜色/折叠** | 写进 **index doc**(D2 合法元数据:`windowState` Y.Map<docId, {x,y,w,h,pinned,color,collapsed}>`),多设备可同步便利贴布局;CRDT 合并避免并发覆盖 |
| **关闭 ≠ 删除** | 关便利贴窗口只 `close_sticky`(销毁窗口,doc 仍在);删除便签走 index doc 墓碑(S2) |

#### 6.3 跨窗口 doc 一致性(务实选择)

单人开发者建议先做**"一个 doc 同一时刻只有一个可编辑窗口"**:面板里是只读预览,点开成便利贴时面板预览转只读。这样避免同进程内两份 Y.Doc 的双向同步逻辑。若将来要双开编辑,再上"跨窗口 update 广播"(Rust 收到一窗的 `persist_update` 后 `emit` 给同 doc 的其它窗口)。**先不做,标记为 openIssue。**

---

### 7. 全局热键(tauri-plugin-global-shortcut)

#### 7.1 正确用法(避开已知坑)

Tauri 2 的 global-shortcut handler 是**三参数闭包** `(app, shortcut, event)`,旧文档的两参数写法会编译报错 `E0061`。注册要在 `setup` 里、用 `Builder::with_handler` + `event.state()` 区分按下/抬起:

```rust
// 仅桌面(global-shortcut 不支持移动端)
#[cfg(desktop)]
{
  use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut, ShortcutState, GlobalShortcutExt};

  // 默认热键(用户可在设置里改)
  let new_note  = Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyN);
  let toggle    = Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyS);

  app.handle().plugin(
    tauri_plugin_global_shortcut::Builder::new()
      .with_handler(move |app, shortcut, event| {
        if event.state() != ShortcutState::Pressed { return; } // 只在按下时动作,避免触发两次
        if shortcut == &new_note {
          app.emit("global-hotkey://new-note", ()).ok();
        } else if shortcut == &toggle {
          // 切面板这种系统集成动作直接在 Rust 做,再通知前端聚焦
          panel_host(app).toggle(tray_anchor(app));
          app.emit("global-hotkey://toggle-panel", ()).ok();
        }
      })
      .build(),
  )?;

  app.global_shortcut().register(new_note)?;
  app.global_shortcut().register(toggle)?;
}
```

#### 7.2 热键的坑清单

| 坑 | 说明 / 对策 |
|---|---|
| 两参数闭包编译错 | 必须 `(app, shortcut, event)` 三参数(已修正) |
| 不判 `event.state()` | 不判会在按下+抬起各触发一次 → 必须 `== ShortcutState::Pressed` |
| **macOS Accessibility 权限** | 全局热键在 macOS 需"辅助功能"权限;首次注册可能静默失败 → 检测后引导用户去"系统设置 › 隐私与安全性 › 辅助功能"授权 |
| 用户改键要先 unregister | 改热键时先 `unregister`(或 `unregister_all`)再注册新组合,否则旧键残留 |
| capabilities 权限 | 需在 capability JSON 放行 global-shortcut 相关 permission,否则前端/命令被默认拦截 |
| 热键冲突 | 注册返回 `Err` 表示被系统/他 app 占用 → UI 提示换键,不静默吞 |

---

### 8. 开机自启 / 单实例 / 状态持久化 / 崩溃恢复

#### 8.1 单实例(tauri-plugin-single-instance)

**必须第一个注册**(早于其它插件,否则拦截时序失效)。二次启动时聚焦已有面板而非起新进程:

```rust
let mut builder = tauri::Builder::default();

#[cfg(desktop)]
{
  builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
    // 用户二次启动 → 弹出菜单栏面板 + 把 args 当 deep-link
    panel_host(app).show();
    app.emit("app://second-instance", SecondInstance { args }).ok();
  }));
}
```

#### 8.2 开机自启(tauri-plugin-autostart)

```rust
builder = builder.plugin(
  tauri_plugin_autostart::Builder::new()
    .args(["--minimized"])     // 自启时只起托盘,不弹窗
    .build()
);
```

前端在设置页用 JS bindings 切换:`import { enable, disable, isEnabled } from '@tauri-apps/plugin-autostart'`。**默认不开自启**(尊重用户);需在 capability JSON 放行 autostart permission。`--minimized` 参数让自启时只常驻托盘、不弹面板。

#### 8.3 状态持久化的两层

stickynote 的"状态"分两类,落点不同:

| 状态类别 | 内容 | 落点 | 同步? |
|---|---|---|---|
| **文档/便签数据** | 正文、勾选框、图片引用、tag、墓碑 | note doc / index doc → SQLite(Yjs 字节) | 是(E2EE) |
| **便利贴布局** | 每便签窗口的 x/y/w/h/pinned/color/collapsed | **index doc** 的 `windowState` Y.Map | 是(CRDT 合并) |
| **app 偏好** | 热键映射、主题、自启开关、relay 地址 | 本地 `settings.json`(tauri-plugin-store 或 SQLite meta 表) | 否(本机) |
| **运行态会话** | 当前打开了哪些便利贴窗口 | 本地 `session.json`(下次启动恢复) | 否 |

便利贴位置写进 index doc 的好处(D2):多设备能同步"便利贴布局",换机后桌面纸条排布一致。app 偏好(热键/relay 地址)是本机配置,不进同步层。

#### 8.4 崩溃恢复

CRDT + append-only update log 使崩溃恢复天然健壮。恢复矩阵:

| 崩溃点 | 恢复行为 |
|---|---|
| 编辑中崩(update 已 `persist_update` 落盘) | 重启 `load_doc` 回灌 → 数据无损(每个 update 即时落盘) |
| 编辑中崩(update 在内存未落盘) | 丢最后几个字符;**缓解**:Yjs `update` 事件即时调 `persist_update`,落盘窗口极小(亚秒);可加 debounce ≤200ms 平衡 IO |
| 落盘半截(SQLite 写中断) | SQLCipher/SQLite 事务原子性保证:要么整条 update 落、要么不落,不会半截损坏 |
| update log 损坏(单条) | Yjs `applyUpdate` 对坏 update 抛错 → 跳过该条加载其余(update 可重放,缺一条由 relay 重新拉回);记日志 |
| index doc 与本地 doc 集合不一致 | 启动时 `list_doc_ids` 对账 index doc:index 有但本地缺 → 标记待同步拉取;本地有但 index 缺 → 不孤立显示(等 index 同步) |
| 整库不可解(DEK/KEK 丢) | 本地库视为可丢弃缓存(D4),重配对 → 从 relay 重拉密文重建 |
| 上次会话窗口 | 从 `session.json` 恢复上次打开的便利贴(可选,默认只恢复置顶的) |

**恢复期的崩溃保护**:启动 `load_doc` 用"先校验后回灌";若某 doc 反复在加载时崩(坏 state),把该 doc 隔离进 quarantine、清本地缓存等 relay 重拉,不让一条坏便签拖垮整个 app 启动。

#### 8.5 持久化写入策略(compaction,呼应 S5)

```
note doc 的 SQLite 行不是单条 state,而是:
  [base_snapshot(full state)] + [update_1] + [update_2] + ... + [update_n]

写:每个 Yjs update → 加密后 append 成新 update 段(O(1),不重写整库)。
读:load_doc = 解密 base + 顺序 applyUpdate 所有段 → 返回合并 state。
compaction:段数 > 阈值(如 100)或体积超限时,Rust 在后台:
  解密所有段 → 不能自己合并(不解析 CRDT)→ 触发 webview 重算:
  让 webview 对该 doc Y.encodeStateAsUpdate 出新 full state →
  Rust 加密写成新 base_snapshot,清旧段。
```

注意:**compaction 的"合并"动作仍在 webview**(Rust 不解析 CRDT,D1)。Rust 只负责"收到新 base 后原子替换旧段集合"。这条保证了"Rust 永不理解文档"的不变式不被 compaction 破坏。

---

### 9. 启动序列(把上面拼起来)

```
进程启动
  │
  ├─ single-instance 插件(最先)── 已有实例? → 通知它聚焦,本进程退出
  │
  ├─ 注册插件:global-shortcut / autostart / store
  ├─ register_uri_scheme_protocol("stickynote-blob", ...)
  │
  ├─ setup():
  │    ├─ #[macos] set_activation_policy(Accessory)
  │    ├─ 建 tray icon + PanelHost(nspanel / 无边框窗口)
  │    ├─ 注册全局热键(检测 macOS 辅助功能权限)
  │    └─ (不解锁——解锁是用户动作)
  │
  ├─ 前端 panel.html 加载 → invoke('unlock')
  │    └─ Rust 打 keychain 拿 DEK → 解 KEK → 开 SQLCipher → 派生 DB key
  │       未配对? → 走配对 SAS 流(S3);keychain 无 DEK? → 首次安装,生成
  │
  ├─ 前端打开 index doc(load_doc("index")) → 渲染便签清单
  │    └─ SyncProvider.openDoc("index", ...) 连 relay,拉远端 index 更新
  │
  └─ 用户点某便签 → open_sticky → 便利贴窗口 → openNote(docId) → 编辑
```

---

### 10. 给单人开发者的"先做/后做"清单

| 阶段 | 做 | 不做(标 openIssue) |
|---|---|---|
| **MVP** | 单窗口编辑 + Tiptap 扩展集 + SQLite 落盘(先不 SQLCipher,本地明文跑通) + tray + 基础面板 | 多便利贴双开同 doc、blob 上传、配对 |
| **本地完整** | SQLCipher + KeyHierarchy + blob:// 协议 + 便利贴多窗口 + 热键/自启/单实例 + 崩溃恢复 | 同步 |
| **同步** | SyncProvider(secsync 实现)+ relay blob 暂存 + 配对 SAS + index doc 同步 | 分享单条便签 |

**反过度设计提醒**:菜单栏面板与便利贴都是"同一前端 bundle 不同路由 + 不同窗口配置",**不要为每类窗口写独立前端工程**;跨窗口 doc 双开先用"单活动编辑实例"绕过,不要一上来就搭跨窗口 CRDT 广播。

---

### 依赖与影响的其它章节(crossRefs)

- **00-decisions.md**(宪法):本章全程遵守 D1/D2/D3/D4 与 S1–S5,尤其"Rust 永不解析 CRDT"(D1)、"每 doc 独立 + index doc"(D2)、"blob:// 引用"(D3)、"分层密钥/keychain"(D4)、"SyncProvider 抽象"(S4)、"SQLite 单文件 Yjs 字节"(S5)。
- **CRDT/编辑器章**:本章定的 Tiptap 扩展集(StarterKit history:false / TaskList / Image allowBase64:false / Collaboration)与 `openNote` 生命周期是该章的落地;`y-prosemirror`/`Y.UndoManager` 细节归该章。
- **存储章**:本章给出 `persist_update`/`load_doc`/compaction 的 IPC 契约与时序;SQLCipher schema、compaction 阈值算法、blob 缓存加密细节归该章。
- **加密章**:`unlock`/`per_doc_blob_key`/`KeyHierarchy` 的接口在此声明;HKDF 派生、keychain/DPAPI 具体调用、SAS 比对算法归该章。
- **同步/relay 章**:`SyncProvider` 接口(S4)、blob put/get 代理、`sync://status` event 由该章实现;relay 房间 = Document ID 粒度、blob 暂存 TTL/keepalive 归该章。
- **配对/设备身份章**:`pairing_start`/`pairing_join` 与 SAS UI 在此挂钩;ED25519 身份 + X25519 握手(S3)归该章。
- **构建/打包章**:本章用到 tauri-nspanel(macOS git 依赖)、global-shortcut、autostart、single-instance、SQLCipher(native)——其中 **SQLCipher 在 Windows MSVC/cargo-xwin 交叉编译**、**WebView2 Runtime bootstrap**、**macOS 签名/notarization(否则 Accessory/TCC 反复弹窗)**、**版本规范 X.Y.Z(+B)** 均归构建章验证,本章只作为约束记录。

### 遗留待决问题(openIssues)

1. **跨窗口同 doc 双开**:菜单栏面板预览与便利贴窗口同时打开同一便签时,两份 `Y.Doc` 的进程内一致性。MVP 用"单活动编辑实例 + 另一处只读"绕过;是否上"Rust 转发 update 给同 doc 其它窗口"待定。
2. **便利贴失焦自动收起 vs 常驻**:菜单栏面板失焦应自动 hide;但桌面便利贴是常驻语义。两类窗口的失焦行为需明确区分(面板=auto-hide,便利贴=常驻),配置项归 UI 章。
3. **tauri-nspanel 是 git 依赖(非 crates.io 发布版,锁 v2.1 分支)**:供应链/构建可复现性风险——需 pin commit hash 而非浮动 branch;若上游停更需评估自维护 fork(与 secsync beta 风险同类,纳入风险登记册的"关键依赖成熟度"项)。
4. **macOS 辅助功能权限的首启引导**:全局热键需"辅助功能"授权,首次可能静默失败。需设计检测 + 引导 UI 的具体交互(归 UI 章 + 本章 §7.2 已标坑)。
5. **compaction 触发需 webview 在场**:§8.5 的 compaction 依赖 webview 重算 full state。若某 doc 从未被打开(只在 index 里),其 update log 无法 compaction。需后台"静默打开-重算-关闭"的隐藏 webview 机制,或接受冷 doc 不 compaction。待定。
6. **blob 协议响应大图的内存峰值**:`decrypt_to_memory` 对大图会整张进内存。是否需要流式/分块响应待评估(便签图片通常不大,先不做)。
