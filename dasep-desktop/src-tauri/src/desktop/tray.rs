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

/// 加载托盘图标。
///
/// Windows 上优先用「应用内嵌 ICO 资源」（`from_app_icon_resource` 经 `LoadImageW`
/// 直接拿到 HICON），绕开 RGBA→HICON 转换的 alpha 坑；取不到再回退默认窗口图标。
fn load_tray_icon(app: &App) -> Result<tauri::image::Image<'_>, String> {
    if let Ok(icon) = tauri::image::Image::from_app_icon_resource(32) {
        eprintln!("[desktop] 托盘图标：取自应用内嵌 ICO 资源");
        return Ok(icon);
    }
    if let Some(icon) = app.default_window_icon() {
        eprintln!("[desktop] 托盘图标：取自默认窗口图标");
        return Ok(icon.clone());
    }
    Err("无法获取任何托盘图标（ICO 资源与默认窗口图标均为空）".into())
}

/// 建托盘图标与右键菜单。
pub fn init(app: &App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示主界面", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&show, &separator, &quit])?;

    let icon = load_tray_icon(app).map_err(|e| {
        eprintln!("[desktop] 托盘图标加载失败：{e}");
        tauri::Error::AssetNotFound(e)
    })?;

    let tray = TrayIconBuilder::with_id("dasep-main-tray")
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
        .build(app)?;

    // ⚠️ Tauri 2：TrayIcon 句柄被 drop 时会从系统托盘移除该图标（Windows 上表现为
    // 「创建后立即销毁」→ 右下角托盘不显示）。必须把句柄保存在 App state 中保持存活
    // （仅保活，之后不再访问它）。2026-10-16 用户反馈「启动后托盘不显示」的根因。
    app.manage(tray);

    eprintln!("[desktop] 托盘初始化成功");
    Ok(())
}

/// 显示并聚焦主窗口（已在任务栏/隐藏状态时还原）。
fn show_main_window<R: Runtime>(app_handle: &AppHandle<R>) {
    if let Some(window) = app_handle.get_webview_window(MAIN_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}