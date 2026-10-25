/**
 * dasep 偏好 · DSH 进程侧共享工具（desktopConfigPath / readDesktopSwitches）。
 *
 * 与 dasep-input-gate 插件 preference.ts（host 进程）同口径：
 * 桌面端偏好配置 yml 绝对路径（env DASEP_DESKTOP_CONFIG 优先 → ~/.dasep/dasep-desktop/config.yml），
 * 同步热读 `preferenceEnabled` / `preferenceInjectPrompt` 两个顶层布尔开关（设置页「我的偏好」写入）。
 *
 * 供 DSH 进程侧两个桥插件共用：
 *   - dasep-preference-inject.ts  —— 注入段开关（总开关 gate 注入）
 *   - dasep-preference-collector.ts —— 自动收集开关（总开关 + 自动收集共同 gate 提取）
 * 职责划分（与 host 侧 input-gate 对齐）：`preferenceEnabled`（启用/禁用）= 总开关，同时 gate
 * 注入与收集；`preferenceInjectPrompt`（自动收集）= 只控制自动提取，不影响已存偏好的注入。
 */
import { homedir } from 'node:os'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 桌面端偏好配置 yml 绝对路径（与 host bootstrap / input-gate 同口径：env 优先）。 */
export function desktopConfigPath(): string {
  const fromEnv = process.env.DASEP_DESKTOP_CONFIG
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return join(homedir(), '.dasep', 'dasep-desktop', 'config.yml')
}

/**
 * 同步热读 config.yml 的两个顶层布尔开关（设置页「我的偏好」写入）。
 * 读不出 / 文件缺失 / 键缺失 → 对应项回落 undefined（调用方再用默认）。
 * 不抛错——配置写坏不阻断个性化（默认关闭语义，用户显式开启后生效）。
 */
export function readDesktopSwitches(): { enabled?: boolean; injectPrompt?: boolean } {
  try {
    const path = desktopConfigPath()
    if (!existsSync(path)) return {}
    const text = readFileSync(path, 'utf8')
    const pick = (key: string): boolean | undefined => {
      const m = text.match(new RegExp(`^\\s*${key}\\s*:\\s*(true|false)\\s*$`, 'm'))
      if (!m) return undefined
      return m[1] === 'true'
    }
    return { enabled: pick('preferenceEnabled'), injectPrompt: pick('preferenceInjectPrompt') }
  } catch {
    return {}
  }
}
