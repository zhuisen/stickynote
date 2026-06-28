// stickynote desktop — local-first persistence backend + tray + global shortcut.
//
// The frontend owns all CRDT logic (Yjs in the webview, per D1). Rust only persists
// OPAQUE bytes: each note's Yjs state + the manifest (list metadata, JSON) + content-
// addressed blob ciphertext. Blobs are E2EE-enveloped on the JS side (D3), so on-disk
// image bytes are ciphertext. Every write is ATOMIC (temp + fsync + rename).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::Duration;
use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{Emitter, Manager};

#[derive(Clone, serde::Serialize)]
struct MenuCmd {
    target: String,
    arg: String,
}

/// Route a native-menu action to the currently focused sticky. We emit GLOBALLY and carry the
/// focused window's label as `target`; each sticky acts only when target == its own label.
/// (The frontend `listen` receives events for ANY target, so plain emit_to would reach EVERY
/// window — that broadcast once deleted all notes at once.)
fn emit_to_focused(app: &tauri::AppHandle, event: &str, arg: &str) {
    for (label, w) in app.webview_windows() {
        if w.is_focused().unwrap_or(false) {
            let _ = app.emit(
                event,
                MenuCmd {
                    target: label,
                    arg: arg.to_string(),
                },
            );
            return;
        }
    }
}

fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("stickynote");
    fs::create_dir_all(dir.join("notes")).map_err(|e| e.to_string())?;
    fs::create_dir_all(dir.join("blobs")).map_err(|e| e.to_string())?;
    Ok(dir)
}

// note id = UUIDv7 (hex + dashes); blobId = BLAKE2b-256 hex. Whitelist exactly that
// character set so a malicious id can never escape the data dir.
fn safe(id: &str) -> Result<&str, String> {
    let ok = !id.is_empty()
        && id.len() <= 128
        && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-');
    if ok {
        Ok(id)
    } else {
        Err(format!("invalid id: {id}"))
    }
}

/// Atomic write: temp file + fsync + rename. The target is always the old complete
/// file or the new complete file — never a truncated half.
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    // unique temp name per write (P1-1): concurrent writes to the same target must not
    // truncate each other's temp file. rename(2) within the dir stays atomic.
    let n = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp{n}"));
    {
        let mut f = fs::File::create(&tmp).map_err(|e| e.to_string())?;
        f.write_all(bytes).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}

/// Read a file as Some(bytes); a missing file is None; any other I/O error is Err.
fn read_opt(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::read(path) {
        Ok(b) => Ok(Some(b)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn load_index(app: tauri::AppHandle) -> Result<Option<Vec<u8>>, String> {
    read_opt(&data_dir(&app)?.join("index.bin"))
}

#[tauri::command]
fn save_index(app: tauri::AppHandle, bytes: Vec<u8>) -> Result<(), String> {
    atomic_write(&data_dir(&app)?.join("index.bin"), &bytes)
}

// synced shared-metadata index (CRDT Yjs bytes), separate from the device-local JSON manifest.
// PARTITIONED by a workspace-derived `name` so switching the workspace key never loads another
// workspace's index as initial state (cross-model review P0-3).
fn sync_index_path(app: &tauri::AppHandle, name: &str) -> Result<PathBuf, String> {
    let n: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(80)
        .collect();
    if n.is_empty() {
        return Err("invalid sync index name".to_string());
    }
    Ok(data_dir(app)?.join(format!("sync-index-{n}.bin")))
}

#[tauri::command]
fn load_sync_index(app: tauri::AppHandle, name: String) -> Result<Option<Vec<u8>>, String> {
    read_opt(&sync_index_path(&app, &name)?)
}

#[tauri::command]
fn save_sync_index(app: tauri::AppHandle, name: String, bytes: Vec<u8>) -> Result<(), String> {
    atomic_write(&sync_index_path(&app, &name)?, &bytes)
}

// sync config (relay url + token + workspace key + enabled), JSON
#[tauri::command]
fn load_sync_config(app: tauri::AppHandle) -> Result<Option<Vec<u8>>, String> {
    read_opt(&data_dir(&app)?.join("sync.json"))
}

#[tauri::command]
fn save_sync_config(app: tauri::AppHandle, bytes: Vec<u8>) -> Result<(), String> {
    atomic_write(&data_dir(&app)?.join("sync.json"), &bytes)
}

#[tauri::command]
fn load_note(app: tauri::AppHandle, id: String) -> Result<Option<Vec<u8>>, String> {
    read_opt(&data_dir(&app)?.join("notes").join(format!("{}.bin", safe(&id)?)))
}

#[tauri::command]
fn save_note(app: tauri::AppHandle, id: String, bytes: Vec<u8>) -> Result<(), String> {
    atomic_write(
        &data_dir(&app)?.join("notes").join(format!("{}.bin", safe(&id)?)),
        &bytes,
    )
}

#[tauri::command]
fn delete_note_file(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let p = data_dir(&app)?.join("notes").join(format!("{}.bin", safe(&id)?));
    match fs::remove_file(&p) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn put_blob(app: tauri::AppHandle, blob_id: String, bytes: Vec<u8>) -> Result<(), String> {
    atomic_write(&data_dir(&app)?.join("blobs").join(safe(&blob_id)?), &bytes)
}

#[tauri::command]
fn get_blob(app: tauri::AppHandle, blob_id: String) -> Result<Option<Vec<u8>>, String> {
    read_opt(&data_dir(&app)?.join("blobs").join(safe(&blob_id)?))
}

/// List all stored blob ids (filenames). Used by the JS-side mark-sweep GC.
#[tauri::command]
fn list_blobs(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let dir = data_dir(&app)?.join("blobs");
    let mut out = Vec::new();
    let rd = match fs::read_dir(&dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(e.to_string()),
    };
    for entry in rd {
        // a partial enumeration error must FAIL the whole call (P1-G): a truncated blob
        // list could make GC delete a still-referenced blob. (caller treats Err -> [] -> no-op)
        let e = entry.map_err(|err| err.to_string())?;
        if let Ok(name) = e.file_name().into_string() {
            // blob ids never contain a dot (safe()); skip temp/partial files (e.g. <id>.tmp7)
            if !name.contains('.') {
                out.push(name);
            }
        }
    }
    Ok(out)
}

#[tauri::command]
fn delete_blob(app: tauri::AppHandle, blob_id: String) -> Result<(), String> {
    let p = data_dir(&app)?.join("blobs").join(safe(&blob_id)?);
    match fs::remove_file(&p) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// TEMP debug: webview -> stderr (dev log).
#[tauri::command]
fn dbg(msg: String) {
    eprintln!("[DBG] {msg}");
}

static QUIT_ACKS: AtomicU64 = AtomicU64::new(0);

/// A window calls this after flushing during the tray-quit handshake (P0-A).
#[tauri::command]
fn flush_ack() {
    QUIT_ACKS.fetch_add(1, Ordering::Relaxed);
}

/// Smoothly animate the window to a new height (keeps top-left + width). On macOS this
/// uses NSWindow setFrame:display:animate: (Core Animation) which is far smoother than
/// per-frame JS setSize (which forces a webview relayout each frame).
#[tauri::command]
fn animate_height(window: tauri::WebviewWindow, height: f64) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let win = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(p) = win.ns_window() {
                    let ptr = p as *mut objc2::runtime::AnyObject;
                    if !ptr.is_null() {
                        use objc2::msg_send;
                        use objc2::runtime::{AnyClass, AnyObject};
                        use objc2_foundation::{NSPoint, NSRect, NSSize};
                        unsafe {
                            let frame: NSRect = msg_send![&*ptr, frame];
                            // macOS origin is bottom-left: shift y to keep the TOP edge fixed
                            let new_y = frame.origin.y + (frame.size.height - height);
                            let nf = NSRect::new(
                                NSPoint::new(frame.origin.x, new_y),
                                NSSize::new(frame.size.width, height),
                            );
                            // animate ASYNCHRONOUSLY via NSAnimationContext so the main thread isn't
                            // blocked and the WKWebView keeps redrawing — setFrame:animate:YES spins a
                            // blocking run loop, which froze the webview and caused a black flash.
                            if let Some(ctx_cls) = AnyClass::get(c"NSAnimationContext") {
                                let _: () = msg_send![ctx_cls, beginGrouping];
                                let ctx: *mut AnyObject = msg_send![ctx_cls, currentContext];
                                let _: () = msg_send![ctx, setDuration: 0.16f64];
                                let animator: *mut AnyObject = msg_send![&*ptr, animator];
                                let _: () = msg_send![animator, setFrame: nf, display: true];
                                let _: () = msg_send![ctx_cls, endGrouping];
                            } else {
                                let _: () = msg_send![&*ptr, setFrame: nf, display: true, animate: true];
                            }
                        }
                    }
                }
            })
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let sf = window.scale_factor().map_err(|e| e.to_string())?;
        let cur = window.outer_size().map_err(|e| e.to_string())?;
        window
            .set_size(tauri::LogicalSize::new(cur.width as f64 / sf, height))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Set this window's overall opacity (1.0 = opaque, <1.0 = translucent). macOS NSWindow.alphaValue
/// — uniform see-through translucency (Apple Stickies「半透明」). Toggled per note.
#[tauri::command]
fn set_window_alpha(window: tauri::WebviewWindow, alpha: f64) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let win = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(p) = win.ns_window() {
                    let ptr = p as *mut objc2::runtime::AnyObject;
                    if !ptr.is_null() {
                        use objc2::msg_send;
                        unsafe {
                            let _: () = msg_send![&*ptr, setAlphaValue: alpha];
                        }
                    }
                }
            })
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, alpha);
    }
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state != tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        return;
                    }
                    let s = format!("{shortcut:?}");
                    eprintln!("[global-shortcut] {s} fired");
                    if s.contains("Digit0") || s.contains("KeyH") {
                        // macOS ⌥⌘0 or Windows Alt+H → fade/hide
                        let _ = app.emit("tray:fade", ());
                    } else if s.contains("KeyS") {
                        // Windows Alt+S → show (unfade)
                        let _ = app.emit("tray:show", ());
                    } else if s.contains("KeyN") {
                        let _ = app.emit("tray:new", ());
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        // native menu bar events (格式/颜色/新建) -> focused sticky editor. The tray menu has
        // its own handler; ids are disjoint ("fmt:"/"color:"/"note:" here vs new/show/quit there).
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            if let Some(cmd) = id.strip_prefix("fmt:") {
                emit_to_focused(app, "menu:format", cmd);
            } else if let Some(c) = id.strip_prefix("color:") {
                emit_to_focused(app, "menu:color", c);
            } else if id == "note:new" {
                let _ = app.emit("tray:new", ());
            } else if id == "note:delete" {
                emit_to_focused(app, "menu:delete", "");
            } else if let Some(op) = id.strip_prefix("win:") {
                // 浮动在最前面 / 半透明 / 透明度 are per-note (focused window); the rest are global -> manager
                if op == "ontop" || op == "translucent" || op.starts_with("alpha:") {
                    emit_to_focused(app, "menu:win", op);
                } else {
                    let _ = app.emit("manager:win", op.to_string());
                }
            }
        })
        .setup(|app| {
            // sweep leftover temp files from a previous hard-kill (P2-B); runs before any write.
            // scan the data-dir root (index.tmpN) as well as notes/ and blobs/.
            if let Ok(base) = data_dir(app.handle()) {
                for d in [base.clone(), base.join("notes"), base.join("blobs")] {
                    if let Ok(rd) = fs::read_dir(&d) {
                        for e in rd.flatten() {
                            if let Ok(n) = e.file_name().into_string() {
                                if n.contains(".tmp") {
                                    let _ = fs::remove_file(e.path());
                                }
                            }
                        }
                    }
                }
            }

            // tray icon with a small menu: new sticky / show manager / quit
            let new_i = MenuItemBuilder::with_id("new", "新建便签").build(app)?;
            let show_i = MenuItemBuilder::with_id("show", "便签列表").build(app)?;
            let quit_i = MenuItemBuilder::with_id("quit", "退出").build(app)?;
            let menu = MenuBuilder::new(app)
                .items(&[&new_i, &show_i, &quit_i])
                .build()?;
            let icon = app
                .default_window_icon()
                .cloned()
                .ok_or("missing default window icon")?;
            TrayIconBuilder::with_id("tray")
                .icon(icon)
                .tooltip("stickynote")
                .menu(&menu)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "new" => {
                        let _ = app.emit("tray:new", ());
                    }
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => {
                        // flush handshake (P0-A): wait until every window acks its flush
                        // (or a ~3s cap) instead of a fixed blind sleep.
                        let target = app.webview_windows().len() as u64;
                        QUIT_ACKS.store(0, Ordering::Relaxed);
                        let _ = app.emit("app:quit", ());
                        let handle = app.clone();
                        thread::spawn(move || {
                            for _ in 0..30 {
                                if QUIT_ACKS.load(Ordering::Relaxed) >= target {
                                    break;
                                }
                                thread::sleep(Duration::from_millis(100));
                            }
                            handle.exit(0);
                        });
                    }
                    _ => {}
                })
                .build(app)?;

            // ⌥⌘0 GLOBAL toggle: registered in RUST so it survives JS HMR/reload. The handler
            // is on the plugin Builder above; here we just register the shortcut.
            {
                use tauri_plugin_global_shortcut::GlobalShortcutExt;
                let gs = app.global_shortcut();
                // macOS: ⌥⌘0 toggle + ⌘⇧N new note
                // Windows: Alt+H hide / Alt+S show + Ctrl+Shift+N new note
                let keys = if cfg!(target_os = "macos") {
                    vec!["Alt+CommandOrControl+0", "Shift+CommandOrControl+N"]
                } else {
                    vec!["Alt+H", "Alt+S", "Control+Shift+N"]
                };
                for accel in keys {
                    match gs.register(accel) {
                        Ok(()) => eprintln!("[global-shortcut] {accel} registered OK"),
                        Err(e) => eprintln!("[global-shortcut] {accel} FAILED: {e}"),
                    }
                }
            }

            // closing the manager window HIDES it (resident app, macOS convention); only
            // the tray「退出」actually quits (P1-5). Bring it back via tray「便签列表」.
            if let Some(main) = app.get_webview_window("main") {
                let m = main.clone();
                main.on_window_event(move |e| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                        api.prevent_close();
                        let _ = m.hide();
                    }
                });
            }

            // ---- native macOS menu bar (Apple-Stickies style) ----
            // 格式/颜色 items carry "fmt:"/"color:" ids; on_menu_event routes them to the
            // focused sticky's editor. 编辑 uses system predefined items. Accelerators here
            // double as the app's keyboard shortcuts (Apple-matching), so they intercept the
            // keystroke before the webview — Tiptap's own keymap stays dormant (single toggle).
            let app_menu = SubmenuBuilder::new(app, "stickynote")
                .about(None)
                .separator()
                .quit()
                .build()?;

            let undo_i = MenuItemBuilder::with_id("fmt:undo", "撤销")
                .accelerator("CmdOrCtrl+Z")
                .build(app)?;
            let redo_i = MenuItemBuilder::with_id("fmt:redo", "重做")
                .accelerator("CmdOrCtrl+Shift+Z")
                .build(app)?;
            let copyplain_i = MenuItemBuilder::with_id("fmt:copyplain", "复制为纯文本")
                .accelerator("CmdOrCtrl+Shift+C")
                .build(app)?;
            let edit_menu = SubmenuBuilder::new(app, "编辑")
                .item(&undo_i)
                .item(&redo_i)
                .separator()
                .cut()
                .copy()
                .paste()
                .select_all()
                .separator()
                .item(&copyplain_i)
                .build()?;

            let bold_i = MenuItemBuilder::with_id("fmt:bold", "粗体")
                .accelerator("CmdOrCtrl+B")
                .build(app)?;
            let italic_i = MenuItemBuilder::with_id("fmt:italic", "斜体")
                .accelerator("CmdOrCtrl+I")
                .build(app)?;
            let underline_i = MenuItemBuilder::with_id("fmt:underline", "下划线")
                .accelerator("CmdOrCtrl+U")
                .build(app)?;
            let strike_i = MenuItemBuilder::with_id("fmt:strike", "删除线")
                .accelerator("CmdOrCtrl+Shift+X")
                .build(app)?;
            let bullet_i = MenuItemBuilder::with_id("fmt:bullet", "项目符号")
                .accelerator("CmdOrCtrl+Shift+8")
                .build(app)?;
            let ordered_i = MenuItemBuilder::with_id("fmt:ordered", "编号列表")
                .accelerator("CmdOrCtrl+Shift+7")
                .build(app)?;
            let task_i = MenuItemBuilder::with_id("fmt:task", "勾选清单")
                .accelerator("CmdOrCtrl+Shift+L")
                .build(app)?;
            // 调大/调小 (Apple Stickies Bigger/Smaller). Cmd+= is the bigger key (shown ⌘=); Cmd+-.
            let fontup_i = MenuItemBuilder::with_id("fmt:fontup", "调大")
                .accelerator("CmdOrCtrl+Equal")
                .build(app)?;
            let fontdown_i = MenuItemBuilder::with_id("fmt:fontdown", "调小")
                .accelerator("CmdOrCtrl+Minus")
                .build(app)?;
            // formatting batch: highlight / inline code / link / headings / blockquote / code block / hr / text color
            let highlight_i = MenuItemBuilder::with_id("fmt:highlight", "高亮")
                .accelerator("CmdOrCtrl+Shift+H")
                .build(app)?;
            let code_i = MenuItemBuilder::with_id("fmt:code", "行内代码")
                .accelerator("CmdOrCtrl+E")
                .build(app)?;
            let link_i = MenuItemBuilder::with_id("fmt:link", "链接…")
                .accelerator("CmdOrCtrl+K")
                .build(app)?;
            let h1_i = MenuItemBuilder::with_id("fmt:h1", "标题 1")
                .accelerator("CmdOrCtrl+Alt+1")
                .build(app)?;
            let h2_i = MenuItemBuilder::with_id("fmt:h2", "标题 2")
                .accelerator("CmdOrCtrl+Alt+2")
                .build(app)?;
            let h3_i = MenuItemBuilder::with_id("fmt:h3", "标题 3")
                .accelerator("CmdOrCtrl+Alt+3")
                .build(app)?;
            let quote_i = MenuItemBuilder::with_id("fmt:blockquote", "引用").build(app)?;
            let codeblock_i = MenuItemBuilder::with_id("fmt:codeblock", "代码块")
                .accelerator("CmdOrCtrl+Alt+C")
                .build(app)?;
            let hr_i = MenuItemBuilder::with_id("fmt:hr", "分隔线")
                .accelerator("CmdOrCtrl+Alt+Minus")
                .build(app)?;
            // 文字颜色 submenu (selection foreground color); ids fmt:tcolor:<key>
            let tdefault_i = MenuItemBuilder::with_id("fmt:tcolor:default", "默认").build(app)?;
            let mut tcolor_b = SubmenuBuilder::new(app, "文字颜色").item(&tdefault_i).separator();
            for (key, name) in [
                ("red", "红"),
                ("orange", "橙"),
                ("yellow", "黄"),
                ("green", "绿"),
                ("blue", "蓝"),
                ("purple", "紫"),
                ("gray", "灰"),
            ] {
                let it = MenuItemBuilder::with_id(format!("fmt:tcolor:{key}"), name).build(app)?;
                tcolor_b = tcolor_b.item(&it);
            }
            let tcolor_menu = tcolor_b.build()?;
            let format_menu = SubmenuBuilder::new(app, "格式")
                .item(&bold_i)
                .item(&italic_i)
                .item(&underline_i)
                .item(&strike_i)
                .item(&highlight_i)
                .item(&code_i)
                .separator()
                .item(&link_i)
                .item(&tcolor_menu)
                .separator()
                .item(&h1_i)
                .item(&h2_i)
                .item(&h3_i)
                .separator()
                .item(&bullet_i)
                .item(&ordered_i)
                .item(&task_i)
                .separator()
                .item(&quote_i)
                .item(&codeblock_i)
                .item(&hr_i)
                .separator()
                .item(&fontup_i)
                .item(&fontdown_i)
                .build()?;

            let mut color_b = SubmenuBuilder::new(app, "颜色");
            for (key, name) in [
                ("butter", "黄"),
                ("peach", "橙"),
                ("rose", "粉"),
                ("lavender", "紫"),
                ("sky", "蓝"),
                ("mint", "青"),
                ("sage", "绿"),
                ("graphite", "灰"),
            ] {
                let it = MenuItemBuilder::with_id(format!("color:{key}"), name).build(app)?;
                color_b = color_b.item(&it);
            }
            let color_menu = color_b.build()?;

            let new_i = MenuItemBuilder::with_id("note:new", "新建便签")
                .accelerator("CmdOrCtrl+N")
                .build(app)?;
            // ⌘W = delete this note (empty -> instant; has content -> confirm in the sticky).
            // NOTE: do NOT add the predefined close_window — it also binds ⌘W and would clash.
            let delete_i = MenuItemBuilder::with_id("note:delete", "删除便签")
                .accelerator("CmdOrCtrl+W")
                .build(app)?;
            let file_menu = SubmenuBuilder::new(app, "文件")
                .item(&new_i)
                .separator()
                .item(&delete_i)
                .build()?;
            // 窗口 menu (Apple Stickies parity): float-on-top (per-note) + global fold/front ops
            let ontop_i = MenuItemBuilder::with_id("win:ontop", "浮动在最前面")
                .accelerator("CmdOrCtrl+Alt+F")
                .build(app)?;
            let translucent_i = MenuItemBuilder::with_id("win:translucent", "半透明")
                .accelerator("CmdOrCtrl+Alt+T")
                .build(app)?;
            // 透明度 levels submenu (per-note window opacity, adjustable)
            let mut alpha_b = SubmenuBuilder::new(app, "透明度");
            for (mid, label) in [
                ("win:alpha:1", "不透明"),
                ("win:alpha:0.85", "轻微 (85%)"),
                ("win:alpha:0.7", "中等 (70%)"),
                ("win:alpha:0.55", "较透 (55%)"),
                ("win:alpha:0.4", "很透 (40%)"),
            ] {
                let it = MenuItemBuilder::with_id(mid, label).build(app)?;
                alpha_b = alpha_b.item(&it);
            }
            let alpha_menu = alpha_b.build()?;
            let collapseall_i = MenuItemBuilder::with_id("win:collapseall", "全部折叠").build(app)?;
            let expandall_i = MenuItemBuilder::with_id("win:expandall", "全部展开").build(app)?;
            let fronts_i = MenuItemBuilder::with_id("win:fronts", "前置全部窗口").build(app)?;
            let window_menu = SubmenuBuilder::new(app, "窗口")
                .item(&ontop_i)
                .item(&translucent_i)
                .item(&alpha_menu)
                .separator()
                .item(&collapseall_i)
                .item(&expandall_i)
                .item(&fronts_i)
                .separator()
                .minimize()
                .build()?;

            let app_bar = MenuBuilder::new(app)
                .item(&app_menu)
                .item(&file_menu)
                .item(&edit_menu)
                .item(&format_menu)
                .item(&color_menu)
                .item(&window_menu)
                .build()?;
            app.handle().set_menu(app_bar)?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_index,
            save_index,
            load_sync_index,
            save_sync_index,
            load_sync_config,
            save_sync_config,
            load_note,
            save_note,
            delete_note_file,
            put_blob,
            get_blob,
            list_blobs,
            delete_blob,
            flush_ack,
            animate_height,
            set_window_alpha,
            dbg
        ])
        .run(tauri::generate_context!())
        .expect("error while running stickynote");
}
