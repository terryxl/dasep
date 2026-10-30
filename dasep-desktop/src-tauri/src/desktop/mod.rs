//! 桌面窗口级能力层（与业务无关）。
//!
//! 这里承载「窗口 / 托盘 / 原生菜单」等桌面外壳能力，与前端业务代码完全解耦：
//! 后续如需新增窗口级扩展（例如原生菜单、开机自启、单实例等），在此目录下追加模块并在 `setup` / 各事件回调中挂载即可。

pub mod activate;
pub mod open;
pub mod reveal;
pub mod tray;

use tauri::{Manager, Window, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

/// 应用启动时挂载窗口级能力。
///
/// ⚠️ 托盘是**可选**能力：初始化失败（如 `os error 5` / 图标资源被拒）时只告警、
/// **不向 setup 上抛**——否则一个托盘问题会让整个窗口起不来（Tauri 会把这里的 `?`
/// 包装成 `Failed to setup app: {e}` 直接 panic）。
pub fn setup(app: &tauri::App) -> tauri::Result<()> {
    match tray::init(app) {
        Ok(()) => {
            eprintln!(
                "[desktop] 托盘初始化成功（若任务栏看不到，请点开任务栏右侧 '^' 溢出区确认）"
            );
        }
        Err(e) => {
            // 不再静默吞掉：把完整错误链打印出来，便于定位（托盘失败不影响主窗口启动）。
            eprintln!("[desktop] 托盘初始化失败（已忽略，不影响主窗口）：\n  {e:#}");
        }
    }
    Ok(())
}

/// 窗口事件统一入口：右上角关闭 → 弹「确认退出」，确认才真正退出进程。
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = event {
        if window.label() == "main" {
            let app = window.app_handle().clone();
            let confirmed = app
                .dialog()
                .message("关闭窗口将退出 DASEP 程序，确定退出吗？")
                .title("确认退出")
                .buttons(MessageDialogButtons::OkCancelCustom("退出".to_string(), "取消".to_string()))
                .blocking_show();
            if !confirmed {
                api.prevent_close();
            }
            // confirmed == true：允许关闭 → 真正退出进程
        }
    }
}