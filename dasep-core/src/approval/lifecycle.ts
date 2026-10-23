/**
 * 审批单超时扫描 —— `createApprovalExpireScanner`。
 *
 * 「射频消失通道」之一：pending 单据超过 `expiresAt` 后自动置 `expired`（本地即可产生，
 * 不需要云裁决）。读路径已在 store 侧惰性置过期（§3.13），本扫描器提供**周期主动推进**：
 * 定期 touch `listPending()` 触发惰性过期，并把已过期单数落日志。
 *
 * 骨架期：每轮只调 `store.listPending()`（读时惰性过期，无需自写 UPDATE），
 * 后续如需「过期后回调通知发起方」再接 hook。
 */
import type { IApprovalTaskStore } from '@dasep-ai/common'

export interface ApprovalExpireScannerOptions {
  /** 扫描间隔（ms）；缺省 60s。 */
  intervalMs?: number
  /** 日志函数（缺省 console.debug）。 */
  log?: (message: string, fields?: Record<string, unknown>) => void
}

export interface ApprovalExpireScanner {
  /** 立即触发一轮扫描（返回本轮已过期 / 待审计数）。 */
  scanNow(): Promise<{ pending: number; expired: number }>
  /** 启动周期扫描（幂等；已在跑则无操作）。 */
  start(): void
  /** 停止周期扫描（幂等）。 */
  stop(): void
  /** 停止并释放（同 stop）。 */
  dispose(): void
}

export function createApprovalExpireScanner(
  store: IApprovalTaskStore,
  opts: ApprovalExpireScannerOptions = {},
): ApprovalExpireScanner {
  const intervalMs = opts.intervalMs ?? 60_000
  const log = opts.log ?? ((m: string) => console.debug(`[dasep-approval] ${m}`))
  let timer: ReturnType<typeof setInterval> | null = null

  async function scanOnce(): Promise<{ pending: number; expired: number }> {
    // 读时惰性置过期：listPending 内部把「expires_at < now AND status='pending'」推进为 expired
    const tickets = await store.listPending()
    const expired = tickets.filter((t) => t.status === 'expired').length
    const pending = tickets.filter((t) => t.status === 'pending').length
    if (expired > 0) log(`超时扫描：置过期 ${expired} 单（剩余待审 ${pending}）`, { expired, pending })
    return { pending, expired }
  }

  return {
    scanNow: () => scanOnce(),
    start() {
      if (timer !== null) return
      timer = setInterval(() => {
        scanOnce().catch((error) => log(`超时扫描失败：${error instanceof Error ? error.message : String(error)}`))
      }, intervalMs)
      if (typeof timer.unref === 'function') timer.unref()
      log(`超时扫描已启动（interval=${intervalMs}ms）`)
    },
    stop() {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    },
    dispose() {
      this.stop()
    },
  }
}
