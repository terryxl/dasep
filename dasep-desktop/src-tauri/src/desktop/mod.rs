//! 桌面窗口级能力层（与业务无关）。
//!
//! 这里承载「窗口 / 托盘 / 原生菜单」等桌面外壳能力，与前端业务代码完全解耦：
//! 后续如需新增窗口级扩展（例如原生菜单、开机自启、单实例等），在此目录下追加模块并在 `setup` / 各事件回调中挂载即可。

pub mod activate;
pub mod open;
pub mod reveal;
pub mod runtime;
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

/// 窗口事件统一入口：右上角关闭 = **只隐藏窗口，不退出程序**。
///
/// 2026-11-10 用户明确要求：关掉右上角的 ✕ 就是关窗口，程序继续驻留托盘；
/// 真正的退出只走托盘右键菜单里的「退出」（`app.exit(0)`）。
///
/// 因此这里**不再弹任何确认对话框**（旧的「关闭窗口将退出 DASEP 程序…」是由
/// `tauri_plugin_dialog` 的阻塞式消息框弹的），改为 `hide()` + `prevent_close()`。
/// 隐藏而非销毁窗口：WebView2 里的会话、播放中的状态都保持，托盘左键 / 菜单
/// 「显示主界面」再 `show()` 回来即可，不必重新加载页面。
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = event {
        if window.label() == "main" {
            // 先拦住销毁流程，再隐藏：顺序反了会导致窗口已被拆掉、hide 无效。
            api.prevent_close();
            if let Err(error) = window.hide() {
                eprintln!("[desktop] 关闭窗口时隐藏失败（窗口可能仍可见）：{error}");
            } else {
                eprintln!("[desktop] 右上角关闭 → 仅隐藏窗口（程序继续驻留托盘）");
            }
        }
    }
}