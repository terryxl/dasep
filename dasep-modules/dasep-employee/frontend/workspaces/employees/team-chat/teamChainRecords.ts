/**
 * 群聊「推理链路」的 DSH 事件取数（2026-11-04；2026-11-08 补历史轮次准入）。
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
 *  - 只读观察（vendor history.page 的注释同理，observeSession 不激活 Agent）——
 *    拿到首帧 snapshot 立刻关流，不会唤醒员工、不会常驻订阅。
 *
 * 会话 id 来自 `employee/teamChatChain`。`team`（严格 sessionKey=teamId）与本群 `task`
 * 会话本来就只装群内投喂，全量回放；`history` 会话是老版本群里 @ 员工时用的员工单聊 /
 * 已清库任务会话，里面混着私聊轮次 —— 必须按本群消息锚点挑轮次，见 `selectAnchoredRecords`。
 */

import { buildChainFromRecords, createRpcClient, type ChainEntry } from '@dasep-ai/component'

/** 快照等待上限：DSH 忙/会话被删时不让链路 tab 一直转圈，失败回退镜像链。 */
const SNAPSHOT_TIMEOUT_MS = 8000
/**
 * 锚点时间窗：模型回复落库比 `assistant/message` 事件晚几秒（实测 0.5~6.2s）；
 * 5 分钟足够覆盖多 step 的一轮，又能把同一会话里几天前的私聊轮次排除掉。
 */
const ANCHOR_WINDOW_MS = 5 * 60 * 1000
/** 文本指纹长度：归一化后取前 N 字比对，规避正文截断 / 代码围栏清洗造成的尾部差异。 */
const FINGERPRINT_CHARS = 40

// createRpcClient 幂等（TeamPanel 也持有一份）；模块级单例避免每次切 tab 重建连接。
const host = createRpcClient()

/** 对齐 backend `TeamChatChainAnchor`：一条本群员工消息。 */
export interface TeamChatChainAnchor {
  at: number
  text: string
}

type ChainRecords = Parameters<typeof buildChainFromRecords>[0]

function asRec(v: unknown): Record<string, unknown> | null {
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}
function asNum(v: unknown): number | null {
    return typeof v === 'number' && Number.isFinite(v) ? v : null
}
function asStr(v: unknown): string | null {
    return typeof v === 'string' ? v : null
}

/** 归一化：去掉推理标记、代码围栏、全部空白，只留可比对的正文。 */
function normalize(s: string): string {
    return s
        .replace(/<\/?reasoning>/gi, '')
        .replace(/```[\s\S]*?```/g, '')
        .replace(/\s+/g, '')
}

interface ParsedRecord {
    raw: unknown
    seq: number
    time: number
    type: string
    turn: number | null
    texts: string[]
}

function parseRecords(records: ChainRecords): ParsedRecord[] {
    const out: ParsedRecord[] = []
    for (const raw of records) {
        const ev = asRec(asRec(raw)?.event)
        const data = asRec(ev?.data)
        const msg = asRec(data?.message)
        const contentValue = msg === null ? undefined : msg.content
        const content: unknown[] = Array.isArray(contentValue) ? contentValue : []
        const texts: string[] = []
        for (const c of content) {
            const t = asStr(asRec(c)?.text)
            if (t !== null && t !== '') texts.push(t)
        }
        out.push({
            raw,
            seq: asNum(ev?.seq) ?? -1,
            time: asNum(ev?.time) ?? 0,
            type: asStr(ev?.type) ?? '',
            turn: asNum(data?.turn),
            texts,
        })
    }
    return out
}

/**
 * 按本群消息锚点挑出「真正在本群产生过」的轮次，只回放这些轮次的原始事件。
 *
 * 判据是双重的（缺一不可）：
 *  - 文本：`assistant/message` 的 reasoning/text 归一化后包含某个锚点的前 40 字；
 *  - 时间：该事件时间与锚点落库时间差 ≤5 分钟。
 * 只靠文本会命中同一会话里几天前说过的同一句话（实测 11-02 与 11-04 的正文逐字相同）。
 *
 * 命中一个轮次后，保留「上一个 turn/end 之后 ~ 本 turn/end」之间的全部事件：
 * 投喂、系统提示、请求底座、工具、模型回复、终态都在这一区间里，且不夹带上一轮。
 * 没有任何命中 = 返回空数组（不是 undefined），调用方不会回退到可能含私聊的镜像链。
 */
function selectAnchoredRecords(records: ChainRecords, anchors: readonly TeamChatChainAnchor[]): ChainRecords {
    const parsed = parseRecords(records)
    const fingerprints = anchors
        .map((a) => ({ at: a.at, key: normalize(a.text).slice(0, FINGERPRINT_CHARS) }))
        .filter((a) => a.key.length >= 12)
    if (fingerprints.length === 0) return []

    const hitTurns = new Set<number>()
    const hitTimes: number[] = []
    for (const p of parsed) {
        if (p.type !== 'assistant/message' || p.texts.length === 0) continue
        const joined = normalize(p.texts.join('\n'))
        if (!fingerprints.some((a) => Math.abs(p.time - a.at) <= ANCHOR_WINDOW_MS && joined.includes(a.key))) continue
        // 定轮：优先事件自带 turn；缺失时往前找最近的 turn/start。
        let turn = p.turn
        if (turn === null) {
            turn = [...parsed].reverse().find((x) => x.type === 'turn/start' && x.seq < p.seq)?.turn ?? null
        }
        if (turn !== null) {
            hitTurns.add(turn)
            hitTimes.push(p.time)
        }
    }
    if (hitTurns.size === 0) return []

    const turnEnds = parsed.filter((p) => p.type === 'turn/end')
    const ranges: Array<{ from: number; to: number }> = []
    for (const turn of hitTurns) {
        const start = parsed.find((p) => p.type === 'turn/start' && p.turn === turn)
        const end = turnEnds.find((p) => p.turn === turn)
        const lastOfTurn = Math.max(-1, ...parsed.filter((p) => p.turn === turn).map((p) => p.seq))
        const to = end?.seq ?? lastOfTurn
        if (to < 0) continue
        const prevEnd = turnEnds.filter((p) => p.seq < (start?.seq ?? to)).pop()
        ranges.push({ from: prevEnd?.seq ?? -1, to })
    }
    if (ranges.length === 0) return []
    return parsed
        .filter((p) => ranges.some((r) => p.seq > r.from && p.seq <= r.to))
        // 同一个 seq 区间里可能夹着上一轮结束后写入的 seed / model-selection 事件
        // （实测 11-02 遗留事件紧挨着 11-04 的 turn/start）。再按事件时间剔一次，
        // 保证留在链路里的每一条都属于本群那一轮。time=0 = 无时间字段的元数据行，放行无害。
        .filter((p) => p.time === 0 || hitTimes.some((t) => Math.abs(p.time - t) <= ANCHOR_WINDOW_MS))
        .map((p) => p.raw) as unknown as ChainRecords
}

/**
 * 拉一个群会话的完整调用链条目。
 * @param anchors `chainKind='history'` 会话必传：本群该员工的消息锚点，用来剔除私聊轮次；
 *                team/task 会话不传（本来就是严格隔离的群会话，全量回放）。
 * @returns 成功 = ChainEntry[]（可能为空数组：该会话没有本群轮次）；
 *          失败/超时 = undefined（调用方回退镜像链，不显示空白）。
 */
export function fetchTeamChainEntries(
    sessionId: string,
    anchors?: readonly TeamChatChainAnchor[],
): Promise<ChainEntry[] | undefined> {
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
                        const records = frame.records
                        const selected = anchors !== undefined && anchors.length > 0
                            ? selectAnchoredRecords(records, anchors)
                            : records
                        finish(buildChainFromRecords(selected))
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
