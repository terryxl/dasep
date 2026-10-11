//! DASEP Desktop 后端入口（Tauri v2 空壳）。
//! 业务逻辑保持在前端 / 宿主进程中，Rust 侧仅承担窗口与系统能力。

mod desktop;

use std::fs;
use std::path::Path;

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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 原生目录选择对话框：前端 `open({ directory: true })` 走它。
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![greet, write_text_file, desktop::reveal::reveal_path])
        .setup(|app| {
            desktop::setup(app)?;
            Ok(())
        })
        .on_window_event(desktop::on_window_event)
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}