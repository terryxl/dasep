/**
 * 待办提醒巡检（2026-11-01）—— 四类「等人点头」的待办**增加时**主动提醒一次。
 *
 * ## 为什么要在 activate 里跑，而不是放在数字员工页
 *
 * 待办都是**后台发生**的：员工在无 UI 会话里干活，交付、卡住求助、请求授权都不会触发
 * 任何前端回调。此前唯一的信号是员工页头像角标 —— 人不打开那个页面就完全不知道有人
 * 在等他，最后靠 72h 兜底「自动通过」收场，闸门等于没装。所以巡检必须挂在 bundle 的
 * `activate`（壳启动时跑一次，与用户当期在哪个页面无关），而不是某个组件的 effect。
 *
 * ## 三条纪律（写进实现的理由，改之前先看这里）
 *
 * 1. **只在增加时提醒**：减少静默（那是他自己刚点的），持平静默（催办是 SLA 的事）。
 *    每 60 秒重复同一条提示，两天后人就把提醒关掉了 —— 那才是真的没有提醒。
 * 2. **一次轮询一个往返**：`taskPendingSummary` 把四个数字 + 开关合成一条返回。
 *    分开取会出现「派发已减、验收还没加」的中间态，凭空造出假提醒。
 * 3. **失败静默、下轮重试**：DSH 未就绪、模块后端重启中都是常态，轮询抛出去就再也不会
 *    提醒了。首轮拿到数据后才建立基线（首轮走汇总文案，避免把历史积压当成新增弹四遍）。
 *
 * 系统通知只在**人不在应用里**时才发（`document.hidden` / 失焦）：他正看着界面时再弹一个
 * 系统窗，既盖住内容又重复 —— 应用内 toast 已经够了。webview 不支持就静默降级成 toast。
 */
import { createDshRpc } from '@dasep-ai/common'
import { toast } from '@dasep-ai/component'
import { diffPending, pendingDeltaMessage, pendingOverviewMessage, type PendingCounts } from './pending-diff'
import { EMPLOYEE_METHODS, type PendingSummaryWire } from '../workspaces/employees/services/employee.rpc'

/** 巡检间隔：与 SLA / 验收兜底的 60s tick 同频（再多也不会更快 —— 数据就是那轮巡检改的）。 */
const INTERVAL_MS = 60_000

/** 系统通知的合并 tag：同类提醒在通知中心里覆盖而不是堆一列。 */
const NOTIFY_TAG = 'dasep-employee-pending'

/** 挂在 window 上的单例句柄（HMR 会重新执行本模块，靠它先停掉上一轮的 timer）。 */
type WatchWindow = Window & { __dasepEmployeePendingWatch?: { stop: () => void } }

/** wire → 纯计数（多一层是为了让 `pending-diff` 不依赖 RPC 契约）。 */
function countsOf(wire: PendingSummaryWire): PendingCounts {
  return { dispatch: wire.dispatch, ask: wire.ask, approval: wire.approval, review: wire.review }
}

/**
 * 系统通知（不可用时静默）。
 *
 * 三处都是「能省则省」：没有 Notification 构造函数（旧 webview）、人正在看应用、权限被拒 ——
 * 一律不弹，只留应用内 toast。提醒的价值在于「不漏」，不在于「弹窗够响」。
 */
function systemNotify(title: string, body: string): void {
  try {
    if (typeof Notification === 'undefined') return
    if (!document.hidden && document.hasFocus()) return
    if (Notification.permission === 'granted') {
      new Notification(title, { body, tag: NOTIFY_TAG })
      return
    }
    // default：还没问过。只在真的要弹的时机问一次（不打扰正在用应用的人）。
    if (Notification.permission === 'default') void Notification.requestPermission()
  } catch {
    /* webview 不支持 / 壳没开权限 → 只留应用内提示 */
  }
}

/** 应用内提示 + （人不在时）系统通知。 */
function notify(message: string): void {
  toast(`数字员工：${message}`, { kind: 'info', duration: 8_000 })
  systemNotify('数字员工', message)
}

/**
 * 启动巡检（幂等：重复调用会先停掉上一轮）。
 *
 * @returns 停止函数（bundle 卸载 / 测试收尾用；正常运行时不需要调）。
 */
export function startPendingWatch(): () => void {
  const w = window as WatchWindow
  w.__dasepEmployeePendingWatch?.stop()

  let stopped = false
  let inFlight = false
  let prev: PendingCounts | null = null
  const rpc = createDshRpc()

  const tick = async (): Promise<void> => {
    // 上一轮还没回来（RPC 慢 / 后端刚重启）→ 跳过这一轮，别堆并发请求。
    if (inFlight || stopped) return
    inFlight = true
    try {
      const wire = await rpc.call<PendingSummaryWire>(EMPLOYEE_METHODS.taskPendingSummary, { args: {} })
      if (stopped) return
      // 降级轮（后端某类计数查询失败、按 0 兜底）：数字不可信 —— **既不比增量，也不更新基线**。
      // 只比不比：失败轮少报 0，恢复轮数字变大 → 被判成「新增待办」，抖一次就重复弹一次提醒。
      // 只更新基线：把真实积压写进基线 → 恢复后真正的「新增」被吞掉（漏提醒比重复弹更糟）。
      if (wire.degraded === true) return
      const counts = countsOf(wire)
      // 开关关掉时仍然要更新基线：人中途打开开关，下一次增量不该把期间堆的全算成「新增」。
      if (wire.notify !== false) {
        const message = prev === null ? pendingOverviewMessage(counts) : pendingDeltaMessage(diffPending(prev, counts))
        if (message !== null) notify(message)
      }
      prev = counts
    } catch {
      /* DSH 未就绪 / 模块后端重启中 → 本轮跳过，下一轮再来（不建基线，首轮仍是汇总） */
    } finally {
      inFlight = false
    }
  }

  void tick()
  const timer = window.setInterval(() => {
    void tick()
  }, INTERVAL_MS)

  const stop = (): void => {
    stopped = true
    window.clearInterval(timer)
    if (w.__dasepEmployeePendingWatch === handle) delete w.__dasepEmployeePendingWatch
  }
  const handle = { stop }
  w.__dasepEmployeePendingWatch = handle
  return stop
}
