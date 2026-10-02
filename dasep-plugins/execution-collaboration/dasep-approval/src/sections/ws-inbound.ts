/**
 * dasep-approval —— 审批域下行消息接收（进程内）+ UI 上抛。
 *
 * 订阅云端经 ws 下发的审批类消息（事件名 = envelope.type，见
 * `dasep-common/src/websocket/inbound.ts`）：当前员工待审数据（`approval.pending`）、
 * 待审被审批通知（`approval.result`）。**当前为占位**：收到即 push 到 UI 上抛桥
 * （`ctx.dasepUi`，发侧）并记 info 日志；业务处理（待审入本地收件箱 / 触达详情）后续填充。
 *
 * `ctx.on` 是 cordis effect：返回的 disposer 即注销函数，随 scope 清理自动生效。
 */
import type { DasepContext } from 'dasep-common'
import { APPROVAL_PENDING_TYPE, APPROVAL_RESULT_TYPE, UI_KIND, UI_CHANNELS, type WsInboundEnvelope } from 'dasep-common'

/** 装配审批域下行接收：订阅两个审批 type，返回注销函数数组。 */
export function installApprovalInbound(ctx: DasepContext): Array<() => void> {
  const disposers: Array<() => void> = []
  for (const type of [APPROVAL_PENDING_TYPE, APPROVAL_RESULT_TYPE]) {
    disposers.push(
      ctx.on(type, (e: WsInboundEnvelope) => {
        // UI 上抛（发侧）：待审数据 → inbox；审批结果 → notification。
        ctx.dasepUi?.push({
          kind: type === APPROVAL_PENDING_TYPE ? UI_KIND.APPROVAL_PENDING : UI_KIND.APPROVAL_RESULT,
          channel: type === APPROVAL_PENDING_TYPE ? UI_CHANNELS.inbox : UI_CHANNELS.notification,
          title: type === APPROVAL_PENDING_TYPE ? '新的待审业务' : '审批结果通知',
          data: e.data,
          ts: e.ts,
        })
        // 占位：仅记录，业务处理（待审入本地收件箱 / 触达）待填充。
        ctx.dasepLogger?.info(`收到下行消息 type=${e.type}，data=${JSON.stringify(e.data)}`)
      }),
    )
  }
  return disposers
}
