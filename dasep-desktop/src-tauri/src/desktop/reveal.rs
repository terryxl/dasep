//! 「在文件管理器中打开/定位路径」的桌面壳命令（前端 `invoke("reveal_path", { path })`）。
//!
//! 为什么必须由桌面壳做前置：Windows 有**前台锁定**（Foreground Lock）—— 由后台进程
//! （如无窗口的 DSH node 宿主）发起的 GUI 子进程不能抢前台，Explorer 窗口只会停在后面 /
//! 闪任务栏。桌面壳自己有前台窗口，因此它调用 `SetForegroundWindow` 才会生效。
//!
//! 语义与 dasep-core 的 `revealPath` 一致：**目录 → 进入该目录**；文件 → 在所在目录中选中。
//! 差别是本命令额外把新开（或复用后标题变更）的 Explorer 窗口提到最前。

use std::path::Path;
use std::process::Command;
use std::time::Duration;

#[cfg(windows)]
use windows_sys::core::BOOL;
#[cfg(windows)]
use windows_sys::Win32::Foundation::{HWND, LPARAM, TRUE};
#[cfg(windows)]
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowTextLengthW, GetWindowTextW, IsWindowVisible, SetForegroundWindow, ShowWindow, SW_RESTORE,
};

/// 前端 `invoke("reveal_path", { path })`。成功返回实际执行的命令行（便于日志定位）。
#[tauri::command]
pub fn reveal_path(path: String) -> Result<String, String> {
    let target = Path::new(&path);
    if !target.exists() {
        return Err(format!("路径不存在：{path}"));
    }

    #[cfg(windows)]
    {
        let is_dir = target.is_dir();
        // 目录 → 直接进入；文件 → 在所在目录中选中（`/select,` 必须与目标同一 argv）。
        // ⚠️ 目标必须是**原生反斜杠**路径：Explorer 把 `/` 当开关前缀，`/select,E:/x/y.txt`
        //    会被读成「对象 = `E:`」→ 用户看到的是打开了 E 盘根目录（与 dasep-core 的坑同源，
        //    前端 `@` 引用写出的就是 `/` 形态路径）。
        let native = path.replace('/', "\\");
        let arg = if is_dir { native } else { format!("/select,{native}") };
        // 2026-11-01 修复「点了没反应」：
        //  之前直接 `Command::new("explorer.exe").arg(...)`——explorer 是单实例、由已有桌面进程
        //  代理开窗，新窗口**不保证抢到前台**（Windows 前台锁定），用户视角就是什么都没发生
        //  （窗口在壳后面，或者只闪一下任务栏）。改成与 dasep-core 同一条实测可用的形态：
        //  `cmd /c start "" explorer.exe <arg>` —— `start` 会强制新窗口到前台。
        //  cmd 通道起不来（极端环境的 PATH 问题）再退回直接 spawn explorer。
        let via_cmd = Command::new("cmd.exe")
            .args(["/c", "start", "", "explorer.exe", arg.as_str()])
            .spawn();
        if via_cmd.is_err() {
            Command::new("explorer.exe")
                .arg(&arg)
                .spawn()
                .map_err(|e| format!("启动资源管理器失败：{e}"))?;
        }

        // 窗口标题判据：目录 = 目录名；文件 = 其所在目录名（Explorer 标题会显示这些）。
        let hint = window_title_hint(target, is_dir);

        // Explorer 是独立进程：窗口出现有小段延迟，且可能复用既有窗口（标题改写）。
        // 冷启动实测要 1~2s，所以最多等 2.4s（20 × 120ms）；找到就提到前台，
        // 找不到也不报错（窗口本身已打开，只是没抢到焦点）。
        for _ in 0..20 {
            std::thread::sleep(Duration::from_millis(120));
            if unsafe { focus_window_by_title(&hint) } {
                break;
            }
        }
        Ok(arg)
    }

    #[cfg(not(windows))]
    {
        let _ = target;
        Err("reveal_path 目前仅支持 Windows".to_string())
    }
}

/// 依据目标算出用来匹配 Explorer 窗口标题的关键词。
#[cfg(windows)]
fn window_title_hint(target: &Path, is_dir: bool) -> String {
    let pick = |p: Option<&Path>| {
        p.and_then(|p| p.file_name())
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default()
    };
    if is_dir {
        pick(Some(target))
    } else {
        pick(target.parent())
    }
}

/// `EnumWindows` 回调的上下文（模块级定义，避免嵌套 fn 引用函数体内类型的可见性问题）。
/// 持 `String` 而非 `&str`：省掉生命周期参数，回调里读写更省心。
#[cfg(windows)]
struct FocusCtx {
    hint: String,
    found: HWND,
}

#[cfg(windows)]
unsafe extern "system" fn focus_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    // SAFETY: lparam 由 `focus_window_by_title` 传入，指向其栈上的 FocusCtx，生命周期覆盖整次枚举。
    let ctx: &mut FocusCtx = &mut *(lparam as *mut FocusCtx);
    if IsWindowVisible(hwnd) == 0 {
        return TRUE;
    }
    let len = GetWindowTextLengthW(hwnd);
    if len <= 0 {
        return TRUE;
    }
    let mut buf = vec![0u16; (len + 1) as usize];
    let n = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
    if n <= 0 {
        return TRUE;
    }
    let title = String::from_utf16_lossy(&buf[..n as usize]);
    // 用 contains 而非 starts_with：Win10 标题 = `目录名`；Win11 常见 `目录名 - 文件资源管理器`，
    // 甚至带 `*` 前缀（有未完成操作时）。只认前缀会把 Win11 的窗口全漏掉 → 永不提前台。
    if !ctx.hint.is_empty() && title.contains(ctx.hint.as_str()) {
        ctx.found = hwnd;
        return 0; // FALSE：停止枚举
    }
    TRUE
}

/// 枚举顶层窗口，把标题以 `hint` 开头的第一个可见窗口恢复并提到前台。找到返回 true。
#[cfg(windows)]
#[allow(unused_unsafe)]
unsafe fn focus_window_by_title(hint: &str) -> bool {
    if hint.is_empty() {
        return false;
    }
    let mut ctx = FocusCtx {
        hint: hint.to_string(),
        found: std::ptr::null_mut(),
    };
    unsafe { EnumWindows(Some(focus_cb), &mut ctx as *mut FocusCtx as LPARAM) };
    if ctx.found.is_null() {
        return false;
    }
    unsafe {
        ShowWindow(ctx.found, SW_RESTORE);
        SetForegroundWindow(ctx.found) != 0
    }
}
