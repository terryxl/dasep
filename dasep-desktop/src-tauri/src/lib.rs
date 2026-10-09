//! DASEP Desktop 后端入口（Tauri v2 空壳）。
//! 业务逻辑保持在前端 / 宿主进程中，Rust 侧仅承担窗口与系统能力。

mod desktop;

/// 示例命令：前端 `invoke("greet", { name })` 调用后返回问候语。
#[tauri::command]
fn greet(name: &str) -> String {
    format!("你好，{}！消息来自 Rust 后端（Tauri 已联通）。", name)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 原生目录选择对话框：前端 `open({ directory: true })` 走它。
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![greet, desktop::reveal::reveal_path])
        .setup(|app| {
            desktop::setup(app)?;
            Ok(())
        })
        .on_window_event(desktop::on_window_event)
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}