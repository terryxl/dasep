//! 主窗口「显示 + 真正前置」。
//!
//! 背景（2026-10-29 真机问题）：窗口以 `visible: false` 建窗、首帧渲染完成后再 `show()`，
//! 好处是没有白闪，但 Windows 有**前台锁定**（Foreground Lock）：非前台进程调用
//! `SetForegroundWindow` 会被**静默忽略**。Tauri 的 `set_focus()` 就是裸的
//! `SetForegroundWindow`，所以：
//!   - 启动后窗口「出来了」却停在别的程序后面（没被激活）；
//!   - 任务栏按钮第一次点击看起来「没反应」（那一下只是把窗口标成激活候选，
//!     真正前置被系统拒了，再点一次才成功）。
//!
//! 这里按 Win32 社区标准三段式强制激活：
//!   1) `ShowWindow(SW_SHOW / SW_RESTORE)` —— 确保可见、非最小化；
//!   2) `SetForegroundWindow` 直接尝试（本进程有前台资格时到这里就成功）；
//!   3) 失败 → `AttachThreadInput` 把本线程**与当前前台线程的输入队列相连**，再前置；
//!   4) 仍失败 → `SetWindowPos(HWND_TOPMOST)` 闪一下（系统对刚置顶的窗口放行前台切换）
//!      再 `HWND_NOTOPMOST` 还原，避免真的常驻置顶。
//!
//! 调用点统一走 `show_and_activate`：前端首帧 show、4s 兜底、托盘单击、单实例唤回。

use tauri::{Runtime, WebviewWindow};

/// 主窗口 label（与 tauri.conf.json / tray.rs 保持一致）。
pub const MAIN_WINDOW: &str = "main";

/// 显示主窗口并**强制**把它带到前台（Windows 绕前台锁定；其他平台退回 set_focus）。
pub fn show_and_activate<R: Runtime>(win: &WebviewWindow<R>) {
    // 顺序有讲究：先 unminimize 再 show —— 否则最小化态 show 出来仍是「任务栏缩略图」。
    let _ = win.unminimize();
    let _ = win.show();

    #[cfg(windows)]
    {
        match win.hwnd() {
            Ok(hwnd) => {
                // tauri 的 HWND 来自 `windows` crate，本 crate 用的是 windows-sys：
                // 两者都是裸句柄，按指针中转一次即可（不引入 windows 依赖）。
                let raw = hwnd.0 as isize as windows_sys::Win32::Foundation::HWND;
                unsafe { force_foreground(raw) };
            }
            Err(e) => {
                // 拿不到句柄时退回 Tauri 自带 focus（可能被前台锁定拒，但总比不试好）。
                eprintln!("[activate] 取主窗口句柄失败，退回 set_focus：{e}");
                let _ = win.set_focus();
            }
        }
    }

    #[cfg(not(windows))]
    {
        let _ = win.set_focus();
    }
}

/// Win32 强制前置（详见模块注释的四步）。
#[cfg(windows)]
unsafe fn force_foreground(hwnd: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::Win32::Foundation::TRUE;
    use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::SetFocus;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId, IsIconic, SetForegroundWindow,
        SetWindowPos, ShowWindow, HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW,
        SW_RESTORE, SW_SHOW,
    };

    if hwnd.is_null() {
        return;
    }
    // 已经是前台 → 什么都不做（避免每次托盘点击都闪一下置顶）。
    if GetForegroundWindow() == hwnd {
        return;
    }
    if IsIconic(hwnd) != 0 {
        ShowWindow(hwnd, SW_RESTORE);
    }
    ShowWindow(hwnd, SW_SHOW);

    // ① 直接尝试
    if SetForegroundWindow(hwnd) != 0 {
        BringWindowToTop(hwnd);
        SetFocus(hwnd);
        return;
    }

    // ② 连接输入队列后前置（前台锁定的标准绕行）
    let fg = GetForegroundWindow();
    let mut fg_pid: u32 = 0;
    let fg_tid = if fg.is_null() {
        0
    } else {
        GetWindowThreadProcessId(fg, &mut fg_pid)
    };
    let self_tid = GetCurrentThreadId();
    let mut attached = false;
    if fg_tid != 0 && fg_tid != self_tid {
        attached = AttachThreadInput(self_tid, fg_tid, TRUE) != 0;
    }
    BringWindowToTop(hwnd);
    SetForegroundWindow(hwnd);
    SetFocus(hwnd);
    if attached {
        AttachThreadInput(self_tid, fg_tid, 0);
    }
    if GetForegroundWindow() == hwnd {
        return;
    }

    // ③ 兜底：置顶闪一下再还原（系统会把「刚置顶」当作合法的前台切换请求）
    SetWindowPos(
        hwnd,
        HWND_TOPMOST,
        0,
        0,
        0,
        0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
    );
    SetForegroundWindow(hwnd);
    SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
}
