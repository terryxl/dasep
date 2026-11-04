/**
 * 群聊「推理链路」的 DSH 事件取数（2026-11-04）。
 *
 * 背景：群聊消息落 `dasep_chat_message`、员工上下文落 DSH 会话日志，两者不是一回事。
 * 早期链路 tab 读的是 `dasep_session_message` 镜像（只有投喂/少量回复），所以每轮只剩
 * 光秃秃一条「提问」，缺「请求底座 / 模型调用 / 模型回复 / 工具调用 / 工具结果」。
 *
 * 现在与单聊 `useChatSession#loadChain` 同源：`session/follow` 的开屏 snapshot 里带
 * **逐事件 records**（7 类事件齐全），交给共享纯函数 `buildChainFromRecords` 回放成
 * ChainEntry[]，直接喂同一个 `ChainLog`。好处：
 *  - 7 类条目全有、token/提示词重构口径与单聊完全一致；
 *  - 历史轮次也能补齐（DSH 日志是全量的，不需要等新轮次写镜像）；
 *  - 不改后端、不用重启 DSH；
 *  - 只读观察（vendor history.page 的注释同理，observeSession 不激活 Agent）——
 *    拿到首帧 snapshot 立刻关流，不会唤醒员工、不会常驻订阅。
 *
 * 会话 id 来自 `employee/teamChatChain`（严格 `chatKind==='team' && sessionKey===teamId`
 * 过滤），因此单聊/任务会话的事件不会混进群聊链路。
 */

import { buildChainFromRecords, createRpcClient, type ChainEntry } from '@dasep-ai/component'

/** 快照等待上限：DSH 忙/会话被删时不让链路 tab 一直转圈，失败回退镜像链。 */
const SNAPSHOT_TIMEOUT_MS = 8000

// createRpcClient 幂等（TeamPanel 也持有一份）；模块级单例避免每次切 tab 重建连接。
const host = createRpcClient()

/**
 * 拉一个群会话的完整调用链条目。
 * @returns 成功 = ChainEntry[]（可能为空数组：会话确实没有事件）；
 *          失败/超时 = undefined（调用方回退镜像链，不显示空白）。
 */
export function fetchTeamChainEntries(sessionId: string): Promise<ChainEntry[] | undefined> {
    return new Promise((resolve) => {
        let done = false
        let handle: { close(): void } | undefined
        let timer: ReturnType<typeof setTimeout> | undefined

        const finish = (entries?: ChainEntry[]): void => {
            if (done) return
            done = true
            if (timer !== undefined) clearTimeout(timer)
            // 首帧即关流：只要历史快照，不订阅后续增量（群聊链路是「打开 tab 时的一次快照」）。
            handle?.close()
            resolve(entries)
        }
        timer = setTimeout(() => finish(undefined), SNAPSHOT_TIMEOUT_MS)

        try {
            handle = host.follow(
                {
                    address: { kind: 'session', sessionId },
                    // 与单聊 useChatSession 开屏窗口完全同口径（官方 HISTORY_PAGE_OPTIONS）。
                    maxMessages: 500,
                    turnWindow: { minMessages: 50, minTurns: 2 },
                },
                {
                    onFrame: (frame) => {
                        if (frame.type !== 'snapshot') return
                        finish(buildChainFromRecords(frame.records))
                    },
                    onError: () => finish(undefined),
                    onEnd: () => finish(undefined),
                },
            )
            // 极端竞态：snapshot 在 follow 返回之前同步到达过（handle 尚未赋值）。
            if (done) handle.close()
        } catch {
            finish(undefined)
        }
    })
}
