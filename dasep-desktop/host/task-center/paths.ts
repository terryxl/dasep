/**
 * task-center/paths —— 任务中心各模块共用的「dasep home 路径解析 + JSON 落盘」。
 *
 * ## 为什么要抽这一层（原来是重复实现）
 *
 * `gate` / `heartbeat` / `projection` / `usage` 四个模块**各自复制了一份**
 * `process.env.DASEP_DSH_HOME || DSH_HOME || ~/.dasep/dsh` 再取 `dirname()`，
 * 以及几乎相同的 `mkdir(dirname(p), {recursive:true}) + writeFile(p, json)`。
 *
 * 同一份口径散在四处 ⇒ 改一处漏三处，而且**落盘位置一旦不一致，重启对账就会读到空表**
 * （T4 的孤儿识别、T5 的队列恢复、T15 的队列持久化全都建立在这个路径上）。
 * 这里收敛成唯一真源。
 *
 * ## 边界
 *
 * - **不动 `host/dasep-session-delete.ts`**：它在 host 根、属既有文件，且带自己的
 *   `session-tombstones.json` 口径；task-center 保持自包含（目录内自洽优先）。
 * - 只做「路径 + 落盘」这一类纯工具，不持有状态 ⇒ 各模块的幂等/缓存语义不受影响。
 */

import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'

/**
 * dasep home 目录（= DSH home 的上一级）。
 *
 * 口径与 `dasep-session-delete.ts#dshHome()` 一致：先看环境变量（测试 / 多 profile 场景），
 * 再回落 `~/.dasep/dsh`；各任务中心文件与 `session-tombstones.json` 同目录，跨 origin 可见。
 */
export function dasepHome(): string {
  const env = process.env.DASEP_DSH_HOME?.trim() || process.env.DSH_HOME?.trim()
  const dshHome = env || join(homedir(), '.dasep', 'dsh')
  return dirname(dshHome)
}

/** 任务中心的某个落盘文件的绝对路径（`<dasep home>/<fileName>`）。 */
export function taskCenterFilePath(fileName: string): string {
  return join(dasepHome(), fileName)
}

/**
 * 写一个文本文件（自动建父目录）。
 *
 * 调用方负责 `JSON.stringify`（各模块的缩进/结构不同，不在这里统一，避免改变落盘形态）。
 * **不吞异常** —— 失败由调用方 catch 并记日志（路径与原因都要能落到 app.log）。
 */
export async function writeTextFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text, 'utf8')
}
