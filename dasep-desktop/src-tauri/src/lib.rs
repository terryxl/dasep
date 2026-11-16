//! DASEP Desktop 后端入口（Tauri v2 空壳）。
//! 业务逻辑保持在前端 / 宿主进程中，Rust 侧仅承担窗口与系统能力。

mod desktop;

use std::fs;
use std::path::Path;
use tauri::Manager;

/// 壳拉起的内置 DSH 子进程句柄（P3）。放进 Tauri state 保活：
/// Child 直接 drop 不会 kill，但会被忘记；显式持有便于退出时统一回收。
/// Mutex<Option<Child>>：Tauri state 要求 Send + Sync + 'static。
/// 由 Tauri state 持有以保活；`RunEvent::Exit` 时取出 kill，避免安装形态下留孤儿 DSH 进程。
struct BackendChild(std::sync::Mutex<Option<std::process::Child>>);

/// 示例命令：前端 `invoke("greet", { name })` 调用后返回问候语。
#[tauri::command]
fn greet(name: &str) -> String {
    format!("你好，{}！消息来自 Rust 后端（Tauri 已联通）。", name)
}

/// 前端 `invoke("write_text_file", { path, contents })`：把 UTF-8 文本写到指定路径。
/// 父目录不存在则逐级创建；用于「导出另存为」这类由前端选好路径、壳进程负责落盘的口径。
#[tauri::command]
fn write_text_file(path: String, contents: String) -> Result<(), String> {
    let target = Path::new(&path);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    fs::write(target, contents).map_err(|e| format!("写入文件失败：{e}"))
}

/// 前端 `invoke("read_file_bytes", { path })`：读取任意本地文件的**原始字节**。
#[tauri::command]
fn read_file_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = fs::read(&path).map_err(|e| format!("读取文件失败：{e}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 从 `catch_unwind` 的 panic payload 里提取可读文案。
fn panic_payload_message(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "<非字符串 panic payload>".to_string()
    }
}

/// 判断 Tauri 启动错误是否属于「WebView2 锁占用 / create webview 失败」一类。
fn is_busy_error(msg: &str) -> bool {
    let m = msg.to_lowercase();
    m.contains("0x800700aa")
        || m.contains("0x8000ffff")
        || m.contains("error_busy")
        || m.contains("create webview")
}

/// 判断是否为「应用数据目录访问被拒绝 / os error 5」一类。
fn is_access_denied(msg: &str) -> bool {
    let m = msg.to_lowercase();
    m.contains("os error 5")
        || m.contains("拒绝访问")
        || m.contains("access is denied")
        || m.contains("accessdenied")
        || m.contains("e_accessdenied")
}

/// 打印「启动失败」的自救指引。
fn suggest_data_dir_fix(identifier: &str) {
    let local = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| "%LOCALAPPDATA%".to_string());
    let dir = format!("{}\\{}", local, identifier);
    eprintln!("[self-heal] 该错误与「webview 数据目录 / WebView2 锁」相关，排查顺序：");
    eprintln!("[self-heal]   目标目录：{dir}");
    eprintln!("[self-heal]   1) 结束孤儿 WebView2 宿主，再删数据目录，然后重试：");
    eprintln!("[self-heal]        taskkill /F /IM msedgewebview2.exe");
    eprintln!("[self-heal]        Remove-Item -Recurse -Force \"{dir}\"");
    eprintln!("[self-heal]   2) 把项目目录 / exe 加入杀软与 Windows Defender 排除列表");
}

// ─────────────────────────── Windows 专用：进程探测 / 清理 ───────────────────────────

#[cfg(windows)]
fn hide_console(cmd: &mut std::process::Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

/// 是否有**另一个**本 app 实例在运行（tasklist 里除自身外还有 dasep-desktop.exe）。
#[cfg(windows)]
fn another_instance_running() -> bool {
    let mut c = std::process::Command::new("tasklist");
    hide_console(&mut c);
    let out = c
        .args(["/FI", "IMAGENAME eq dasep-desktop.exe", "/FO", "CSV", "/NH"])
        .output();
    match out {
        Ok(o) => {
            let s = String::from_utf8_lossy(&o.stdout).to_lowercase();
            s.lines().filter(|l| l.contains("dasep-desktop.exe")).count() > 1
        }
        Err(_) => false,
    }
}

/// 列出与本 app 数据目录相关的 WebView2 宿主进程 PID
/// （`msedgewebview2.exe` 且命令行含本 app identifier）。
#[cfg(windows)]
fn list_our_webview_brokers(identifier: &str) -> Vec<u32> {
    let filter = format!(
        "name='msedgewebview2.exe' and CommandLine like '%{}%'",
        identifier
    );
    let mut c = std::process::Command::new("wmic");
    hide_console(&mut c);
    let out = c
        .args([
            "process",
            "where",
            filter.as_str(),
            "get",
            "ProcessId",
            "/format:value",
        ])
        .output();
    let Ok(o) = out else {
        return Vec::new();
    };
    let text = String::from_utf8_lossy(&o.stdout);
    text.lines()
        .filter_map(|l| l.trim().strip_prefix("ProcessId="))
        .filter_map(|p| p.trim().parse::<u32>().ok())
        .filter(|&p| p != 0)
        .collect()
}

#[cfg(windows)]
fn kill_pid(pid: u32) {
    let pid_s = pid.to_string();
    let mut c = std::process::Command::new("taskkill");
    hide_console(&mut c);
    let _ = c.args(["/F", "/PID", pid_s.as_str()]).output();
}

/// B′ 启动自愈合（修正版，针对真实根因）。
///
/// 背景：`tauri dev` 监视 `src-tauri`，文件一变就**杀掉正在运行的 app 并立即重启**；
/// 被杀 app 的 WebView2 宿主（`msedgewebview2.exe`）不会随之退出，变成**孤儿**并
/// 继续占用 `<app_local_data>/EBWebView`（WebView2 真实数据目录）→ 新实例
/// `create_webview` 即报 `0x800700AA`（资源占用）/ `0x8000FFFF`（灾难性故障）。
///
/// 策略（**只在确有孤儿时动手**，避免每次启动都丢 WebView2 本地状态）：
///   1) 若已有另一个本 app 实例在跑 → 不动（交由单实例逻辑）；
///   2) 否则检查是否存在本 app 的孤儿 WebView2 宿主：有 → 杀掉 → 清 `EBWebView`；
///   3) 无孤儿 → 什么都不做（保留正常缓存 / 登录态）。
#[cfg(windows)]
fn prepare_webview_data_dir(identifier: &str) {
    let Some(local) = std::env::var("LOCALAPPDATA").ok() else {
        return;
    };
    let dir = Path::new(&local).join(identifier);
    let ebwebview = dir.join("EBWebView");

    if another_instance_running() {
        eprintln!("[self-heal] 检测到另一个本 app 实例在运行 → 交由单实例逻辑，跳过数据目录清理");
        return;
    }

    let orphans = list_our_webview_brokers(identifier);
    if orphans.is_empty() {
        return; // 无孤儿：保留现状，不清
    }

    eprintln!("[self-heal] 发现孤儿 WebView2 宿主 {orphans:?} → 清理后重置 EBWebView");
    for pid in orphans {
        kill_pid(pid);
    }
    if ebwebview.exists() {
        match fs::remove_dir_all(&ebwebview) {
            Ok(()) => eprintln!("[self-heal] ✓ 已重置 EBWebView"),
            Err(e) => eprintln!("[self-heal] ! 仍无法清理 EBWebView（{e}），继续尝试启动"),
        }
    }
}

#[cfg(not(windows))]
fn prepare_webview_data_dir(_identifier: &str) {}

/// 启动诊断：从 **exe 自身进程上下文** 打印 webview 数据目录的路径 / 存在性 / 写入探测。
/// （PowerShell 能写 ≠ exe 能写；这段用于区分「环境权限」与「进程级拦截」。）
#[cfg(windows)]
fn diagnose_data_dir(identifier: &str) {
    let local = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| "<未设置>".into());
    let dir = Path::new(&local).join(identifier);
    eprintln!("[diag] LOCALAPPDATA      = {local}");
    eprintln!("[diag] webview 数据目录 = {dir:?}");
    eprintln!("[diag] 已存在           = {}", dir.exists());
    match fs::create_dir_all(&dir) {
        Ok(()) => {
            let probe = dir.join("__dasep_probe.tmp");
            match fs::write(&probe, b"ok") {
                Ok(()) => {
                    let _ = fs::remove_file(&probe);
                    eprintln!("[diag] 写入探测         = OK（exe 可写该目录）");
                }
                Err(e) => eprintln!("[diag] 写入探测         = 失败（exe 被拒写）：{e}"),
            }
        }
        Err(e) => eprintln!("[diag] create_dir_all   = 失败：{e}"),
    }
}

#[cfg(not(windows))]
fn diagnose_data_dir(_identifier: &str) {}

/// 建窗前置检查：确保 webview 数据目录可创建（失败给出精确指引）。
#[cfg(windows)]
fn preflight_webview_data_dir(identifier: &str) {
    let Some(local) = std::env::var("LOCALAPPDATA").ok() else {
        return;
    };
    let dir = Path::new(&local).join(identifier);
    if dir.exists() {
        return;
    }
    if let Err(e) = fs::create_dir_all(&dir) {
        eprintln!("[self-heal] create_dir_all({dir:?}) 失败：{e}");
        suggest_data_dir_fix(identifier);
        std::process::exit(1);
    }
    eprintln!("[self-heal] ✓ 已预建 webview 数据目录 {:?}", dir);
}

#[cfg(not(windows))]
fn preflight_webview_data_dir(_identifier: &str) {}

/// 前端 `invoke("activate_main_window")`：显示主窗口并强制前置。
///
/// 前端首帧渲染完成后调用（替代 JS 侧 `show() + setFocus()`）—— JS 的 setFocus 走
/// 裸 `SetForegroundWindow`，在 Windows 前台锁定下会被静默忽略，窗口只「显示」不「激活」，
/// 于是停在别的程序后面、任务栏第一下点击像没反应。详见 `desktop/activate.rs`。
#[tauri::command]
fn activate_main_window(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window(desktop::activate::MAIN_WINDOW) {
        desktop::activate::show_and_activate(&win);
    }
}

/// 组装 Tauri Builder（单实例 + 对话框 + 命令 + 窗口事件）。
fn build_app() -> tauri::Builder<tauri::Wry> {
    tauri::Builder::default()
        // 原生目录选择对话框：前端 `open({ directory: true })` 走它。
        .plugin(tauri_plugin_dialog::init())
        // A 单实例：第二个启动聚焦已有窗口而非再建一个 webview（避免双开抢 WebView2 锁）。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                // 被第二次启动唤起时必须**真正前置**（前台锁定会让 set_focus 静默失败，
                // 用户看到的就是「点了图标没反应，要点两次」）。
                desktop::activate::show_and_activate(&win);
            }
        }))
        .invoke_handler(tauri::generate_handler![
            greet,
            write_text_file,
            read_file_bytes,
            activate_main_window,
            desktop::reveal::reveal_path,
            desktop::open::open_external,
            desktop::open::open_path
        ])
        .setup(|app| {
            desktop::setup(app)?;
            // P3：随包运行时。dev 形态（resourceDir 下没有 runtime.json）直接跳过，
            // 不改 env、不 spawn；release 注入 DASEP_RESOURCE_DIR 等路径，并在 payload
            // 真的带了内置 node + DSH 入口时拉起 DSH（条件不满足就保持外部启动器负责）。
            // 见 desktop/runtime.rs 与 docs/dasep/runtime-dependencies.zh.md §6 阶段 B。
            if desktop::runtime::inject_bundled_env(app) {
                if let Ok(dir) = app.path().resource_dir() {
                    if let Some(child) = desktop::runtime::try_start_backend(&dir) {
                        app.manage(BackendChild(std::sync::Mutex::new(Some(child))));
                    }
                }
            }
            // 排障：把本进程的完整性级别打进日志。打开外链 / 托盘图标能否工作，
            // 只取决于「本进程 vs 桌面 Shell(explorer)」的完整性是否同级
            // （UIPI 只放行同级或从高到低的消息，低→高会被静默丢弃）。
            eprintln!(
                "[boot] pid={} 提权={} 完整性={}",
                std::process::id(),
                desktop::open::current_process_elevated(),
                desktop::open::current_process_integrity()
            );

            // 窗口 visible=false 启动（tauri.conf.json）：前端首帧渲染好后调 show()。
            // 这里加兜底：4s 内前端没起来（页面加载失败 / JS 崩溃）就强制显示，
            // 避免「启动后窗口永远不出现」。前端先 show 时本兜底自动变成空操作。
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(4));
                let inner_handle = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    if let Some(win) = inner_handle.get_webview_window("main") {
                        match win.is_visible() {
                            Ok(false) => {
                                eprintln!("[boot] 前端 4s 未触发显示，兜底 show 主窗口");
                                // 兜底路径同样必须强制前置（否则窗口停在后台，用户以为没启动）。
                                desktop::activate::show_and_activate(&win);
                            }
                            Ok(true) => {} // 前端已显示，无需处理
                            Err(e) => eprintln!("[boot] is_visible 查询失败（跳过兜底显示）：{e}"),
                        }
                    }
                });
            });
            Ok(())
        })
        .on_window_event(desktop::on_window_event)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 让 panic 带 backtrace，便于定位（仅诊断用，不影响正常路径）。
    if std::env::var_os("RUST_BACKTRACE").is_none() {
        std::env::set_var("RUST_BACKTRACE", "1");
    }

    // generate_context! 会内嵌前端资源，只调用一次。
    // 显式标注运行时类型，否则 `.config()` 处无法推断 `Runtime`（E0283）。
    let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
    // 取 identifier（tauri.conf.json 的 com.dasep.desktop）用于定位本 app 的数据目录。
    let identifier = context.config().identifier.clone();

    // 启动前：诊断 → 自愈合（孤儿 broker）→ 预建目录。均在建窗前、从 exe 自身上下文执行。
    diagnose_data_dir(&identifier);
    prepare_webview_data_dir(&identifier);
    preflight_webview_data_dir(&identifier);

    // ⚠️ Tauri 在建窗 / setup 失败时通常**直接 panic**（而非返回 Err），
    // 故用 catch_unwind 兜住，输出干净的自救指引 + **真实 panic 文案**。
    // 只跑一次事件循环（同进程二次 run 事件循环本身不可靠，故不重试重跑）。
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let app = build_app().build(context)?;
        // 诊断：程序「静默退出（exit 0）」时**没有**任何日志，用户只能看到窗口消失、
        // dev-all 跟着把 host/DSH 全停。这里把窗口销毁 / 退出请求 / 事件循环结束都落一行日志，
        // 下次再闪退就能直接从 stderr 看出是哪一路触发的（托盘「退出」= ExitRequested code=Some(0)）。
        app.run(|app, event| match &event {
            tauri::RunEvent::ExitRequested { code, .. } => {
                eprintln!("[boot] ExitRequested code={code:?}（有人请求退出）");
            }
            tauri::RunEvent::Exit => {
                eprintln!("[boot] 事件循环结束 → 进程退出");
                // P3：回收壳自己拉起的内置 DSH；dev 下没有这个 state，静默跳过。
                if let Some(state) = app.try_state::<BackendChild>() {
                    if let Ok(mut guard) = state.0.lock() {
                        if let Some(child) = guard.as_mut() {
                            let _ = child.kill();
                            let _ = child.wait();
                            eprintln!("[boot] 内置 DSH 子进程已回收");
                        }
                        *guard = None;
                    }
                }
            }
            tauri::RunEvent::WindowEvent { label, event, .. } => {
                if matches!(event, tauri::WindowEvent::Destroyed) {
                    eprintln!("[boot] 窗口 {label} Destroyed（被销毁；最后一个窗口销毁会导致事件循环退出）");
                }
            }
            _ => {}
        });
        Ok::<(), tauri::Error>(())
    }));

    match outcome {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            let msg = err.to_string();
            eprintln!("[fatal] Tauri run() 返回错误：{msg}");
            if is_access_denied(&msg) || is_busy_error(&msg) {
                suggest_data_dir_fix(&identifier);
            } else {
                eprintln!("[fatal] 该错误不匹配「数据目录 / WebView2 锁」模式，请把完整文案反馈。");
            }
            std::process::exit(1);
        }
        Err(payload) => {
            let msg = panic_payload_message(payload.as_ref());
            eprintln!("[fatal] Tauri 初始化 panic：{msg}");
            if is_access_denied(&msg) || is_busy_error(&msg) {
                suggest_data_dir_fix(&identifier);
            } else {
                eprintln!("[fatal] 该 panic 不匹配「数据目录 / WebView2 锁」模式，请把上面完整文案 + backtrace 反馈。");
            }
            std::process::exit(1);
        }
    }
}
