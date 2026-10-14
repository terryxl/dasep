//! 桌面窗口级能力层（与业务无关）。
//!
//! 这里承载「窗口 / 托盘 / 原生菜单」等桌面外壳能力，与前端业务代码完全解耦：
//! 后续如需新增窗口级扩展（例如原生菜单、开机自启、单实例等），在此目录下追加模块并在 `setup` / 各事件回调中挂载即可。

pub mod reveal;
pub mod tray;

use tauri::{Window, WindowEvent};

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