//! 桌面窗口级能力层（与业务无关）。
//!
//! 这里承载「窗口 / 托盘 / 原生菜单」等桌面外壳能力，与前端业务代码完全解耦：
//! 后续如需新增窗口级扩展（例如原生菜单、开机自启、单实例等），在此目录下追加模块并在 `setup` / 各事件回调中挂载即可。

pub mod reveal;
pub mod tray;

use tauri::{Window, WindowEvent};

/// 应用启动时挂载窗口级能力。
pub fn setup(app: &tauri::App) -> tauri::Result<()> {
    tray::init(app)?;
    Ok(())
}

/// 窗口事件统一入口：右上角关闭 → 仅隐藏到托盘，不退出进程。
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = event {
        // 只拦截主窗口：防止关闭，改为隐藏（进程常驻托盘，托盘「退出」才真正退出）
        if window.label() == "main" {
            api.prevent_close();
            let _ = window.hide();
        }
    }
}