/**
 * dasep-config-file —— 读取 DASEP Desktop 自身偏好配置 yml 的共享工具。
 *
 * 被宿主桥 `dasep-config`（HTTP 读写）与 DSH 侧插件 `dasep-prompt`
 * （水瀑注入自定义 runtime context）共用：两处都要按同一路径与同一宽松解析规则
 * 读 `~/.dasep/dasep-desktop/config.yml`（或环境变量 DASEP_DESKTOP_CONFIG 指向的整文件）。
 *
 * 只做「读」：解析失败 / 缺文件 / 非对象一律回落空对象，不抛错。
 * 写由 `dasep-config` 桥负责（原子落盘），这里不掺入写逻辑。
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { load } from 'js-yaml'
import { getDefaultLogger, logCatch } from '../../dasep-common/dist/index.js'

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-desktop/host/dasep-config-file.ts', fn: 'readConfigFile' }

/** 进程级默认 logger（惰性取用：顶层解析会缓存住 console 兜底）。 */
const log = () => getDefaultLogger('dasep-config-file')

/** 解析配置 yml 的绝对路径（env 优先，否则落到用户主目录下的稳定位置）。 */
export function resolveConfigPath(): string {
  const fromEnv = process.env.DASEP_DESKTOP_CONFIG
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return join(homedir(), '.dasep', 'dasep-desktop', 'config.yml')
}

/** 读取整份配置（文件不存在 / 损坏 / 非对象均回落空对象）。 */
export function readConfigFile(path: string): Record<string, unknown> {
  try {
    if (!existsSync(path)) return {}
    const raw = readFileSync(path, 'utf8')
    if (raw.trim() === '') return {}
    const parsed: unknown = load(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, unknown>
  } catch (error) {
    // 解析失败的 yml 不致命：当作空配置；由 dasep-config 的 set 会整体覆盖重写。
    // 但要留下痕迹 —— 否则「配置读不到」会表现成无声的功能缺失，无从排查。
    logCatch(log(), WHERE, error, { path })
    return {}
  }
}
