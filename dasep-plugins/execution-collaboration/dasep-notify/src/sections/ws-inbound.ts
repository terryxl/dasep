/**
 * dasep-notify —— 通知域下行消息接收（进程内）+ UI 上抛。
 *
 * 订阅云端经 ws 下发的通知类消息：平台级通知（`notify.platform`，会员快到期等）与
 * **未知 type 兜底**（`dasep/notify/message`，remote-client 对不在已知清单的 type 统一
 * 广播到此，见 `dasep-common/src/websocket/inbound.ts`）。**当前为占位**：收到即 push 到
 * UI 上抛桥（`ctx.dasepUi`，发侧）并记 info 日志；业务处理（模板渲染 / 多通道触达管理员）
 * 后续填充。
 *
 * `ctx.on` 是 cordis effect：返回的 disposer 即注销函数，随 scope 清理自动生效。
 */
import type { DasepContext } from 'dasep-common'
import { PLATFORM_NOTICE_TYPE, WS_FALLBACK_EVENT, UI_KIND, UI_CHANNELS, type WsInboundEnvelope } from 'dasep-common'

/** 装配通知域下行接收：订阅平台通知 + 未知兜底事件，返回注销函数数组。 */
export function installNotifyInbound(ctx: DasepContext): Array<() => void> {
  const disposers: Array<() => void> = []
  for (const ev of [PLATFORM_NOTICE_TYPE, WS_FALLBACK_EVENT]) {
    disposers.push(
      ctx.on(ev, (e: WsInboundEnvelope) => {
        // UI 上抛（发侧）：平台通知 → notification；未知兜底 → system（notify 统一收口）。
        const isPlatform = ev === PLATFORM_NOTICE_TYPE
        ctx.dasepUi?.push({
          kind: isPlatform ? UI_KIND.PLATFORM_NOTICE : (e.type as never),
          channel: isPlatform ? UI_CHANNELS.notification : UI_CHANNELS.system,
          title: isPlatform ? '平台通知' : '未知下行消息',
          data: e.data,
          ts: e.ts,
        })
        // 占位：仅记录，业务处理（模板渲染 / 多通道触达管理员）待填充。
        ctx.dasepLogger?.info(`收到下行消息 event=${ev} type=${e.type}，data=${JSON.stringify(e.data)}`)
      }),
    )
  }
  return disposers
}
