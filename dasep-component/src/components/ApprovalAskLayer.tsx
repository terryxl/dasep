/**
 * ApprovalAskLayer —— 权限授权弹层的通用接入层（数字员工单聊 / 群聊共用）。
 *
 * ## 为什么要这一层
 *
 * 主聊天 `Chat` 页是单会话、页面级自带 `RpcClient`，直接挂 `PermissionAskBar` 即可。
 * 数字员工单聊 / 群聊没有单一稳定会话，也没有页面注入的 rpc；若各写一份「造 client →
 * 注入 setApprovalRpc → 传 scopes」，三处又会漂移。这一层把接入收成一句：
 *
 * ```tsx
 * <ApprovalAskLayer scopes={runningSessionIds} proxyEnabled={leadProxyEnabled} />
 * ```
 *
 * 弹层本体、轮询、归属过滤、选项与回应动作全部复用 `PermissionAskBar`（dasep-component
 * 共用组件）；页面上只声明「我关心哪些会话」和「是否允许管家代批」。
 *
 * ## 管家代批为什么不需要前端「手动关掉弹层」
 *
 * 「设置 · 数字员工 · 容错与审批 · 允许管家代批」= `employeeModule.fault.leadProxyEnabled`，
 * 后端 `employee-approvals.ts#decide` 用它决定 Lead 的 `approval_decide` 能否放行；放行时
 * 直接 settle 掉 `approval-store` 里的 pending。本层下一拍 `approval/pending` 拉到空列表，
 * `PermissionAskBar` 即返回 null —— 弹层自动消失。关闭开关时 pending 一直挂着，弹层等真人点。
 * 因此前端不模拟点击、不做定时隐藏，也就不会出现「管家其实代批失败却把弹层藏了」的死角。
 *
 * ## 定位
 *
 * 与 `UserQuestionLayer` 同款：不包 DOM 容器，直接渲染绝对定位的弹层。单聊 / 群聊把它和
 * `UserQuestionLayer` 一起放进 `Composer` 的 `overlay`；`PermissionAskBar` 自带 `elevated`，
 * 两者同时挂起时审批层在上（fail-closed、120s 超时优先级更高）。
 */
import { useEffect, useMemo } from 'react'
import PermissionAskBar from '../chat-view/components/chat/PermissionAskBar.tsx'
import { createRpcClient } from '../chat-view/services/client.ts'
import { setApprovalRpc } from '../chat-view/store/approvalPendingStore.ts'

export interface ApprovalAskLayerProps {
    /**
     * 归属会话集合：只有 `sessionId` 命中这里的授权请求才在本页面弹出。
     * 单聊传 `[followSessionId]`，群聊传本群运行中员工的 sessionId 列表。
     */
    scopes: readonly (string | null | undefined)[]
    /** 「允许管家代批」开关（群聊传、单聊不传）；仅影响弹层的一句提示文案。 */
    proxyEnabled?: boolean
    /** 是否有回合在跑；缺省 false —— 挂载首拍立即拉取，有 pending 时组件自己切到快拍。 */
    working?: boolean
    /** overlay = 覆盖输入区（默认）；inline = 文档流卡片。 */
    placement?: 'overlay' | 'inline'
}

export default function ApprovalAskLayer({
    scopes,
    proxyEnabled,
    working = false,
    placement = 'overlay',
}: ApprovalAskLayerProps) {
    const rpc = useMemo(() => createRpcClient(), [])
    // `respondApproval` 走 store 的全局 rpcRef；不注入则点「允许 / 禁止」会静默失败。
    // 多个页面同时挂载时后挂的覆盖前者，但所有 client 指向同一 HTTP 端点，语义等价。
    useEffect(() => { setApprovalRpc(rpc) }, [rpc])
    return (
        <PermissionAskBar
            rpc={rpc}
            sessionId={null}
            scopes={scopes}
            proxyEnabled={proxyEnabled}
            working={working}
            placement={placement}
        />
    )
}
