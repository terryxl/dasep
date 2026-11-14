/**
 * `settings/describe` 全局缓存 —— 把「聊天窗模型目录」「设置页模型配置」「插件设置页」
 * 三处对**同一份全量设置视图**的独立拉取合并成一份。
 *
 * ## 背景（为什么需要）
 * `settings/describe` 返回所有命名空间的整包视图（schema / value / base / user /
 * secrets / revision，体积大，且 vendor 只读、前端无法按需取）。此前三处各自
 * `describeSettings()`，互不共享，导致：
 * - 进会话（目录连带拉 describe）+ 打开设置页各发一份全量大包；
 * - 设置页「保存多个模型」的 for 循环里，每条草稿都串行重拉整包（见 useConfiguredModels）。
 *
 * ## 机制
 * 模块级缓存 + 单飞（`inflight`）：同一时刻只发一次网络；`FRESH_MS` 新鲜期内全应用只拉一份。
 * 任一写入方（设置页增删模型）调 {@link invalidateDescribeCache} 作废，保证乐观锁
 * `revision` 不串 —— 否则 stale revision 会被宿主按「基线过期」拒绝。
 *
 * ## 与目录缓存的关系
 * `useModelCatalog` 的目录缓存新鲜期更长（5 分钟，见其 {@link FRESH_MS}），且被
 * `invalidateModelCatalog` 在写入后清空；本缓存只管 describe 这一份大包，靠单独的
 * 作废函数与写入方联动。两者独立，但写入方会同时作废两份（见 useConfiguredModels）。
 */

import { createRpcClient } from './client.ts'
import type { SettingsDescribeValue } from './types.ts'

const client = createRpcClient()

/**
 * describe 新鲜期：写入路径依赖最新 `revision`，不能太长（否则乐观锁易踩冲突）；
 * 60s 既大幅减少「进会话 / 开设置页」重复发大包，又不至于让编辑后基线过期。
 */
const FRESH_MS = 60_000

// —— 模块级缓存（跨三处入口共享） ——
let cache: { value: SettingsDescribeValue; at: number } | null = null
let inflight: Promise<SettingsDescribeValue> | null = null

/**
 * 取全量设置视图（共享缓存 + 单飞）。
 * @param force - 忽略新鲜期强制走网络（设置页写入前需最新 revision 时用）。
 * @returns 全命名空间视图（与 `client.describeSettings()` 同形）。
 */
export function describeSettingsCached(force = false): Promise<SettingsDescribeValue> {
  if (!force && cache !== null && Date.now() - cache.at < FRESH_MS) {
    return Promise.resolve(cache.value)
  }
  if (inflight !== null) return inflight
  const request = client
    .describeSettings()
    .then((value) => {
      cache = { value, at: Date.now() }
      return value
    })
    .finally(() => {
      if (inflight === request) inflight = null
    })
  inflight = request
  return request
}

/**
 * 作废缓存（设置页增删模型成功后调用，避免乐观锁 `revision` 串）。
 *
 * 不叫的话，新鲜期内读到的仍是编辑前的视图：表现为「刚配好的模型在弹层看不见 /
 * 刚删的还在」，以及写入时 `settings/conflict`。
 */
export function invalidateDescribeCache(): void {
  cache = null
  inflight = null
}
