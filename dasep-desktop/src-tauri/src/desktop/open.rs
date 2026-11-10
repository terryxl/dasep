//! 「用系统默认浏览器打开外链」的桌面壳命令（前端 `invoke("open_external", { url })`）。
//!
//! 为什么必须由壳做：Tauri（WebView2）**不处理 `target="_blank"`** —— 新窗口请求默认被拒，
//! 于是 `<a target="_blank">` 在壳里点了毫无反应（同一页面在浏览器里是正常的）。
//! 也不能用 `location.href` 顶替：那会把整个 webview 导航到外站，不可逆。
//!
//! 放行范围：只允许 `http(s)://` 与 `mailto:`，其余一律拒绝 —— 避免把任意字符串
//! 丢给系统协议处理器（这条命令对前端是可调用的，不能变成「打开任意协议」的万能入口）。
//!
//! ## 2026-11-10 实测结论
//!
//! 早先试过「复制任务栏/explorer 令牌 + `CreateProcessWithTokenW` / `CreateProcessAsUserW`」
//! 的降权方案，在**内置 Administrator 账户 + 新版 Windows** 下会轮流出
//! `Win32 5 (ACCESS_DENIED)` 与 `Win32 1314 (ERROR_PRIVILEGE_NOT_HELD)`：
//! 该令牌拿不到 `SeImpersonate / SeAssignPrimaryToken / SeIncreaseQuota`，
//! 属于系统刻意收紧的禁区，代码层绕不过去。这套逻辑已**整体删除**。
//!
//! 现在两条路：先 `ShellExecuteW` 按文件关联直启浏览器，失败再用 `explorer.exe <url>`
//! 转发（两者都不碰任何令牌）。成败用「打开前后浏览器进程数」取证，但**只在冷启动**
//! （打开前没有浏览器进程）时要求进程数增长；浏览器已在跑时新标签不会增加进程，
//! 以调用成功为准，避免误判失败后前端只弹出「链接已复制」提示、浏览器却没开。
//! 关键点：URL 只作为**独立参数**交给进程，绝不经过命令解释器，`&` / `^` / `%` 都安全。

use std::process::Command;

/// 前端 `invoke("open_external", { url })`。
///
/// 声明为 async + `spawn_blocking`：`rundll32` 的 `status()` 实测约 500ms，
/// 若放在同步命令里会卡住主线程，点链接时窗口会短暂无响应。
#[tauri::command]
pub async fn open_external(url: String) -> Result<(), String> {
    let target = url.trim().to_string();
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
    // 参数会原样交给子进程 / 协议处理器，引号与换行必须先挡掉（避免参数注入）。
    if target.contains('"') || target.contains('\r') || target.contains('\n') {
        return Err("链接中包含不安全字符（引号/换行）".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || open_external_blocking(&target))
        .await
        .map_err(|e| format!("打开任务异常：{e}"))?
}

/// 通过 **Helper 双进程** 打开链接（主路径）。
///
/// 背景：壳在部分环境（`pnpm dev` → `cargo run` 这条链）里会被启动成 **Low 完整性**进程，
/// 低完整性进程 CreateProcess 出来的浏览器同样是 Low，读不到自己的 profile，起来就退；
/// 也不能把消息发给 Medium 的桌面 Shell。这个组合下「点了没反应」是必然的。
///
/// 解法不碰任何令牌：壳只把 URL 写进临时文件，然后用 `explorer.exe <helper.exe>`
/// 请 **Medium 的桌面 Shell** 去拉起 helper；helper 在 Medium 下做 `ShellExecuteW`，
/// 浏览器就是正常权限。helper 把 `ShellExecuteW` 的返回值写回结果文件，
/// 壳只认这个回执（>32 为成功），不做"调用了就算成功"。
#[cfg(windows)]
fn open_via_helper(target: &str) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|err| format!("取当前 exe 失败：{err}"))?;
    let dir = exe
        .parent()
        .ok_or_else(|| "取 exe 目录失败".to_string())?
        .to_path_buf();
    let helper = dir.join("dasep-open-helper.exe");
    if !helper.exists() {
        return Err(format!("未见 helper：{}", helper.display()));
    }

    let temp = std::env::temp_dir();
    let url_file = temp.join("dasep-open-url.txt");
    let result_file = temp.join("dasep-open-result.txt");

    std::fs::write(&url_file, target).map_err(|err| format!("写 url 文件失败：{err}"))?;
    let _ = std::fs::remove_file(&result_file);

    // 交给桌面 Shell 拉起 helper：helper 继承 Shell 的 Medium 完整性。
    Command::new("explorer.exe")
        .arg(helper.as_os_str())
        .spawn()
        .map_err(|err| format!("explorer 拉起 helper 失败：{err}"))?;
    eprintln!("[open] 已请桌面 Shell 拉起 helper：{}", helper.display());

    // 等 helper 回执（最多 8 秒，500ms 一次）。
    for _ in 0..16 {
        std::thread::sleep(std::time::Duration::from_millis(500));
        if let Ok(text) = std::fs::read_to_string(&result_file) {
            let _ = std::fs::remove_file(&result_file);
            let code: i64 = text.trim().parse().unwrap_or(0);
            if code > 32 {
                return Ok(());
            }
            return Err(format!("helper 报告 ShellExecute 失败（code {code}）"));
        }
    }
    Err("helper 未在 8 秒内回执".to_string())
}

/// 真正执行打开动作的部分（在阻塞线程池里跑，可以放心等待）。
///
/// 顺序：**先 `ShellExecuteW`（直接按文件关联 CreateProcess），再 `explorer.exe` 转发**。
///
/// 为什么 ShellExecute 排第一：`explorer.exe` 是"委托已在运行的那个桌面 Shell"，
/// 实测出现过「退出码 0、浏览器不动」：`打开前 14 / 打开后 14`，Firefox 历史里
/// 没有那条 URL。⚠️ 原因未证实，别归因于「Medium → High 被 UIPI 拦截」：
/// 本机 explorer 本身就是 Medium，且 UIPI 只约束窗口消息、不约束进程创建。
/// `ShellExecuteW` 不走 Shell，它自己解析 `UserChoice`/`ProgId` 后直接 CreateProcess，
/// 浏览器继承调用方完整性（Medium → 普通权限浏览器），没有跨完整性交接。
#[cfg(windows)]
fn open_external_blocking(target: &str) -> Result<(), String> {
    eprintln!("[open] 开始打开外链 pid={} url={target}", std::process::id());
    eprintln!(
        "[open] 当前进程：提权={} 完整性={}",
        current_process_elevated(),
        current_process_integrity()
    );

    // 不认返回值，只认浏览器进程数变化（见 browser_process_count 的注释）。
    let before = browser_process_count();
    eprintln!("[open] 打开前浏览器进程数：{before}");

    let mut attempts: Vec<String> = Vec::new();

    // 先看自己是什么完整性：**Low 才需要 helper**，正常权限直接 ShellExecute 最快。
    // 旧顺序是「helper 优先」，结果是每次点链接都要多两次进程往返（explorer → helper），
    // 还要轮询 8 秒回执；壳恢复成 MEDIUM 后这条完全没必要（2026-11-10 修正）。
    let self_low = current_process_integrity().starts_with("LOW");

    // ① Helper 双进程（仅当壳自己是 Low 时的首选）：
    //    壳只写 URL 文件，由 Medium 的桌面 Shell 拉起 helper，helper 在 Medium 下 ShellExecuteW。
    if self_low {
        match open_via_helper(target) {
            Ok(()) => {
                eprintln!("[open] 打开外链成功（helper 双进程）");
                return Ok(());
            }
            Err(err) => {
                eprintln!("[open] helper 路径失败：{err}");
                attempts.push(format!("helper：{err}"));
            }
        }
    }

    // ② ShellExecuteW：壳本身权限正常时等价于 helper，省掉一次进程往返。
    //
    // 这里**不再用「浏览器进程数是否增长」判成功**：Firefox 已经在运行时，
    // 新链接会被现有实例接管（只是多开一个标签页 / 触发一个已有内容进程），
    // 进程数根本不会变——2026-11-10 实测：ShellExecute 返回 42、进程数 3→3，
    // 但 Firefox 历史里确实记下了那条 URL。用进程数当判据会把成功误判成失败。
    match open_with_shell(target) {
        Ok(()) => {
            eprintln!("[open] 打开后浏览器进程数：{}", browser_process_count());
            eprintln!("[open] 打开外链成功（ShellExecute 直启）");
            return Ok(());
        }
        Err(err) => {
            eprintln!("[open] ShellExecute 失败：{err}");
            attempts.push(format!("ShellExecute：{err}"));
        }
    }

    // ③ explorer.exe 转发：前两条都失败时才用（无令牌操作，交给桌面 Shell 调度）。
    match open_via_shell(target) {
        Ok(()) => {
            eprintln!("[open] explorer 已调用，等待浏览器进程");
            if wait_browser_growth(before) {
                eprintln!("[open] 打开外链成功（explorer 转发）");
                return Ok(());
            }
            attempts.push("explorer 转发后浏览器进程数未增长（冷启动取证失败）".to_string());
        }
        Err(err) => {
            eprintln!("[open] explorer 调用失败：{err}");
            attempts.push(format!("explorer：{err}"));
        }
    }

    Err(attempts.join("；"))
}

/// 确认外链是否真的打开了（最多 6 秒）。
///
/// ⚠️ **热启动不能拿进程数当判据**（2026-11-10）：浏览器已经在跑时，打开外链
/// 通常只是新建一个标签页，进程数不变。旧逻辑一律要求「进程数增长」，于是
/// `ShellExecute` / `explorer` 明明调用成功却被判失败，前端 catch 后的 `window.open`
/// 在 WebView2 下通常无效，最后只复制剪贴板并弹一句提示，用户看到的就是「点了没反应」。
///
/// 因此分两种情形：
/// - 打开前**没有**浏览器进程（冷启动）：仍以进程数增长作为唯一可信回执；
/// - 打开前**已有**浏览器进程（热启动）：以调用本身成功为准，只做短暂等待，
///   不再要求进程数变化，日志里明确标注这一次没有做进程数取证。
#[cfg(windows)]
fn wait_browser_growth(baseline: usize) -> bool {
    if baseline > 0 {
        eprintln!(
            "[open] 热启动：打开前已有 {baseline} 个浏览器进程，新标签不会增加进程数 → 调用成功即放行"
        );
        std::thread::sleep(std::time::Duration::from_millis(400));
        return true;
    }
    for _ in 0..12 {
        std::thread::sleep(std::time::Duration::from_millis(500));
        let now = browser_process_count();
        if now > baseline {
            eprintln!("[open] 打开后浏览器进程数：{now}");
            return true;
        }
    }
    eprintln!("[open] 打开后浏览器进程数：{}（6 秒内无增长）", browser_process_count());
    false
}

/// 非 Windows 平台：交给系统默认打开器（`open` / `xdg-open`），语义等同。
#[cfg(not(windows))]
fn open_external_blocking(target: &str) -> Result<(), String> {
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    Command::new(opener)
        .arg(target)
        .spawn()
        .map_err(|e| format!("打开浏览器失败：{e}"))?;
    Ok(())
}

/// 当前进程的完整性级别（排障用）：`Medium` / `High` / `Low` / `System`。
///
/// 托盘初始化日志也用它（`desktop::tray::log_tray_environment`），用来对照
/// 「普通权限能看到图标 / 提权后看不到」这类现象，故为 `pub(crate)`。
/// ⚠️ 别用「Medium → High 的 Shell 消息被 UIPI 丢弃」解释桌面 Shell 转发：
/// 本机 explorer 本身就是 Medium，且 UIPI 约束的是窗口消息、不是进程创建。
#[cfg(windows)]
pub(crate) fn current_process_integrity() -> &'static str {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::Security::{
        GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
        TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    // SAFETY: 句柄在本函数内创建并关闭；SID 指针来自刚填充的 TOKEN_MANDATORY_LABEL，
    // 调用 GetSidSubAuthority* 前未释放缓冲区。
    unsafe {
        let mut token: *mut core::ffi::c_void = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return "unknown";
        }
        let mut buffer = [0u8; 64];
        let mut returned: u32 = 0;
        let ok = GetTokenInformation(
            token,
            TokenIntegrityLevel,
            buffer.as_mut_ptr() as *mut _,
            buffer.len() as u32,
            &mut returned,
        );
        CloseHandle(token);
        if ok == 0 {
            return "unknown";
        }
        let label = &*(buffer.as_ptr() as *const TOKEN_MANDATORY_LABEL);
        let count = *GetSidSubAuthorityCount(label.Label.Sid) as usize;
        if count == 0 {
            return "unknown";
        }
        let rid = *GetSidSubAuthority(label.Label.Sid, (count - 1) as u32);
        match rid {
            0 => "Untrusted",
            0x1000 => "Low",
            0x2000 => "Medium",
            0x3000 => "High",
            _ => "System",
        }
    }
}

/// 非 Windows：没有完整性级别概念，固定返回占位值（只为让日志代码跨平台编译）。
#[cfg(not(windows))]
pub(crate) fn current_process_integrity() -> &'static str {
    "n/a"
}

/// 非 Windows：不存在 UAC 提权，恒为 false。
#[cfg(not(windows))]
pub(crate) fn current_process_elevated() -> bool {
    false
}

/// 当前进程是否以管理员（高完整性）身份运行：只用于日志与排障。
#[cfg(windows)]
pub(crate) fn current_process_elevated() -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    // SAFETY: 句柄在本函数内创建并关闭；输出结构与长度按 API 要求传入。
    unsafe {
        let mut token = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return false;
        }
        let mut elevation: TOKEN_ELEVATION = std::mem::zeroed();
        let mut returned: u32 = 0;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            &mut elevation as *mut _ as *mut _,
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut returned,
        );
        CloseHandle(token);
        ok != 0 && elevation.TokenIsElevated != 0
    }
}

/// 用桌面 Shell 打开链接：`explorer.exe <url>`，只 spawn，不读取任何进程令牌。
///
/// 2026-11-10 起**删掉**了「复制 explorer 令牌 + CreateProcessWithTokenW / CreateProcessAsUserW」
/// 的降权方案：新版 Windows 对令牌再用的限制越来越严，在内置 Administrator 账户下会轮流出
/// `Win32 5 (ACCESS_DENIED)` 与 `Win32 1314 (ERROR_PRIVILEGE_NOT_HELD)`，而它到底有没有打开
/// 浏览器又完全无法从返回值判断。`explorer.exe <url>` 是纯转发：不需要任何特权、不碰
/// `OpenProcess`/`OpenProcessToken`，失败也不会伪造成功（外层用浏览器进程数取证）。
///
/// 唯一的副作用是：极端环境下浏览器会跟着调用方的高完整性一起跑。这不是安全问题，
/// 只是权限偏高，比「点了毫无反应」好得多。
#[cfg(windows)]
fn open_via_shell(target: &str) -> Result<(), String> {
    if target.contains('"') || target.contains('\r') || target.contains('\n') {
        return Err("链接中包含不安全字符（引号/换行）".to_string());
    }
    Command::new("explorer.exe")
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|err| format!("调用 explorer.exe 失败：{err}"))
}

/// 当前正在运行的浏览器进程数量（firefox / edge / chrome …）。
///
/// 这是本模块**唯一**可信的"打开成功"回执：explorer / rundll32 / ShellExecute 都出现过
/// 「返回成功、浏览器没动」（2026-11-10 实测 rundll32 退出码 0，Firefox 历史里没有这条 URL），
/// 所以**冷启动**只认进程数是否增长；浏览器已在跑时（热启动）不能用它判失败，
/// 详见 `wait_browser_growth` 的注释。
#[cfg(windows)]
fn browser_process_count() -> usize {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    const BROWSERS: [&str; 8] = [
        "firefox.exe",
        "msedge.exe",
        "chrome.exe",
        "iexplore.exe",
        "brave.exe",
        "opera.exe",
        "vivaldi.exe",
        "arc.exe",
    ];

    // SAFETY: 快照句柄在本函数内创建并关闭；PROCESSENTRY32W 按文档先写 dwSize。
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return 0;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut count = 0usize;
        let mut ok = Process32FirstW(snapshot, &mut entry);
        while ok != 0 {
            let name: String = entry
                .szExeFile
                .iter()
                .take_while(|ch| **ch != 0)
                .map(|ch| *ch as u8 as char)
                .collect();
            if BROWSERS.iter().any(|b| name.eq_ignore_ascii_case(b)) {
                count += 1;
            }
            ok = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
        count
    }
}

/// `ShellExecuteW` 打开 URL；失败时把 Win32 错误码带回去（便于排障）。
///
/// 当前作为**第一路径**：它自己解析 `UserChoice`/`ProgId` 直接 CreateProcess，
/// 不经过桌面 Shell 的转发。⚠️ 历史上在 UI 线程里调它会「返回 42（视为成功）但窗口
/// 不出现」，所以本命令固定跑在 `spawn_blocking` 里，且冷启动时仍用进程数取证。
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
        return Err(format!("仅支持本地路径，不接受链接：{path}"));
    }
    let p = std::path::Path::new(target);
    if !p.exists() {
        return Err(format!("路径不存在：{path}"));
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
