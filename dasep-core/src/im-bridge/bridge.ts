/**
 * IM ↔ 数字员工桥接装配器（S25）—— createImBridge。
 *
 * 组合三块（依赖注入，零平台耦合）：
 *   - store：dasep-storage 的 IImBridgeStore（外部用户身份 / 会话绑定 / 回复回发路由）；
 *   - transport：dasep-im 模块经 ctx.dasepImApi 暴露的发送面（回发 + 自己账号集合）；
 *   - employee：dasep-employee 模块经 ctx.dasepEmployeeApi 暴露的能力面（chatSend / teamChatSend）。
 *
 * 装配时序：dasep-im 与 dasep-employee 两个模块 backend 共享装配器传入的同一 backendCtx
 * 普通对象；各自 apply 时挂 ctx.dasepImApi / ctx.dasepEmployeeApi，**后装配的模块**
 * 在 apply 末尾检测两者齐备后调用本装配器（双保险：无论清单顺序谁后谁装配）。
 *
 * 入站处理（注册到 im 模块的 setInboundHandler）：
 *   1. 回环保护：消息来自本 bot 自己的账号 → 丢弃（OpenClaw 循环保护）；
 *   2. 无绑定 → 回引导文案（不路由，防未授权调用外部能力）；
 *   3. 私聊绑员工 → ensureUser 注册真人身份 → employee.chatSend → 登记回复回发路由
 *      （host 回复捕获器按 sessionId 回发外部）；
 *   4. 群聊绑团队 → ensureUser → employee.teamChatSend（真人身份 userId 走映射，审计真源）。
 *
 * 出站：host 层回复捕获器（dasep-employee-assembly 扩展，agent/assistant-stream）拿到
 * 员工回复后调用 bridge.sendReply(sessionId, text) 回发外部。
 */
import type { ImBridgeEmployeeApi, ImBridgeInboundMessage, ImBridgeTransportApi, ImChannelId, ILogger } from '@dasep-ai/common'
import type { IImBridgeStore } from '@dasep-ai/storage'
import { guidanceText, routeImMessage } from './router.ts'

/** 桥接依赖（全部显式注入）。 */
export interface ImBridgeDeps {
    store: IImBridgeStore
    transport: ImBridgeTransportApi
    employee: ImBridgeEmployeeApi
    logger?: ILogger
}

/** 桥接实例（装配器返回值）。 */
export interface ImBridge {
    /** 注册到 im 模块 setInboundHandler 的入站处理函数。 */
    handleInbound(channel: ImChannelId, payload: unknown): Promise<void>
    /** host 回复捕获器入口：员工回复（按 DSH 会话 id）回发外部。无路由 → false。 */
    sendReply(sessionId: string, text: string): Promise<boolean>
    /** 连接集合刷新（im 模块连接建立/断开后调用；回环保护依赖自己账号集合）。 */
    refreshSelfAccounts(): void
    /** 停止桥接（清内存态；幂等）。 */
    dispose(): void
}

export function createImBridge(deps: ImBridgeDeps): ImBridge {
    const { store, transport, employee } = deps
    const log = () => deps.logger ?? ((globalThis as unknown as { getDefaultLogger?: (s: string) => ILogger }).getDefaultLogger?.('dasep-im-bridge') ?? console)
    let selfAccounts: string[] = []
    let disposed = false

    const refreshSelfAccounts = (): void => {
        try {
            selfAccounts = transport.selfAccountIds()
        } catch {
            selfAccounts = []
        }
    }
    refreshSelfAccounts()

    /** 登记回复回发路由 + 触发员工单聊（受理后由回复捕获器回发）。 */
    const routeToEmployee = async (
        channel: ImChannelId,
        employeeId: string,
        externalKey: string,
        chatType: 'dm',
        text: string,
    ): Promise<void> => {
        try {
            const result = await employee.chatSend(employeeId, text)
            await store.setReplyRoute(result.sessionId, channel, chatType, externalKey)
        } catch (err) {
            log().warn?.('桥接员工单聊投喂失败', {
                fields: { channel, employeeId, error: err instanceof Error ? err.message : String(err) },
            })
        }
    }

    const handleInbound = async (channel: ImChannelId, payload: unknown): Promise<void> => {
        if (disposed) return
        const msg = payload as ImBridgeInboundMessage
        if (msg === null || typeof msg !== 'object') return
        if (typeof msg.chatId !== 'string' || typeof msg.fromUserId !== 'string') return
        // 群聊消息文本为空（仅媒体/表情）→ 跳过（媒体降级回发占位是 S25 后适配器的事）。
        const text = typeof msg.text === 'string' ? msg.text.trim() : ''
        const key = msg.chatType === 'group' ? msg.chatId : msg.fromUserId

        let binding
        try {
            binding = await store.getBinding(channel, key)
        } catch (err) {
            log().warn?.('桥接绑定查询失败', {
                fields: { channel, key, error: err instanceof Error ? err.message : String(err) },
            })
            return
        }
        const decision = routeImMessage(msg, binding, selfAccounts)
        switch (decision.kind) {
            case 'drop':
                return
            case 'guidance': {
                if (text === '') return
                void transport.send({ channel, chatType: decision.chatType, to: decision.externalKey, text: guidanceText(channel, decision.chatType) })
                return
            }
            case 'employee': {
                if (text === '') return
                // 外部真人自动注册 dasep 身份（审计/聊天室 userId 真源；显示名占位）。
                try {
                    await store.ensureUser(channel, msg.fromUserId, '外部用户')
                } catch {
                    // 注册失败不阻断消息投喂（身份在后续需要处再补）。
                }
                await routeToEmployee(channel, decision.employeeId, decision.externalKey, 'dm', text)
                return
            }
            case 'team': {
                if (text === '') return
                let user
                try {
                    user = await store.ensureUser(channel, msg.fromUserId, '外部用户')
                } catch (err) {
                    log().warn?.('外部身份注册失败（群聊消息丢弃）', {
                        fields: { channel, fromUserId: msg.fromUserId, error: err instanceof Error ? err.message : String(err) },
                    })
                    return
                }
                try {
                    await employee.teamChatSend({ teamId: decision.teamId, senderId: user.dasepUserId, senderName: user.name, content: text })
                } catch (err) {
                    log().warn?.('桥接团队聊天室投喂失败', {
                        fields: { channel, teamId: decision.teamId, error: err instanceof Error ? err.message : String(err) },
                    })
                }
                return
            }
        }
    }

    const sendReply = async (sessionId: string, text: string): Promise<boolean> => {
        if (disposed) return false
        try {
            const route = await store.getReplyRoute(sessionId)
            if (route === undefined || text.trim() === '') return false
            return await transport.send({
                channel: route.channel,
                chatType: route.chatType,
                to: route.externalKey,
                text: text.trim(),
            })
        } catch (err) {
            log().warn?.('桥接回复回发失败', {
                fields: { sessionId, error: err instanceof Error ? err.message : String(err) },
            })
            return false
        }
    }

    return {
        handleInbound,
        sendReply,
        refreshSelfAccounts,
        dispose: () => {
            disposed = true
        },
    }
}
