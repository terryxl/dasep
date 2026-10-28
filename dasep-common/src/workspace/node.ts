/**
 * 工作目录四级链的 Node 侧读取与完整解析（模块后端 / 宿主 node 进程用）。
 * 读 config.yml 的 defaultWorkspace、读 manifest 顶层 workplace 后，
 * 走 resolveWorkDirValue 的同一纯解析。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveWorkDirValue, defaultWorkspaceFallback } from './resolve.ts'

/** 读取「设置·默认工作空间」（~/.dasep/dasep-desktop/config.yml 的 defaultWorkspace.path）；无则空串。 */
export function readDefaultWorkspacePath(): string {
  const cfg = join(homedir(), '.dasep', 'dasep-desktop', 'config.yml')
  if (!existsSync(cfg)) return ''
  try {
    const raw = readFileSync(cfg, 'utf8')
    const blk = raw.match(/^\s*defaultWorkspace\s*:\s*\n((?:[ \t].*\n?)*)/m)
    if (!blk) return ''
    const p = blk[1].match(/^\s*path\s*:\s*(.*)$/m)
    if (!p) return ''
    return p[1].trim().replace(/^["']|["']$/g, '')
  } catch {
    return ''
  }
}

/** 读取 plugin.manifest.yml 顶层 workplace 字段；未设置 / 空值返回空串。 */
export function readManifestWorkplace(manifestPath: string): string {
  if (!manifestPath || !existsSync(manifestPath)) return ''
  const raw = readFileSync(manifestPath, 'utf8')
  const m = raw.match(/^workplace\s*:\s*(.*)$/m)
  if (!m) return ''
  let v = m[1].trim()
  if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1)
  else if (v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1)
  return v.trim()
}

/** Node 侧完整解析：读 config.yml / manifest 后走同一四级链。 */
export function resolveWorkDir(opts: {
  workDir?: string
  moduleName?: string
  manifestPath?: string
  installRoot?: string
} = {}): string {
  const { workDir, moduleName, manifestPath, installRoot } = opts
  // ② 默认工作空间：config.yml 没配 → 跨平台兜底（Windows 按 E→D→C 探测盘符，POSIX=~/dasepWorkSpace），
  // 不再一路掉到安装根。用户一旦在「设置·通用」里显式指定，以 config 为准。
  const configuredDefault = readDefaultWorkspacePath()
  const effectiveDefault = configuredDefault || defaultWorkspaceFallbackPath()
  return resolveWorkDirValue({
    workDir,
    moduleName,
    defaultWorkspace: effectiveDefault,
    manifestWorkplace: manifestPath ? readManifestWorkplace(manifestPath) : undefined,
    installRoot,
  })
}

/**
 * Windows 盘符探测顺序：E: → D: → C:。选第一个真实存在的盘符根拼 `\dasepWorkSpace`；
 * 一个都探测不到（极少见）兜底回 E:。目录本身不存在没关系——后续建会话时会按需创建。
 */
function winFallbackDriveRoot(): string {
  for (const root of ['E:\\', 'D:\\', 'C:\\']) {
    try {
      if (existsSync(root)) return root
    } catch {
      /* 该盘符不可访问，试下一个 */
    }
  }
  return 'E:\\'
}

/**
 * Node 侧跨平台「默认工作空间」兜底路径（config.yml 未配置时用）。
 * - Windows：探测 E: → D: → C:，取第一个存在的盘符根 + `\dasepWorkSpace`；
 * - macOS / Linux：`<home>/dasepWorkSpace`。
 *
 * 与纯版 {@link defaultWorkspaceFallback} 的差别：本函数在 Windows 上**真探盘符**，
 * 供需要落地真实默认路径的 Node 消费者（desktop-config schema 默认值 / resolveWorkDir）共用。
 */
export function defaultWorkspaceFallbackPath(): string {
  if (process.platform === 'win32') return `${winFallbackDriveRoot()}dasepWorkSpace`
  return defaultWorkspaceFallback(process.platform, homedir())
}
