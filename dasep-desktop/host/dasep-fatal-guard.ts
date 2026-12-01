/**
 * dasep-fatal-guard —— 进程级「信息性错误」过滤器（cordis 插件，跑在 DSH 进程）。
 *
 * ## 它解决什么
 * 2026-11-30 16:33：DSH 被 `InformationalError: socket idle timeout`（undici HTTP/2 空闲
 * 超时，code=UND_ERR_INFO）打到 vendor `packages/boot/app-boot/src/index.ts:920` 的
 * `process.on('uncaughtException', onException)` → 报 "fatal uncaught exception" + exit(1)。
 * dev-all 连带退出、Vite 1420 停听，界面所有 RPC "Failed to fetch"。
 * 这类 undici **信息性**错误不该让整个 DSH 进程死 —— 它是 HTTP/2 连接空闲的正常信号。
 *
 * ## 为什么是「替换」而不是「追加」
 * vendor 的 installFailLoud 在 `apps/cli/src/profile-boot.ts:309` 注册，早于本插件（host
 * 插件随 Loader 在 boot() 内挂载）。后 `process.on` 只能排在 vendor 之后，vendor 的
 * `onException` 同步 `exit(1)`，来不及拦。因此 apply 时把当前所有 uncaughtException
 * 监听器**取下**，改挂一层包装：先过 `isBenignInformational()`，benign 只记 warn 并
 * return（不调用原处理器 → 不 exit）；其余原样转发给所有原处理器（fail-loud 语义不变）。
 *
 * ## 只吞这一类，不吞真错误
 * 判定收紧到 `code === 'UND_ERR_INFO'` 且 message 含 `socket idle timeout`。
 * 其它 uncaughtException 一律走原处理器，保持 vendor fail-loud。
 *
 * ## 装配
 * 由 `scripts/dev-all.js` 的 DASEP_HOST_PLUGINS 挂进 profile。改动后需完整重启 DSH。
 * 不 import 任何 @deepseek-ai 运行时包；纯 process 层。
 */

import { getDefaultLogger } from '@dasep-ai/common'

export const name = 'dasep-fatal-guard'

const WHERE = { file: 'dasep-desktop/host/dasep-fatal-guard.ts', fn: 'apply' }
const log = () => getDefaultLogger('dasep-fatal-guard')

type UncaughtListener = (err: unknown, origin: string) => void

/** 只认 undici 的 socket idle timeout 信息性错误；其它一律不吞。 */
function isBenignInformational(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const e = err as { code?: unknown; name?: unknown; message?: unknown }
  const code = typeof e.code === 'string' ? e.code : ''
  const name = typeof e.name === 'string' ? e.name : ''
  const msg = typeof e.message === 'string' ? e.message : ''
  // UND_ERR_INFO = undici informational（非故障）；socket idle timeout = HTTP/2 空闲回收。
  if (code !== 'UND_ERR_INFO' && name !== 'InformationalError') return false
  return msg.toLowerCase().includes('socket idle timeout')
}

/** 幂等标记：同一进程重复 apply（HMR / 多 profile）不重复包装。 */
const WRAPPED = Symbol.for('dasep-fatal-guard.wrapped')

export function apply(_ctx: unknown): void {
  const proc = process as unknown as Record<symbol, unknown>
  if (proc[WRAPPED] === true) return
  const originals = process.listeners('uncaughtException') as UncaughtListener[]
  process.removeAllListeners('uncaughtException')
  const forward = (err: unknown, origin: string): void => {
    if (isBenignInformational(err)) {
      log().warn('已忽略 undici 信息性 socket idle timeout（不结束进程）', {
        where: WHERE.file,
        fields: { code: (err as { code?: string }).code ?? '', message: (err as { message?: string }).message ?? '' },
      })
      return
    }
    for (const listener of originals) {
      try {
        listener(err, origin)
      } catch {
        // 原处理器自己抛错不能阻断其余 fail-loud 处理器（如 vendor 的 exit(1)）。
      }
    }
    // 若原处理器集合为空（极端：installFailLoud 未注册），保持 Node 默认行为 = 进程退出。
    if (originals.length === 0) throw err
  }
  process.on('uncaughtException', forward)
  proc[WRAPPED] = true
  log().info('进程级信息性错误过滤已装配（UND_ERR_INFO/socket idle timeout 不致命）', { where: WHERE.file })
}
