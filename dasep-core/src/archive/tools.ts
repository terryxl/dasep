/**
 * 压缩/解压工具探测（dasep-core / archive）。
 *
 * 查找当前机器已安装的系统压缩工具（Windows / macOS），按优先级返回：
 *   7z（7-Zip）> bsdtar（Windows 10+ 自带 tar.exe / macOS /usr/bin/tar）> zip/unzip > node-zip（内置兜底）。
 * 所有探测失败都回落 console/日志（带 stack），不抛异常——探测失败只意味着少一个候选。
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ArchiveToolInfo, ArchiveToolKind, ILogger } from 'dasep-common'
import { getDefaultLogger } from 'dasep-common'

const WIN = process.platform === 'win32'

/** 常见安装路径（存在性直查，避免 PATH 探测开销）。 */
const COMMON_PATHS: Readonly<Record<ArchiveToolKind, readonly string[]>> = {
    '7z': WIN
        ? [
              'C:\\Program Files\\7-Zip\\7z.exe',
              'C:\\Program Files\\7-Zip\\7za.exe',
              'C:\\Program Files (x86)\\7-Zip\\7z.exe',
              'C:\\Program Files (x86)\\7-Zip\\7za.exe',
              process.env.ProgramFiles ? join(process.env.ProgramFiles, '7-Zip', '7z.exe') : '',
              process.env['ProgramFiles(x86)'] ? join(process.env['ProgramFiles(x86)'], '7-Zip', '7z.exe') : '',
          ].filter((p) => p !== '')
        : [
              '/opt/homebrew/bin/7z',
              '/opt/homebrew/bin/7za',
              '/usr/local/bin/7z',
              '/usr/local/bin/7za',
              '/usr/bin/7z',
          ],
    bsdtar: WIN ? [] : ['/usr/bin/tar'],
    zip: WIN ? [] : ['/usr/bin/zip'],
    unzip: WIN ? [] : ['/usr/bin/unzip'],
    'node-zip': [],
}

/** PATH 探测命令（Windows: where；POSIX: which）。 */
function resolveFromPath(name: string): string | null {
    try {
        const res = spawnSync(WIN ? 'where' : 'which', [name], { encoding: 'utf8', windowsHide: true, timeout: 5_000 })
        if (res.status !== 0 || res.stdout === undefined) return null
        const first = res.stdout.split(/\r?\n/).map((s) => s.trim()).find((s) => s.length > 0)
        return first ?? null
    } catch (error) {
        const msg = error instanceof Error ? (error.stack ?? error.message) : String(error)
        getDefaultLogger('dasep-archive').warn(`PATH 探测 ${name} 失败：${msg}`)
        return null
    }
}

function probe(kind: ArchiveToolKind, name: string): string | null {
    // 1) 常见安装路径直查
    for (const p of COMMON_PATHS[kind]) {
        if (p !== '' && existsSync(p)) return p
    }
    // 2) PATH 解析（bsdtar/zip/unzip 在 macOS 固定路径已覆盖，这里主要补用户自定义安装）
    return resolveFromPath(name)
}

/**
 * 探测本机可用的压缩/解压工具，按优先级排序（7z > bsdtar > zip > unzip），
 * 末尾恒附 node-zip 内置兜底（node zlib 实现，无外部依赖）。
 * 所有探测失败仅告警，不抛异常。
 */
export function detectArchiveTools(logger?: ILogger): ArchiveToolInfo[] {
    const tools: ArchiveToolInfo[] = []
    const push = (kind: ArchiveToolKind, label: string, path: string | null): void => {
        tools.push({ kind, path, label })
        logger?.debug(`归档工具可用：${label}${path !== null ? ` @ ${path}` : ''}`)
    }
    const warn = (msg: string): void => {
        const log = logger ?? getDefaultLogger('dasep-archive')
        log.warn(msg)
    }

    if (WIN) {
        const p7z = probe('7z', '7z')
        if (p7z !== null) push('7z', '7-Zip（7z.exe）', p7z)
        else warn('未找到 7-Zip（可安装 https://www.7-zip.org/ 获得最佳压缩支持，缺省用 bsdtar/node-zip 兜底）')

        const tar = resolveFromPath('tar')
        if (tar !== null) push('bsdtar', 'Windows 自带 bsdtar（tar.exe）', tar)
        else warn('未找到 tar.exe（Windows 10 1803+ 应自带）')

        const zip = resolveFromPath('zip')
        if (zip !== null) push('zip', 'zip（PATH）', zip)
        const unzip = resolveFromPath('unzip')
        if (unzip !== null) push('unzip', 'unzip（PATH）', unzip)
    } else {
        // macOS（及一般 POSIX）：tar/zip/unzip 系统自带
        const tar = '/usr/bin/tar'
        if (existsSync(tar)) push('bsdtar', 'macOS 自带 bsdtar（/usr/bin/tar）', tar)

        const p7z = probe('7z', '7z')
        if (p7z !== null) push('7z', '7-Zip（brew 安装）', p7z)

        const zip = '/usr/bin/zip'
        if (existsSync(zip)) push('zip', 'macOS 自带 zip（/usr/bin/zip）', zip)
        const unzip = '/usr/bin/unzip'
        if (existsSync(unzip)) push('unzip', 'macOS 自带 unzip（/usr/bin/unzip）', unzip)
    }

    // 内置兜底恒可用（node zlib，无需外部命令）
    push('node-zip', '内置 node-zip（zlib，无外部依赖）', null)
    return tools
}
