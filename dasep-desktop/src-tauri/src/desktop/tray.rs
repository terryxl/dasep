//! 系统托盘：应用启动即驻留任务栏右下角。
//!
//! - 左键单击：显示/恢复主窗口
//! - 右键菜单：显示主界面 / 退出
//!   「退出」走 `app.exit(0)`，不经过 CloseRequested，可绕过主窗口的「关闭即隐藏」逻辑。

use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Manager, Runtime,
};

const MAIN_WINDOW: &str = "main";

/// 托盘初始化环境快照（**只加日志，不改任何行为**）。
///
/// 目的：把「普通权限托盘正常 / 提权后托盘消失」这类现象，和真实的完整性级别、
/// 线程、图标来源对齐，不用再靠猜。`setup` 会吞掉初始化失败，所以这里必须把
/// 环境信息和失败原因打到 stderr，否则表现为「进程活着、日志正常、没图标」。
#[cfg(windows)]
fn log_tray_environment() {
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;
    let integrity = crate::desktop::open::current_process_integrity();
    let tid = unsafe { GetCurrentThreadId() };
    eprintln!(
        "[desktop] 托盘环境：完整性={integrity} pid={} 线程={tid}",
        std::process::id()
    );
}

#[cfg(not(windows))]
fn log_tray_environment() {}

/// 加载托盘图标（两级回退 + 尺寸日志）：
///
/// 1. **默认窗口图标**（`default_window_icon`）——与主窗口同源、确定可见：2026-10-16
///    实测 `from_app_icon_resource` 在 dev 构建下返回的 HICON「尺寸 32x32 但内容可能
///    默认/空白」，且 set_icon(NIM_MODIFY) 报「拒绝访问 (os error 5)」——换用与窗口
///    一致的图标源排除这一环。
/// 2. 应用内嵌 ICO 资源（`from_app_icon_resource` 经 `LoadImageW` 直接拿 HICON）。
///
/// ⚠️ 曾尝试第三级 `include_bytes!` PNG 兜底，但 tauri 2.12.1 的 `Image` 只有
/// `new`/`new_owned`/`from_app_icon_resource`/`from_icon_resource`，**没有 `from_bytes`**
/// （编译失败导致 tauri dev 重编译中断、壳闪退）——已撤掉。
fn load_tray_icon(app: &App) -> Result<tauri::image::Image<'_>, String> {
    match app.default_window_icon() {
        Some(icon) => {
            eprintln!(
                "[desktop] 托盘图标：取自默认窗口图标（{}x{}）",
                icon.width(),
                icon.height()
            );
            return Ok(icon.clone());
        }
        None => eprintln!("[desktop] 托盘图标：default_window_icon() 为空 → 回退内嵌 ICO 资源"),
    }
    match tauri::image::Image::from_app_icon_resource(32) {
        Ok(icon) => {
            eprintln!(
                "[desktop] 托盘图标：取自应用内嵌 ICO 资源（{}x{}）",
                icon.width(),
                icon.height()
            );
            Ok(icon)
        }
        Err(err) => {
            eprintln!("[desktop] 托盘图标：内嵌 ICO 资源加载失败：{err}");
            Err(format!("窗口图标为空，且内嵌 ICO 资源加载失败：{err}"))
        }
    }
}

/// 建托盘图标与右键菜单。
pub fn init(app: &App) -> tauri::Result<()> {
    log_tray_environment();

    let show = MenuItem::with_id(app, "show", "显示主界面", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&show, &separator, &quit])?;

    let icon = load_tray_icon(app).map_err(|e| {
        eprintln!("[desktop] 托盘图标加载失败：{e}");
        tauri::Error::AssetNotFound(e)
    })?;

    // ⚠️ 2026-10-16 教训：**不要** `let tray = …build()?` 后 app.manage / set_icon。
    // git 历史证明「以前一直正常」的版本（10-08 48963aa）就是 build 后**直接丢弃句柄**；
    // 10-16 加的 app.manage(tray) 与 set_icon(NIM_MODIFY) 反而导致不显示——日志里
    // set_icon 每次报「拒绝访问 (os error 5)」，Tauri 2 Windows 的 set_icon 实现若内部
    // 先删后加、删除成功后添加被拒 → 已创建的图标被删掉 → 托盘消失。故保持原样：
    // build 即注册（Tauri 内部 registry 持有），句柄 drop 不影响图标，不再画蛇添足。
    let built = TrayIconBuilder::with_id("dasep-main-tray")
        .icon(icon)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| match event.id().as_ref() {
            "show" => show_main_window(app_handle),
            "quit" => app_handle.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app);

    match built {
        Ok(_tray) => {
            // 句柄按既有约定立即释放；这一行是「NIM_ADD 至少没返回错误」的落点。
            eprintln!("[desktop] 托盘注册调用成功（build 返回 Ok）");
        }
        Err(err) => {
            // 关键诊断：以前这个错误被 setup 一行 warn 带过，看不出是图标资源、
            // 菜单创建还是 Windows 侧的 NIM_ADD 被拒。补上 Win32 错误码与完整错误链。
            #[cfg(windows)]
            {
                let code = unsafe { windows_sys::Win32::Foundation::GetLastError() };
                eprintln!("[desktop] ⚠️ 托盘注册失败：Win32 错误码={code} 错误链={err:#}");
            }
            #[cfg(not(windows))]
            eprintln!("[desktop] ⚠️ 托盘注册失败：{err:#}");
            return Err(err);
        }
    }

    // 自检（仅诊断，不改行为）：build 后图标应已注册到 App manager。
    // 注意：`tray_by_id` 命中只说明 Tauri registry 里有，**不等于** Windows 通知区域
    // 真的画出来了；若日志全绿但右下角仍无图标，再查溢出区 / 图标缓存 / IL 回调。
    match app.tray_by_id("dasep-main-tray") {
        Some(_) => eprintln!("[desktop] 托盘句柄已注册（tray_by_id 命中）"),
        None => eprintln!("[desktop] ⚠️ 托盘句柄未注册（tray_by_id 未命中）"),
    }

    eprintln!("[desktop] 托盘初始化成功");
    Ok(())
}

/// 显示并聚焦主窗口（已在任务栏/隐藏状态时还原）。
///
/// ⚠️ 不能只调 `show() + set_focus()`：Windows 前台锁定会让 `set_focus` 静默失败，
/// 表现为「点了没反应，要点第二次」。统一走 `activate::show_and_activate` 强制前置。
fn show_main_window<R: Runtime>(app_handle: &AppHandle<R>) {
    if let Some(window) = app_handle.get_webview_window(MAIN_WINDOW) {
        crate::desktop::activate::show_and_activate(&window);
    }
}
