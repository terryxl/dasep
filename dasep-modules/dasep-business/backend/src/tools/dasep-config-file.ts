/**
 * dasep-config-file —— 读取 DASEP Desktop 偏好配置 yml 的共享工具（**backend 副本**）。
 *
 * 复制来源：`dasep-desktop/host/dasep-config-file.ts`（只读部分：readConfigFile / resolveConfigPath）。
 * 桌面原文件保留不动（宿主桥 / 闸门仍在用）；backend 导出落盘目录判断用本副本。
 *
 * 读：解析失败 / 缺文件 / 非对象一律回落空对象，不抛错（配置读不到不能拖死调用方）。
 *
 * ⚠️ `js-yaml` 运行时由 pnpm workspace hoist 解析（见 backend node_modules 可达性）；
 *   类型声明由同目录 `js-yaml.d.ts`  ambient 提供（backend 未把 @types/js-yaml 列为依赖）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { load } from 'js-yaml'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-modules/dasep-business/backend/src/tools/dasep-config-file.ts', fn: 'readConfigFile' }

/** 进程级默认 logger（惰性取用）。 */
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
    logCatch(log(), WHERE, error, { path })
    return {}
  }
}
