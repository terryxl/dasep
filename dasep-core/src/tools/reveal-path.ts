/**
 * revealPath —— 在**宿主机的文件管理器**里打开/定位一个路径（侧栏「打开所在文件夹」的能力实现）。
 *
 * 语义（按目标类型分流）：
 *   - **目录** → 直接**打开该目录**（进入它的内容，窗口标题 = 该目录名）；
 *   - **文件** → 打开其**所在目录并选中**该文件。
 *
 * 为什么自己实现而不复用 DSH 的 `session/openWorkspacePath`（vendor `revealNativePath`）：
 * vendor 的所有原生打开都经 `runNativeCommand`（native-command/src/runner.ts），那里写死
 * `windowsHide: true`。Windows 上这个选项等价于 `STARTF_USESHOWWINDOW + SW_HIDE`，
 * **GUI 子进程的首个窗口会被隐藏创建**：Explorer 进程起来了、退出码 1（delegated）、
 * 接口还回 `{opened:true}`，但屏幕上什么都没有 —— 用户视角就是「点了没反应」。真机对照实验：
 *
 *   explorer.exe <目录>  windowsHide:false → 新窗口标题 = 目录名（真窗口）      ✅
 *   explorer.exe <目录>  windowsHide:true  → 只有 OleMainThreadWndName/文件资源管理器  ❌
 *
 * 命令形式（真机踩坑记录）：
 *   - win32 目录：`explorer.exe <路径>`（**单 argv**，进入该目录）。
 *     曾经用过 `explorer.exe /select,<路径>`，但 `/select` 的语义是「打开**父目录**并在其中
 *     选中该项」—— 用户看到的是「停在上一层、文件夹被选中」，而不是「进入该目录」。已改。
 *   - win32 文件：`explorer.exe /select,<文件>` —— **单个 argv**，`/select,` 与目标之间
 *     不能有空格。分成两个 argv 时 libuv 只在参数含空格时加引号，命令行里逗号后会多一个
 *     空格（`explorer.exe /select, E:\x`），Explorer 解析不到目标 → 什么都不开。
 *   - darwin：目录 `open <路径>`；文件 `open -R <文件>`。
 *   - linux ：`xdg-open <目录>`（无选中语义；文件则开其父目录）。
 *
 * ⚠️ 目标路径必须先转成原生分隔符（`toWindowsPath`）：前端给过来的路径可能是 `E:/x/y.txt`
 * 这种 `/` 形态，而 Explorer 把 `/` 当开关前缀 —— 直接拼会退化成「打开 E 盘根目录」。
 *
 * 前置（窗口到最前）：由桌面壳的 Tauri 命令 `reveal_path` 负责（见 dasep-desktop/src-tauri）。
 * 本方法只保证「开出来」，不保证抢到前台 —— 后台进程发起的 GUI 子进程受 Windows
 * 前台锁定（Foreground Lock）限制，只能闪任务栏。
 */
import { execFile } from 'node:child_process'
import { dirname } from 'node:path'
import { existsSync, statSync } from 'node:fs'
import type { RevealPathResult } from '@dasep-ai/common'

/** Explorer 起窗后把请求交给已在运行的桌面进程会返回 1 —— 这是成功，不是失败。 */
const EXPLORER_DELEGATE_EXIT = 1

/** 单次原生调用的兜底超时（毫秒）：Explorer 秒回，挂住不能拖住 RPC。 */
const REVEAL_TIMEOUT_MS = 15000

/**
 * 起一个原生命令（无 shell）并收集结果。
 *
 * `windowsHide` 必须显式给 false：省略等于 false，但这里写出来是为了把「不能用 true」
 * 这个结论固定在代码里（默认值被 vendor 改过的实现害过一次）。
 */
function runNative(
    command: string,
    args: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
    return new Promise((resolve) => {
        execFile(
            command,
            [...args],
            { encoding: 'utf8', windowsHide: false, timeout: REVEAL_TIMEOUT_MS },
            (error, stdout, stderr) => {
                const code = typeof error?.code === 'number' ? error.code : error === null ? 0 : -1
                const timedOut = (error as { killed?: boolean } | null)?.killed === true
                resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '', timedOut })
            },
        )
    })
}

/**
 * 送进 Explorer 命令行前把路径统一成 **Windows 原生分隔符**（`/` → `\`）。
 *
 * 踩坑记录：Explorer 的 argv 解析器把 `/` 当**开关前缀**。前端 `@` 引用写出的路径是
 * `E:/dasepWorkSpace/111.txt`（见 at-menu.model 的 `absolutePath`），拼出
 * `/select,E:/dasepWorkSpace/111.txt` 后 Explorer 读到的是「对象 = `E:`」+ 一枚它不认识的
 * `/dasepWorkSpace/111.txt` 开关 —— 表现就是**打开 E 盘根目录**（用户口径「打开的是 E 盘」）。
 * 目录形态同样受影响（`explorer.exe E:/x` 会退回打开 E 盘）。
 *
 * Windows 路径里 `/` 永远只是分隔符（文件名不允许含 `/`），所以整串替换是安全的。
 */
function toWindowsPath(path: string): string {
    return path.replace(/\//gu, '\\')
}

/** 组装「打开/定位」的目标命令（按平台 + 目标类型分流；其它平台返回 null）。 */
function revealCommand(
    path: string,
    isDirectory: boolean,
    platform: NodeJS.Platform,
): { command: string; args: string[] } | null {
    if (platform === 'win32') {
        // 目录 → 进入该目录；文件 → 在所在目录中选中（单 argv，逗号后紧跟目标）。
        // 走 `cmd /c start "" explorer.exe ...`：start 会强制新窗口抢到前台，
        // 直接调 explorer.exe 后台进程起的窗口会被 Windows 前台锁定挡在后面（只闪任务栏）。
        // ⚠️ 目标必须是**原生反斜杠**路径（见 toWindowsPath），否则 `/` 会被当成开关。
        const native = toWindowsPath(path)
        const target = isDirectory ? native : `/select,${native}`
        return { command: 'cmd.exe', args: ['/c', 'start', '', 'explorer.exe', target] }
    }
    if (platform === 'darwin') return { command: 'open', args: isDirectory ? [path] : ['-R', path] }
    if (platform === 'linux') return { command: 'xdg-open', args: [isDirectory ? path : dirname(path)] }
    return null
}

/**
 * 在文件管理器里打开（目录）或定位（文件）一个宿主路径。
 *
 * @param path - 宿主文件系统绝对路径（目录或文件）。
 * @returns 结果结构（**不抛**）：`ok` 为假时 `error` 带原因，便于前端提示。
 */
export async function revealPath(path: string): Promise<RevealPathResult> {
    const trimmed = typeof path === 'string' ? path.trim() : ''
    if (trimmed === '') {
        return { ok: false, opened: false, path: trimmed, error: '路径为空' }
    }
    // 先校验存在性：路径没了的话 Explorer 会退化成开「此电脑」，看起来又像「没反应」。
    if (!existsSync(trimmed)) {
        return { ok: false, opened: false, path: trimmed, error: `路径不存在：${trimmed}` }
    }
    let isDirectory = false
    try {
        isDirectory = statSync(trimmed).isDirectory()
    } catch {
        isDirectory = false
    }
    const plan = revealCommand(trimmed, isDirectory, process.platform)
    if (plan === null) {
        return { ok: false, opened: false, path: trimmed, error: `不支持的平台：${process.platform}` }
    }
    // 记**整条**命令行（含目标）：出问题时日志里能一眼看到送进 Explorer 的到底是什么。
    const shown = `${plan.command} ${plan.args.join(' ')}`.trim()
    try {
        const { code, stderr, timedOut } = await runNative(plan.command, plan.args)
        if (timedOut) {
            return { ok: false, opened: false, path: trimmed, command: shown, error: '命令超时未返回' }
        }
        // Explorer 委派给桌面进程时固定退出 1；其它非 0 才算失败。
        const delegated = process.platform === 'win32' && code === EXPLORER_DELEGATE_EXIT
        if (code !== 0 && !delegated) {
            return { ok: false, opened: false, path: trimmed, command: shown, error: `命令退出码 ${String(code)}：${stderr.trim()}` }
        }
        return { ok: true, opened: true, path: trimmed, command: shown }
    } catch (error) {
        return {
            ok: false,
            opened: false,
            path: trimmed,
            command: shown,
            error: error instanceof Error ? error.message : String(error),
        }
    }
}
