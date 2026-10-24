/**
 * 工作目录四级链的 Node 侧读取与完整解析（模块后端 / 宿主 node 进程用）。
 * 读 config.yml 的 defaultWorkspace、读 manifest 顶层 workplace 后，
 * 走 resolveWorkDirValue 的同一纯解析。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveWorkDirValue } from './resolve.ts'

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
  return resolveWorkDirValue({
    workDir,
    moduleName,
    defaultWorkspace: readDefaultWorkspacePath(),
    manifestWorkplace: manifestPath ? readManifestWorkplace(manifestPath) : undefined,
    installRoot,
  })
}
