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
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};
// MenuBuilder/MenuItemBuilder are now used ONLY by the macOS native menu bar (the tray dropped its
// native menu — the popover panel replaces it), so gate the import to avoid an unused-import warning
// on Windows.
#[cfg(target_os = "macos")]
use tauri::menu::{MenuBuilder, MenuItemBuilder};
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
    // Real builds ALWAYS use "stickynote/" so a version update never moves notes or resets config
    // (the data lives in Application Support, untouched by reinstalling the .app). A dev/test launch
    // sets STICKYNOTE_DEV_DATA=1 to use a SEPARATE dir, so rebuilding + relaunching the dev app for
    // smoke tests can never disturb the installed app's real notes, positions, or sync config.
    let sub = if std::env::var_os("STICKYNOTE_DEV_DATA").is_some() {
        "stickynote-dev"
    } else {
        "stickynote"
    };
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join(sub);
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
/// Count of disk writes currently in flight. The tray-quit handshake waits for this to reach 0
/// before exit(0) so a slow/large save can't be cut off mid-rename (audit B7). Every persistence
/// command funnels through atomic_write, so wrapping it here covers save_note/index/blob/etc.
static INFLIGHT_WRITES: AtomicU64 = AtomicU64::new(0);

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    INFLIGHT_WRITES.fetch_add(1, Ordering::SeqCst);
    let r = atomic_write_inner(path, bytes);
    INFLIGHT_WRITES.fetch_sub(1, Ordering::SeqCst);
    r
}

fn atomic_write_inner(path: &Path, bytes: &[u8]) -> Result<(), String> {
    // unique temp name per write (P1-1): concurrent writes to the same target must not
    // truncate each other's temp file. rename(2) within the dir stays atomic. The pid keeps
    // names unique ACROSS processes too (defense-in-depth under the single-instance guard).
    let n = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp{}-{n}", std::process::id()));
    {
        let mut f = fs::File::create(&tmp).map_err(|e| e.to_string())?;
        f.write_all(bytes).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })?;
    // fsync the PARENT directory so the rename itself survives power loss — without this a save can
    // return Ok yet the new directory entry is lost after a crash, silently reverting the edit
    // (audit B25). Unix only; Windows has no directory fsync and different rename durability.
    #[cfg(unix)]
    if let Some(dir) = path.parent() {
        if let Ok(d) = fs::File::open(dir) {
            let _ = d.sync_all();
        }
    }
    Ok(())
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

/// A stored blob's id + how many seconds ago it was last written. GC skips very-new blobs.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BlobInfo {
    id: String,
    age_secs: u64,
}

/// List all stored blobs (id + age). Used by the JS-side mark-sweep GC, which must NOT delete a
/// freshly written blob whose referencing note is still inside its save debounce (audit B3).
#[tauri::command]
fn list_blobs(app: tauri::AppHandle) -> Result<Vec<BlobInfo>, String> {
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
                // an unreadable/future mtime -> age 0 -> treated as brand-new -> GC skips it
                // (favor never deleting a live blob over reclaiming an orphan promptly)
                let age_secs = e
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.elapsed().ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                out.push(BlobInfo { id: name, age_secs });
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

/// Append a line to the on-disk error log (data_dir/stickynote.log), size-capped. Best-effort — a
/// bundled app's stderr is discarded by LaunchServices, so a FILE is the only surface that survives
/// a real (Finder/Dock) launch (cross-model review: eprintln alone is invisible in production).
fn append_log(dir: &Path, line: &str) {
    let path = dir.join("stickynote.log");
    // crude rotation: an error log rarely grows, but never let it run away — drop old past ~1 MiB.
    if let Ok(m) = fs::metadata(&path) {
        if m.len() > 1_000_000 {
            let _ = fs::write(&path, "");
        }
    }
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&path) {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(f, "[{ts}] {line}");
    }
}

/// Webview → error-log bridge for UNCAUGHT errors (window.onerror / unhandledrejection). NOT debug
/// spam — only error paths call it — so a bundled app's silent failures ("image gone / not syncing")
/// become diagnosable after the fact from data_dir/stickynote.log (Fable TOP5 #5).
#[tauri::command]
fn log_error(app: tauri::AppHandle, msg: String) {
    eprintln!("[webview-error] {msg}"); // visible when launched from a terminal / tauri dev
    if let Ok(dir) = data_dir(&app) {
        append_log(&dir, &format!("[webview-error] {msg}")); // and on disk for bundled launches
    }
}

static QUIT_ACKS: AtomicU64 = AtomicU64::new(0);
/// Set once the tray-quit handshake starts, so a second「退出」click doesn't zero the ack
/// count and race the exit before the re-acks land (audit B7).
static QUITTING: AtomicBool = AtomicBool::new(false);

/// A window calls this after flushing during the tray-quit handshake (P0-A).
#[tauri::command]
fn flush_ack() {
    QUIT_ACKS.fetch_add(1, Ordering::SeqCst);
}

/// Start the quit flush handshake and exit. Shared by the tray「退出」and the macOS ⌘Q menu item
/// so EVERY quit path flushes — ⌘Q used to hit Tauri's default quit and bypass this entirely,
/// dropping unsaved edits (audit B7 review follow-up).
fn begin_quit(app: &tauri::AppHandle) {
    // ignore repeat quit requests — restarting the handshake would zero the ack count and could
    // exit before the re-acks arrive (audit B7).
    if QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    // wait until every window acks its flush AND every in-flight disk write has drained, up to a
    // 10s cap. The old 3s cap could exit(0) mid-rename on a large save (a multi-MB doc marshalled
    // through the JSON IPC bridge takes seconds), silently dropping the last edit (audit B7).
    let target = app.webview_windows().len() as u64;
    QUIT_ACKS.store(0, Ordering::SeqCst);
    let _ = app.emit("app:quit", ());
    let handle = app.clone();
    thread::spawn(move || {
        for i in 0..100 {
            let acked = QUIT_ACKS.load(Ordering::SeqCst) >= target;
            let quiescent = INFLIGHT_WRITES.load(Ordering::SeqCst) == 0;
            if acked && quiescent {
                break;
            }
            if i == 99 {
                eprintln!(
                    "[quit] timed out after 10s: {}/{} windows acked, {} write(s) still in flight — some edits may not have flushed",
                    QUIT_ACKS.load(Ordering::SeqCst),
                    target,
                    INFLIGHT_WRITES.load(Ordering::SeqCst)
                );
            }
            thread::sleep(Duration::from_millis(100));
        }
        handle.exit(0);
    });
}

/// Popover「退出」→ the same flush handshake as ⌘Q (never a bare exit; there's no tray menu anymore).
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    begin_quit(&app);
}

/// When the tray popover was last auto-hidden (blur or a toggle-close). A tray left-click that
/// arrives immediately after a blur-hide (i.e. the very click that dismissed a focused popover)
/// must NOT reopen it — otherwise the panel flickers instead of toggling shut.
static POPOVER_LAST_HIDE: Mutex<Option<Instant>> = Mutex::new(None);

fn stamp_popover_hide() {
    if let Ok(mut g) = POPOVER_LAST_HIDE.lock() {
        *g = Some(Instant::now());
    }
}

/// True if the popover was auto-hidden within the last 250ms — used to absorb the blur-then-click
/// double event (the very click that dismissed a focused popover must not immediately reopen it).
fn popover_recently_hidden() -> bool {
    if let Ok(g) = POPOVER_LAST_HIDE.lock() {
        if let Some(t) = *g {
            return t.elapsed() < Duration::from_millis(250);
        }
    }
    false
}

/// Position the popover panel next to the tray icon (all args PHYSICAL px) and show + focus it.
/// `mon` = the bounds (mx, my, mw, mh) of the monitor UNDER the icon, so a multi-display / mixed-DPI
/// setup places the panel on the right screen instead of teleporting it to the primary. Defaults to
/// below the icon (macOS menu bar at top); if that would overflow the monitor's bottom (a Windows
/// bottom taskbar), it flips ABOVE the icon. Both axes are clamped to the monitor. The webview
/// reloads its manifest on the `popover:show` event so counts/recent notes are always fresh.
fn place_popover(win: &tauri::WebviewWindow, icon_x: f64, icon_y: f64, icon_w: f64, icon_h: f64, mon: Option<(f64, f64, f64, f64)>) {
    let scale = win.scale_factor().unwrap_or(1.0);
    // outer_size is the last size fit() left (config 460 on the first show); good enough for the
    // flip/clamp decision — JS resizes to the exact content height right after show.
    let (pw, ph) = win
        .outer_size()
        .map(|s| (s.width as f64, s.height as f64))
        .unwrap_or((300.0 * scale, 460.0 * scale));
    let gap = 2.0 * scale;
    let mut x = icon_x + icon_w / 2.0 - pw / 2.0;
    let mut y = icon_y + icon_h + gap; // default: below the icon
    if let Some((mx, my, mw, mh)) = mon {
        let pad = 4.0 * scale;
        if y + ph > my + mh - pad {
            y = icon_y - ph - gap; // would overflow the bottom → flip above the icon
        }
        x = x.clamp(mx + pad, (mx + mw - pw - pad).max(mx + pad));
        y = y.clamp(my + pad, (my + mh - ph - pad).max(my + pad));
    }
    let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
    let _ = win.show();
    let _ = win.set_focus();
    let _ = win.emit("popover:show", ());
}

/// Set this window's overall opacity (1.0 = opaque, <1.0 = translucent). macOS NSWindow.alphaValue;
/// Windows WS_EX_LAYERED + SetLayeredWindowAttributes — uniform see-through translucency
/// (Apple Stickies「半透明」+ the global fade shortcut). Toggled per note.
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
    #[cfg(target_os = "windows")]
    {
        let win = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(h) = win.hwnd() {
                    use windows_sys::Win32::UI::WindowsAndMessaging::{
                        GetWindowLongPtrW, SetLayeredWindowAttributes, SetWindowLongPtrW,
                        GWL_EXSTYLE, LWA_ALPHA, WS_EX_LAYERED,
                    };
                    let hwnd = h.0 as windows_sys::Win32::Foundation::HWND;
                    // floor at 0.05 — the global fade uses 0.08; never let a window go fully
                    // invisible+click-through by accident
                    let a = (alpha.clamp(0.05, 1.0) * 255.0).round() as u8;
                    unsafe {
                        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex | WS_EX_LAYERED as isize);
                        SetLayeredWindowAttributes(hwnd, 0, a, LWA_ALPHA);
                    }
                }
            })
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (window, alpha);
    }
    Ok(())
}

fn main() {
    tauri::Builder::default()
        // MUST be the first plugin: a second launch (double-clicking the shortcut again — the
        // norm on Windows) would share the data dir, corrupt index.bin and let blob GC wipe
        // images (audit B1). Instead it focuses the existing instance's manager.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state != tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        return;
                    }
                    use tauri_plugin_global_shortcut::Code;
                    // route by KEY only — the modifiers were already enforced at registration,
                    // and key comparison doesn't depend on Debug-format strings staying stable.
                    match shortcut.key {
                        // macOS ⌥⌘0 or Windows Alt+H → fade/hide
                        Code::Digit0 | Code::KeyH => {
                            let _ = app.emit("tray:fade", ());
                        }
                        // Windows Alt+S → show (unfade)
                        Code::KeyS => {
                            let _ = app.emit("tray:show", ());
                        }
                        // macOS ⌘⇧N or Windows Alt+N → new note
                        Code::KeyN => {
                            let _ = app.emit("tray:new", ());
                        }
                        _ => {}
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        // launch-at-login (opt-in via the popover ⚙). macOS uses a LaunchAgent (no System Events
        // prompt); Windows uses the registry Run key. The autostart entry points at the installed
        // .app / .exe, so it only fires for a real install, not a dev run.
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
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
            } else if id == "menu:quit" {
                begin_quit(app); // macOS ⌘Q → same flush handshake as the tray「退出」(B7)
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
            // menu-bar / tray app: don't occupy a Dock slot or a ⌘Tab entry — the tray icon is the
            // entry point (新建 / 便签列表 / 退出). Accessory keeps all note windows fully usable.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            // route uncaught Rust panics to the on-disk error log — a bundled app's stderr is
            // discarded by LaunchServices so eprintln alone is invisible in production. Chain the
            // previous hook so the default backtrace still reaches stderr under `tauri dev`.
            if let Ok(base) = data_dir(app.handle()) {
                append_log(&base, &format!("[start] stickynote {}", env!("CARGO_PKG_VERSION"))); // session marker
                let prev = std::panic::take_hook();
                std::panic::set_hook(Box::new(move |info| {
                    append_log(&base, &format!("[panic] {info}"));
                    prev(info);
                }));
            }

            // sweep leftover temp files from a previous hard-kill (P2-B); runs before any write.
            // scan the data-dir root (index.tmpN) as well as notes/ and blobs/.
            if let Ok(base) = data_dir(app.handle()) {
                for d in [base.clone(), base.join("notes"), base.join("blobs")] {
                    if let Ok(rd) = fs::read_dir(&d) {
                        for e in rd.flatten() {
                            if let Ok(n) = e.file_name().into_string() {
                                if n.contains(".tmp") {
                                    // only sweep STALE temp files — a fresh one may belong to a
                                    // concurrent writer (audit B1 defense-in-depth)
                                    let stale = e
                                        .metadata()
                                        .and_then(|m| m.modified())
                                        .ok()
                                        .and_then(|t| t.elapsed().ok())
                                        .map(|d| d.as_secs() > 300)
                                        .unwrap_or(true);
                                    if stale {
                                        let _ = fs::remove_file(e.path());
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // The tray icon opens the WPS-style popover panel on EITHER click — no native menu
            // anymore (the popover carries every action: 新建 / 隐藏·显示所有 / 折叠·展开 / 前置 / 列表 / 设置 / 退出).
            let icon = app
                .default_window_icon()
                .cloned()
                .ok_or("missing default window icon")?;
            TrayIconBuilder::with_id("tray")
                .icon(icon)
                .tooltip("stickynote")
                .on_tray_icon_event(|tray, event| {
                    use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
                    if let TrayIconEvent::Click {
                        button,
                        button_state: MouseButtonState::Up,
                        rect,
                        ..
                    } = event
                    {
                        // either button opens/toggles the popover — no native menu to show
                        if !matches!(button, MouseButton::Left | MouseButton::Right) {
                            return;
                        }
                        let Some(win) = tray.app_handle().get_webview_window("popover") else {
                            return;
                        };
                        // click while open → dismiss
                        if win.is_visible().unwrap_or(false) {
                            stamp_popover_hide();
                            let _ = win.hide();
                            return;
                        }
                        if popover_recently_hidden() {
                            return; // the click that just dismissed a focused popover — don't reopen
                        }
                        // rough icon center (popover's own scale) only to FIND the monitor under it;
                        // then re-convert the rect with THAT monitor's scale (fixes mixed-DPI drift).
                        // rect's type tauri::tray::Rect is private, so we only ever touch its fields.
                        let s0 = win.scale_factor().unwrap_or(1.0);
                        let p0 = rect.position.to_physical::<f64>(s0);
                        let z0 = rect.size.to_physical::<f64>(s0);
                        let (cx, cy) = (p0.x + z0.width / 2.0, p0.y + z0.height / 2.0);
                        let mut mon: Option<(f64, f64, f64, f64)> = None;
                        let mut scale = s0;
                        if let Ok(mons) = win.available_monitors() {
                            for m in mons {
                                let mp = m.position();
                                let ms = m.size();
                                let (mx, my, mw, mh) = (mp.x as f64, mp.y as f64, ms.width as f64, ms.height as f64);
                                if cx >= mx && cx < mx + mw && cy >= my && cy < my + mh {
                                    mon = Some((mx, my, mw, mh));
                                    scale = m.scale_factor();
                                    break;
                                }
                            }
                        }
                        let ip = rect.position.to_physical::<f64>(scale);
                        let is = rect.size.to_physical::<f64>(scale);
                        place_popover(&win, ip.x, ip.y, is.width, is.height, mon);
                    }
                })
                .build(app)?;

            // ⌥⌘0 GLOBAL toggle: registered in RUST so it survives JS HMR/reload. The handler
            // is on the plugin Builder above; here we just register the shortcut.
            {
                use tauri_plugin_global_shortcut::GlobalShortcutExt;
                let gs = app.global_shortcut();
                // macOS: ⌥⌘0 toggle + ⌘⇧N new note
                // Windows: Alt+H hide / Alt+S show / Alt+N new note
                let keys = if cfg!(target_os = "macos") {
                    vec!["Alt+CommandOrControl+0", "Shift+CommandOrControl+N"]
                } else {
                    vec!["Alt+H", "Alt+S", "Alt+N"]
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

            // popover dismisses when it loses focus (click anywhere else) — standard menu-panel
            // behavior; the stamp lets a tray click that CAUSED the blur avoid instantly reopening it.
            if let Some(pop) = app.get_webview_window("popover") {
                let p = pop.clone();
                pop.on_window_event(move |e| {
                    if let tauri::WindowEvent::Focused(false) = e {
                        stamp_popover_hide();
                        let _ = p.hide();
                    }
                });
            }

            // ---- native menu bar: macOS ONLY (Apple-Stickies style) ----
            // On Windows, set_menu would bolt a classic Win32 menu strip onto EVERY window —
            // including each 260px borderless sticky — so the whole block is gated off there;
            // sticky.ts mirrors the accelerators in a JS keydown fallback instead.
            // 格式/颜色 items carry "fmt:"/"color:" ids; on_menu_event routes them to the
            // focused sticky's editor. 编辑 uses system predefined items. Accelerators here
            // double as the app's keyboard shortcuts (Apple-matching), so they intercept the
            // keystroke before the webview — Tiptap's own keymap stays dormant (single toggle).
            #[cfg(target_os = "macos")]
            {
            use tauri::menu::SubmenuBuilder;
            // custom ⌘Q (not the predefined .quit(), which bypasses the flush handshake) → begin_quit
            let quit_i = MenuItemBuilder::with_id("menu:quit", "退出 stickynote")
                .accelerator("CmdOrCtrl+Q")
                .build(app)?;
            let app_menu = SubmenuBuilder::new(app, "stickynote")
                .about(None)
                .separator()
                .item(&quit_i)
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
            }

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
            set_window_alpha,
            quit_app,
            log_error
        ])
        .run(tauri::generate_context!())
        .expect("error while running stickynote");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_log_writes_a_line() {
        let dir = std::env::temp_dir().join(format!("sn-logtest-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        append_log(&dir, "hello world");
        let content = fs::read_to_string(dir.join("stickynote.log")).unwrap();
        assert!(content.contains("hello world"), "log line not written: {content:?}");
        assert!(content.starts_with('['), "missing timestamp prefix: {content:?}");
        let _ = fs::remove_dir_all(&dir);
    }
}
