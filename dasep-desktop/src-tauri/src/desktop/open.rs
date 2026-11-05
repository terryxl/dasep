//! 「用系统默认浏览器打开外链」的桌面壳命令（前端 `invoke("open_external", { url })`）。
//!
//! 为什么必须由壳做：Tauri（WebView2）**不处理 `target="_blank"`** —— 新窗口请求默认被拒，
//! 于是 `<a target="_blank">` 在壳里点了毫无反应（同一页面在浏览器里是正常的）。
//! 也不能用 `location.href` 顶替：那会把整个 webview 导航到外站，不可逆。
//!
//! 放行范围：只允许 `http(s)://` 与 `mailto:`，其余一律拒绝 —— 避免把任意字符串
//! 丢给系统协议处理器（这条命令对前端是可调用的，不能变成「打开任意协议」的万能入口）。
//!
//! Windows 走「独立进程 `cmd /C start`」而不是本进程直调 `ShellExecuteW`：
//! 实测（2026-11-05，本机 Firefox 为默认浏览器）在壳的 UI 线程里调 `ShellExecuteW`
//! 会**返回 42（> 32 视为成功）但浏览器根本不打开** —— 用户看到的就是「点了完全没反应、
//! 也没有任何报错」。同一台机器上 `cmd /C start "" "<url>"` 能真正拉起浏览器，
//! 故改为「先 cmd start，再 ShellExecuteW 兜底，最后 rundll32」。

use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// Windows `CREATE_NO_WINDOW`：拉起浏览器时不闪控制台黑框。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 前端 `invoke("open_external", { url })`。
#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    let target = url.trim();
    if target.is_empty() {
        return Err("链接为空".to_string());
    }
    let lower = target.to_ascii_lowercase();
    let allowed = lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:");
    if !allowed {
        return Err(format!("不支持的外部链接：{target}"));
    }

    #[cfg(windows)]
    {
        open_via_cmd_start(target).or_else(|cmd_err| {
            open_with_shell(target).map_err(|shell_err| {
                format!("{cmd_err}；ShellExecute 兜底也失败：{shell_err}")
            })
        }).or_else(|both_err| {
            // 最后一条路：老牌 rundll32（拿不到回执，只能当兜底）
            Command::new("rundll32.exe")
                .arg("url.dll,FileProtocolHandler")
                .arg(target)
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map(|_| ())
                .map_err(|e| format!("{both_err}；rundll32 兜底也失败：{e}"))
        })
    }

    #[cfg(not(windows))]
    {
        let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        Command::new(opener)
            .arg(target)
            .spawn()
            .map_err(|e| format!("打开浏览器失败：{e}"))?;
        Ok(())
    }
}

/// `cmd /C start "" "<url>"`：交给独立进程去做 shell 交接。
///
/// ⚠️ 参数必须**分开交给 `Command::args`**，让 Rust 自己加引号：写成
/// `format!("\"{target}\"")` 再当参数传，会被再套一层引号变成 `\"https://…\"`，
/// cmd 会把 URL 当文件名 → 弹「Windows 找不到文件 'https://…'」。
#[cfg(windows)]
fn open_via_cmd_start(target: &str) -> Result<(), String> {
    if target.contains('"') || target.contains('\r') || target.contains('\n') {
        return Err("链接中包含不安全字符（引号/换行）".to_string());
    }
    Command::new("cmd")
        .args(["/C", "start", "", target])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("cmd start 打开失败：{e}"))
}

/// `ShellExecuteW` 打开 URL；失败时把 Win32 错误码带回去（便于排障）。
#[cfg(windows)]
fn open_with_shell(target: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    fn wide(value: &str) -> Vec<u16> {
        OsStr::new(value).encode_wide().chain(std::iter::once(0)).collect()
    }

    let verb = wide("open");
    let file = wide(target);
    // SAFETY: 三个字符串都是本函数内的 NUL 结尾 UTF-16 缓冲，调用期间一直存活；
    // hwnd / 参数 / 目录传 null 是 ShellExecuteW 的合法用法（无属主窗口、无额外参数）。
    let ret = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    // 约定：返回值 > 32 表示成功；0..=32 是错误码（见 ShellExecute 文档）。
    let code = ret as isize;
    if code > 32 {
        Ok(())
    } else {
        Err(format!("ShellExecute 打开失败（code {code}）"))
    }
}

/// 前端 `invoke("open_path", { path })`：**用系统默认程序打开一个本地文件/目录**。
///
/// 与 `reveal_path` 的分工：reveal = 在资源管理器里**定位**（文件被选中、目录被进入）；
/// 本命令 = 直接双击语义（md → 编辑器、图片 → 看图器）。产物页「打开」按钮用这个。
///
/// 放行范围：只允许**存在的本地路径**，拒绝任何带协议前缀的形态（`http(s)://`、`data:`、
/// 其它 `scheme://`）—— 这条命令对前端可调用，不能变成「任意协议处理」的万能入口。
/// 注意与 `open_external` 的差别：那边是浏览器语义（必须 URL），这边是本地路径语义。
#[tauri::command]
pub fn open_path(path: String) -> Result<(), String> {
    let target = path.trim();
    if target.is_empty() {
        return Err("路径为空".to_string());
    }
    // 协议形态一律拒（URL 解析不必精细：本地路径里出现 `://` 就不是正经路径）。
    let lower = target.to_ascii_lowercase();
    if lower.contains("://") || lower.starts_with("data:") {
        return Err(format!("仅支持本地路径，不接受链接：{target}"));
    }
    let p = std::path::Path::new(target);
    if !p.exists() {
        return Err(format!("路径不存在：{target}"));
    }

    #[cfg(windows)]
    {
        open_with_shell(target)
    }

    #[cfg(not(windows))]
    {
        let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        std::process::Command::new(opener)
            .arg(target)
            .spawn()
            .map_err(|e| format!("打开失败：{e}"))?;
        Ok(())
    }
}
