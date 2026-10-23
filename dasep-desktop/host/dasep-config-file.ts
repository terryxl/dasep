/**
 * dasep-config-file —— 读写 DASEP Desktop 自身偏好配置 yml 的共享工具。
 *
 * 被三处共用（**同一路径 + 同一宽松解析 + 同一原子落盘**，别各写一份）：
 *   - 宿主桥 `dasep-config`（HTTP get/set，前端设置项的通用存档）；
 *   - DSH 侧插件 `dasep-prompt`（水瀑注入自定义 runtime context，**只读**）；
 *   - 任务中心 `task-center/gate.ts`（T5 并发阀门的 `enabled` / `limit` 就落在这里）。
 *
 * ★ 闸门为什么也用这份配置：闸门是**桌面端自己的产品策略**（不是 DSH 内核能力），
 *   开关/上限就该和「工作步骤展示 / 模型调用链」这些偏好同文件、同键值形态，
 *   于是**手改 yml 即生效**（闸门侧按 mtime 热重载，见 gate.ts#gateConfig）。
 *   ⚠️ 反过来：闸门的运行时状态（在飞票 / 队列 / 统计）**不在这里**，那些是
 *   `<dasep home>/dasep-task-gate.json`（见 task-center/paths.ts）——别混。
 *
 * 读：解析失败 / 缺文件 / 非对象一律回落空对象，不抛错（配置读不到不能拖死调用方）。
 * 写：只做「顶层浅合并 + 原子替换」（tmp 写再 rename），**不校验业务语义** ——
 *     各键的合法值由拥有者自己判（如闸门自己 clamp 上限）。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { dump, load } from 'js-yaml'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'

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
    // 解析失败的 yml 不致命：当作空配置；由 patchConfigFile 的下一次写整体覆盖重写。
    // 但要留下痕迹 —— 否则「配置读不到」会表现成无声的功能缺失，无从排查。
    logCatch(log(), WHERE, error, { path })
    return {}
  }
}

/**
 * 顶层浅合并后原子落盘，返回合并后的整份配置。
 *
 * - 先写 `.<pid>.tmp` 再 rename：进程写一半被杀也不会留下半截 yml；
 * - **同步**实现：调用方都是「写完立刻要读回同一份」的场景（HTTP set 返回合并结果 /
 *   闸门 configure 立刻按新值返回状态），异步化只会把先后顺序问题引进来；
 * - 失败**抛**给调用方（由它决定是回 500 还是记日志降级），这里不吞。
 */
export function patchConfigFile(path: string, patch: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...readConfigFile(path), ...patch }
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, dump(next, { indent: 2 }), 'utf8')
  renameSync(tmp, path)
  return next
}
