/**
 * 产物落盘位置：**唯一来源**。
 *
 * 原则（用户口径）：所有临时数据 + 生成的 OpenAPI 文档都落在**当前对话用户选择的工作空间**下，
 * 即 `<会话工作空间>/openapi-forge/<systemId>/…`；**不是代码仓库根目录**。
 *
 * 解析顺序：
 *   1. `exec.workspaceDir` —— 宿主（DSH）在每次工具执行时注入的会话工作空间绝对路径；
 *   2. `config.workspaceDir` —— 设置页显式配置的兜底（脚本 / 非会话场景）；
 *   3. `process.cwd()` —— 最后兜底（可能是宿主进程目录，不推荐）。
 *
 * 只有「设置 · 业务系统」导入契约那一步才把文件拷进 `~/.dasep/openapi-forge/contracts`，
 * 那一步不经过这里。
 */
import { isAbsolute, resolve } from 'node:path'
import { getForgeConfig } from './config.ts'
import type { ForgeToolExec } from './types.ts'

/** 会话工作空间（绝对路径）；`exec` 优先。 */
export function forgeWorkspace(exec?: ForgeToolExec): string {
  const fromExec = exec?.workspaceDir
  if (typeof fromExec === 'string' && fromExec.trim() && isAbsolute(fromExec.trim())) {
    return resolve(fromExec.trim())
  }
  const dir = getForgeConfig().workspaceDir
  if (typeof dir === 'string' && dir.trim()) return resolve(dir.trim())
  return resolve(process.cwd())
}

/** 某系统的产物根目录：`<workspace>/openapi-forge/<systemId>`。 */
export function forgeSystemDir(systemId: string, exec?: ForgeToolExec): string {
  return resolve(forgeWorkspace(exec), 'openapi-forge', safeSegment(systemId))
}

/** 某系统的契约目录：`<workspace>/openapi-forge/<systemId>/contract`。 */
export function forgeContractDir(systemId: string, exec?: ForgeToolExec): string {
  return resolve(forgeSystemDir(systemId, exec), 'contract')
}

/** systemId 直接拼进路径，必须先挡住 `..` / 绝对路径 / 分隔符。 */
export function safeSegment(input: string): string {
  const raw = String(input ?? '').trim()
  const cleaned = raw.replace(/[\\/:*?"<>|]/g, '-').replace(/\.\./g, '_')
  const seg = cleaned.replace(/^-+|-+$/g, '')
  if (!seg) return 'unknown'
  return isAbsolute(seg) ? seg.replace(/[\\/:]/g, '-') : seg
}
