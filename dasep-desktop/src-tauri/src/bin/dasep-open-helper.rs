//! `dasep-open-helper.exe` —— 只做一件事：**用默认浏览器打开一条 http(s) 链接**。
//!
//! 为什么要单独一个 exe：
//! 客户端（Tauri 壳）在部分环境下会被启动成 **Low 完整性**进程。低完整性进程
//! 既不能把消息发给 Medium 的桌面 Shell（`explorer.exe <url>` 的转发会被 UIPI 静默丢弃），
//! 由它 CreateProcess 出来的 firefox 也是 Low，读不到自己的 profile，起来就退。
//!
//! 所以壳把 URL 写进临时文件，再用 `explorer.exe <本程序>` 让 **Medium 的桌面 Shell**
//! 来拉起本程序，本程序在 Medium 下做 `ShellExecuteW`，浏览器就是正常权限。
//! 本程序不含任何令牌操作：不 OpenProcess、不 OpenProcessToken、不 CreateProcessWithToken。
//!
//! 约定（与 `src/desktop/open.rs` 一一对应）：
//! - 入参：无。URL 从 `%TEMP%\dasep-open-url.txt` 读取；
//! - 出参：结果写 `%TEMP%\dasep-open-result.txt`，内容为 `ShellExecuteW` 的返回值
//!   （大于 32 表示成功），便于壳判定真实结果而不是"调用了就算成功"。

// ⚠️ 必须是 GUI 子系统：否则每次被拉起都会先闪一个黑色 cmd 窗口再消失
// （2026-11-10 用户实测反馈「先开了一个 cmd 窗口，然后又消失了，才打开浏览器」）。
#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
fn main() {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    fn wide(value: &str) -> Vec<u16> {
        OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let temp = std::env::temp_dir();
    let url_file = temp.join("dasep-open-url.txt");
    let result_file = temp.join("dasep-open-result.txt");

    let raw = std::fs::read_to_string(&url_file).unwrap_or_default();
    // 读走即删：避免下一次调用误用旧链接。
    let _ = std::fs::remove_file(&url_file);
    let target = raw.lines().next().unwrap_or("").trim().to_string();

    let lower = target.to_ascii_lowercase();
    let allowed = lower.starts_with("http://") || lower.starts_with("https://");
    if target.is_empty() || !allowed {
        let _ = std::fs::write(&result_file, "invalid");
        return;
    }

    let verb = wide("open");
    let file = wide(&target);
    // SAFETY: 两个字符串都是本函数内的 NUL 结尾 UTF-16 缓冲，调用期间一直存活；
    // hwnd / 参数 / 目录传 null 是 ShellExecuteW 的合法用法。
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
    let _ = std::fs::write(&result_file, format!("{}", ret as isize));
}

#[cfg(not(windows))]
fn main() {
    // 非 Windows 平台不使用本程序（壳走 open / xdg-open）。
}
