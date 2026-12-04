/**
 * useTeamChat —— 群聊聊天室状态 hook（S18，dasep-employee 模块内）。
 *
 * 纯状态管理：首屏加载最近消息（游标分页取更早）、发送追加、错误呈现。
 * 数据通过 transport 注入（模块/壳各自接自己的 RPC），组件不绑定任何渠道。
 *
 * ⚠️ 2026-10-30 修复「进入市场群聊聊天窗口页面一直闪动」：
 *   旧实现里 `load` 的依赖数组含 `loading`，而「切群聊重置」effect 的依赖含 `load` ——
 *   loading 一变 → load 换身份 → effect 重跑 → `setMessages([])` → 重新 load → loading 再变 …
 *   形成永不收敛的自我循环，表现为消息列表被反复清空/重填（页面一直闪）。
 *   现在：并发闸门全部走 ref（不进依赖），重置 effect 只认 `teamId`，通过 ref 取最新 load；
 *   同时 `transport` 身份抖动（父级每次渲染传新对象）也不会再触发重载。
 *   另：`messagesRef` 供 loadMore 取「当前最旧消息」而不把 messages 拉进依赖。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { getDefaultLogger, logCatch, type MessageModelRequest } from '@dasep-ai/common'
import type { MockUiDefinition } from '@dasep-ai/component'
import { useEmployeeComposerDraft } from '../composerDraft'
import type { TeamChatChainWire, TeamChatRunningWire, TeamTaskWire } from '../services/employee.rpc'
import type { TaskRefOption } from '../taskRef'

/** 群聊聊天消息（对齐 @dasep-ai/common ChatMessage）。 */
export interface TeamChatMessage {
    id: string
    teamId: string
    senderKind: 'employee' | 'human'
    senderId: string
    senderName: string
    content: string
    createdAt: number
    /**
     * 本批任务 id（2026-10-31）：`task_assign` 的派发播报消息带上这次派出的任务，
     * 群聊窗口据此渲染「本次任务拆分」卡片；普通消息为空数组/未定义。
     */
    taskIds?: string[]
    /**
     * 本轮模型请求摘要（2026-11-08「复制元数据」）：后端落库时从 DSH `assistant/message`
     * 定稿帧取实际 provider/model/usage/耗时，随消息行写 `model_json`。
     * 真人消息 / 系统回执 / 老库数据为 null（不是读员工配置里的静态模型字段）。
     */
    modelRequest?: MessageModelRequest | null
    /** MCP-UI 预埋字段：群聊消息目前落 SQLite 纯文本、无工具数据源，恒为 null 不渲染；
     *  后端补齐工具调用数据（写入 TeamChatMessageWire.mockUi）后，前端即直接亮起交互面板。 */
    mockUi?: MockUiDefinition | null
}

/** 聊天数据通道（由消费方注入：RPC / mock / 本地）。 */
export interface TeamChatTransport {
    /**
     * 首屏不传游标 = 最近消息；`before` = 消息 id 游标取更早；`after` = 消息 id 游标取更新
     * （增量轮询用，asc 时间线）。`before` 与 `after` 互斥，同时传时后端以 before 优先。
     */
    list(teamId: string, opts?: { before?: string; after?: string; limit?: number }): Promise<TeamChatMessage[]>
    send(input: { teamId: string; content: string }): Promise<TeamChatMessage>
    /**
     * 执行中追加（2026-10-30，可选）：查群聊当前运行中的员工（TTL 内最近一次投喂）。
     * 不实现 = 追加能力关闭（组件照常直发，不拦截）。
     */
    listRunning?(teamId: string): Promise<TeamChatRunningWire[]>
    /**
     * 群聊叫停（2026-11-06 方案 A·群聊③，可选）：打断运行中员工的当前轮。
     * 不实现 = 唤醒占位行不渲染「停止」按钮（停止能力关闭，其余不受影响）。
     */
    interrupt?(input: { teamId: string; employeeId?: string }): Promise<{ stopped: Array<{ employeeId: string; cancelledTurn: boolean }> }>
    /**
     * 执行中追加（可选）：把追加消息排队进目标员工的运行会话（session/prompt queue）。
     * `queued=false` = 目标已不在运行（组件回落常规发送路径）。
     */
    followup?(input: { teamId: string; content: string; targetEmployeeId: string }): Promise<{ queued: boolean }>
    /**
     * 手动转交（可选，2026-11-03 Router）：把「目标不可用」的那条消息交给团队 Lead 判定。
     * 不实现 = 不渲染转交按钮。
     */
    transfer?(input: { teamId: string; content: string }): Promise<{ transferred: boolean }>
    /** 待办队列视图（可选，2026-11-03）：员工忙时排队的 pending 明细。不实现 = 不出队列面板。 */
    queue?(teamId: string): Promise<Array<{ employeeId: string; employeeName: string; pending: number; items: Array<{ id: string; content: string; senderName: string; createdAt: number }> }>>
    /**
     * 任务状态（可选，2026-10-31）：消息带 `taskIds` 时按 id 批量取最新状态，
     * 用于渲染「本次任务拆分」卡片（与单聊同一套模板）。不实现 = 群聊不显示卡片。
     */
    taskStatus?(ids: string[]): Promise<TeamTaskWire[]>
    /**
     * 待确认派发（可选，2026-12-01）：按团队拉 `dispatchState='proposed'` 的任务。
     *
     * 群聊顶部据此渲染一条「待确认派发」；它与任务板**读写同一行 DB、走同一个
     * dispatchReview（revision CAS）**，所以两处状态天然同步 —— 不需要另造同步机制。
     * 不实现 = 群聊不显示这条（员工侧复用本组件时可关掉）。
     */
    pendingDispatch?(teamId: string): Promise<TeamTaskWire[]>
    /** # 历史任务（可选）：本群主/子任务；query 下推后端做标题/执行者预筛，输入框再做主子过滤。 */
    taskRefs?(teamId: string, query?: string): Promise<ReadonlyArray<TaskRefOption>>
    /** 批准 / 驳回待派发（可选）：与任务板同一个 RPC；reject 必须带 note。 */
    dispatchReview?(input: { id: string; expectedRevision: number; decision: 'approve' | 'reject'; note?: string }): Promise<{ started: boolean }>
    /**
     * 待确认派发里「建个人来干」（可选，2026-12-01）：按任务预填岗位建人、入群、改派并开工。
     *
     * 与批准/驳回同源（同一行 proposed + revision CAS），所以列表刷新即同步。
     * 不实现 = 待确认条只给「仍派给他 / 换人 / 驳回」。
     */
    dispatchCreateAssignee?(input: { id: string; expectedRevision: number }): Promise<{ employee: { id: string; name: string } }>
    /**
     * 多选删除（可选，2026-11-01）：批量删除聊天室消息（硬删行）。
     * 不实现 = 删除入口整体隐藏（员工侧复用本组件时可关闭删除能力）。
     */
    removeMessages?(teamId: string, ids: string[]): Promise<{ removed: number }>
    /**
     * 群聊推理链路（可选，2026-11-04）：按团队拉各成员群会话的镜像消息（投喂/回复）。
     * 不实现 = 链路 tab 只显示推理过程聚合（旧口径）。
     */
    chain?(teamId: string): Promise<TeamChatChainWire[]>
}

/** 当前发送者标识（员工 UUID 或 user:<uuid>）。 */
export interface TeamChatSender {
    kind: 'employee' | 'human'
    id: string
    name: string
}

const log = () => getDefaultLogger('dasep-employee.team-chat')

export const TEAM_CHAT_PAGE = 50

/**
 * 分页探针：每页多取 1 条。返回满 PAGE+1 条 ⇒ 这页之外**确实**还有更早消息；
 * 少一条 ⇒ 已经到顶。此前「有没有更多」全靠猜，按钮无条件常驻，点到底也只是空转。
 * 后端 `employee/teamChatList` 的 limit 上限 200，51 完全够用。
 */
const PROBE_LIMIT = TEAM_CHAT_PAGE + 1

/**
 * 增量轮询间隔（毫秒）。
 *
 * 为什么必须是轮询：群聊聊天室的写入方不止真人——员工 `team_chat_say`、任务完成播报、
 * 助理催办、容错闭环告警、Lead 意图回发，全都是**后端进程**往库里写。此前前端只在
 * 首屏拉一次，于是这些消息真人一条都看不到（必须手动切走再切回来），整条协作闭环在 UI
 * 上断掉。轮询是目前唯一不需要改 DSH 传输层就能补上的方案。
 *
 * 成本：一次 `SELECT ... WHERE team_id=? AND created_at>? ORDER BY created_at LIMIT 50`，
 * 命中 `(team_id, created_at)` 索引，SQLite 本地查询微秒级；页面隐藏时跳过（见下方）。
 */
export const TEAM_CHAT_POLL_MS = 3000

/**
 * 乐观（尚未被后端确认）消息 id 前缀。
 *
 * 2026-11-25：`teamChatSend` 后端路径会做路由判定 + 落板 + 投喂，秒级延迟；旧实现等它 resolve
 * 才把真人消息塞进时间线，界面先只看到员工「准备中…」，自己的话反而迟到。
 * 现在发送瞬间先插一条乐观行，等 RPC 回来再按真实消息替换/去重。
 * 这类 id **不能当增量轮询的 after 游标**（库里没有），pollMessages 要跳过。
 */
const OPTIMISTIC_ID_PREFIX = 'optimistic:'
const isOptimisticId = (id: string): boolean => id.startsWith(OPTIMISTIC_ID_PREFIX)

/**
 * 轮询比 send RPC 先回来时，真实消息会先被 poll 追加，而乐观行还在屏上。
 * 两条 id 不同（乐观 id 库里没有），按 id 去重挡不住 ⇒ 界面短暂出现两条。
 * 这里按「同一发送者 + 同一正文 + 时间接近」认领乐观行，保证只留真实行。
 */
const isSamePendingHumanMessage = (
    optimistic: TeamChatMessage,
    real: TeamChatMessage,
): boolean =>
    isOptimisticId(optimistic.id)
    && optimistic.senderKind === 'human'
    && real.senderKind === 'human'
    && optimistic.senderId === real.senderId
    && optimistic.content === real.content
    && Math.abs(optimistic.createdAt - real.createdAt) < 60_000

export function useTeamChat(
    teamId: string,
    sender: TeamChatSender,
    transport: TeamChatTransport,
) {
    const [messages, setMessages] = useState<TeamChatMessage[]>([])
    const [loading, setLoading] = useState(false)
    const [loadingMore, setLoadingMore] = useState(false)
    /** 是否还有更早消息（探针判定；false ⇒ 「加载更早」按钮不渲染）。 */
    const [hasMore, setHasMore] = useState(false)
    const [sending, setSending] = useState(false)
    const [error, setError] = useState<string | null>(null)
    /**
     * 输入框正文（2026-11-12 改口径）：**不再用组件内 state**，改走 `@dasep-ai/component` 的
     * composerDraft 桶（与主程序 Chat 页、员工单聊同一份实现）。组件 `TeamChat` 卸载 / 切页面
     * 回来时 useState 会被销毁，用户没发出去的正文就丢了；桶活在模块作用域，与挂载无关
     * （重启即丢，切页不丢 —— 与主程序口径一致）。
     *
     * 桶键与群聊附件同键 `team:<teamId>`：附件也在这份桶里（文本 / 引用 / 附件必须同桶）。
     * `setDraft` 保留 useState 的调用形态（值或更新函数），调用点不需要改。
     */
    const draftState = useEmployeeComposerDraft(`team:${teamId}`)
    const draft = draftState.text
    const setDraft = draftState.setText
    const bottomRef = useRef<HTMLDivElement | null>(null)

    /** 并发闸门（ref，不进依赖数组 —— 依赖数组里放 loading 会造成自我循环，见文件头注释）。 */
    const loadingRef = useRef(false)
    const loadingMoreRef = useRef(false)
    const sendingRef = useRef(false)
    /** 当前消息快照（loadMore 取游标用，避免把 messages 拉进依赖）。 */
    const messagesRef = useRef<TeamChatMessage[]>([])
    /** 本次 messages 变化来自「头部插入历史」→ 自动滚底跳过一次（否则视口被甩回底部）。 */
    const prependRef = useRef(false)
    /** 增量轮询并发闸门（同样走 ref，不进依赖数组）。 */
    const pollingRef = useRef(false)
    /**
     * 自动跟随（2026-11-08）：true = 用户贴底在看 → 新消息到达才自动滚底；
     * false = 用户向上翻历史 → 轮询追加的新消息**不得**把视口拽走。
     * 由组件侧 onScroll 写入（TeamChat），hook 只读；默认 true（进页即贴底）。
     */
    const followRef = useRef(true)

    /** 群聊当前运行中的员工（「执行中追加」数据源；transport 未实现 listRunning → 恒空 = 能力关闭）。 */
    const [running, setRunning] = useState<TeamChatRunningWire[]>([])
    const runningRef = useRef<TeamChatRunningWire[]>([])
    runningRef.current = running

    /** 拉一次运行中名单（失败静默 = 视为无人运行，追加能力自动退化为直发）。 */
    const refreshRunning = useCallback(() => {
        if (transport.listRunning === undefined) return
        transport.listRunning(teamId).then((rows) => setRunning(rows)).catch((err: unknown) => {
            logCatch(log(), { file: 'dasep-modules/dasep-employee/frontend/workspaces/employees/team-chat/useTeamChat.ts', fn: 'refreshRunning' }, err, { teamId })
            setRunning([])
        })
    }, [teamId, transport])

    /**
     * 增量轮询：拉「晚于当前最后一条」的新消息追加到时间线尾部。
     *
     * 后端写入方有 6 条路径（员工发言 / 任务完成播报 / SLA 催办 / 容错告警 / Lead 回发 /
     * 无 Lead 回执），没有这一下真人在页面上永远看不到它们的产出。
     * 失败静默 —— 轮询出错不该打断用户正在看的时间线，下轮自动重试。
     */
    const pollMessages = useCallback(async () => {
        if (pollingRef.current) return
        const cur = messagesRef.current
        // 首屏尚未加载（或已重置）→ 等 load()，避免用空游标重复拉首屏。
        if (cur.length === 0) return
        // 乐观行的 id 不在库里，不能当 after 游标；取最后一条**真实**消息。
        const lastReal = [...cur].reverse().find((m) => !isOptimisticId(m.id))
        if (lastReal === undefined) return
        const after = lastReal.id
        pollingRef.current = true
        try {
            const rows = await transport.list(teamId, { after, limit: TEAM_CHAT_PAGE })
            if (rows.length === 0) return
            setMessages((prev) => {
                // 按 id 去重：自己刚发的消息已由 send 追加，不该出现两次。
                const seen = new Set(prev.map((m) => m.id))
                const fresh = rows.filter((m) => !seen.has(m.id))
                if (fresh.length === 0) return prev
                // 轮询可能早于 send RPC 拿到刚落库的真人消息：此时乐观行还在，
                // 单靠 id 会放行第二条。先把被真实行认领的乐观行撤掉，再追加新行。
                const claimed = new Set<string>()
                for (const row of fresh) {
                    for (const old of prev) {
                        if (isSamePendingHumanMessage(old, row)) claimed.add(old.id)
                    }
                }
                const base = claimed.size === 0 ? prev : prev.filter((m) => !claimed.has(m.id))
                const now = new Set(base.map((m) => m.id))
                const add = fresh.filter((m) => !now.has(m.id))
                return add.length === 0 ? base : [...base, ...add]
            })
        } catch (err) {
            // 轮询失败仍「静默」于界面（下轮重试），但必须落日志 —— 不再吞掉异常。
            logCatch(log(), { file: 'dasep-modules/dasep-employee/frontend/workspaces/employees/team-chat/useTeamChat.ts', fn: 'pollMessages' }, err, { teamId, after })
        } finally {
            pollingRef.current = false
        }
    }, [teamId, transport])

    /**
     * 统一心跳：增量消息 + 运行中名单共用一个 timer（少一个 timer，二者都需要「最新状态」）。
     * 页面隐藏时跳过——后台标签页不该持续打本地库；切回来时由 visibilitychange 立即补一次。
     */
    useEffect(() => {
        const tick = () => {
            if (typeof document !== 'undefined' && document.hidden) return
            void pollMessages()
            refreshRunning()
        }
        tick()
        const timer = window.setInterval(tick, TEAM_CHAT_POLL_MS)
        const onVisible = () => {
            if (typeof document !== 'undefined' && !document.hidden) tick()
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        return () => {
            window.clearInterval(timer)
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
        }
    }, [pollMessages, refreshRunning])

    useEffect(() => {
        messagesRef.current = messages
    }, [messages])

    /** 首屏：最近 N 条（asc 时间线）；多取的第 51 条只作「还有更早」的探针，不显示。 */
    const load = useCallback(async () => {
        if (loadingRef.current) return
        loadingRef.current = true
        setLoading(true)
        setError(null)
        try {
            const rows = await transport.list(teamId, { limit: PROBE_LIMIT })
            setHasMore(rows.length > TEAM_CHAT_PAGE)
            setMessages(rows.slice(-TEAM_CHAT_PAGE))
            prependRef.current = false
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
        } finally {
            loadingRef.current = false
            setLoading(false)
        }
    }, [teamId, transport])

    /**
     * 游标分页：取早于当前最旧消息的更早消息（追加到头部）。
     * 返回本次插入条数（0 = 已到顶 / 失败），供 UI 决定是否补偿滚动位置。
     */
    const loadMore = useCallback(async (): Promise<number> => {
        const cur = messagesRef.current
        if (loadingMoreRef.current || cur.length === 0) return 0
        const before = cur[0]!.id
        loadingMoreRef.current = true
        setLoadingMore(true)
        setError(null)
        try {
            const rows = await transport.list(teamId, { before, limit: PROBE_LIMIT })
            setHasMore(rows.length > TEAM_CHAT_PAGE)
            const page = rows.slice(-TEAM_CHAT_PAGE)
            // 按 id 去重（2026-11-09）：游标行被删时后端退化为「最早一页」，
            // 该页可能与屏上已有的历史重叠，重复插入会撞 React key。
            // 计数走 messagesRef（同步快照）而不是 setState 回调里的闭包 ——
            // 返回值要立刻用于滚动位置补偿，不能等 React 渲染后再算。
            const seen = new Set(messagesRef.current.map((m) => m.id))
            const fresh = page.filter((m) => !seen.has(m.id))
            if (fresh.length > 0) {
                prependRef.current = true
                setMessages((prev) => {
                    const now = new Set(prev.map((m) => m.id))
                    const add = fresh.filter((m) => !now.has(m.id))
                    return add.length === 0 ? prev : [...add, ...prev]
                })
            }
            return fresh.length
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
            return 0
        } finally {
            loadingMoreRef.current = false
            setLoadingMore(false)
        }
    }, [teamId, transport])

    /**
     * 发送：先插乐观真人消息（零等待可见），RPC 回来再用真实消息替换。
     *
     * 2026-11-25：后端 `teamChatSend` 要做路由判定/落板/投喂，秒级延迟；旧实现等它 resolve
     * 才追加消息，于是群里先冒出员工「准备中…」，真人自己的话反而过一会才出现。
     * 乐观行同时让 TeamChat 的「最后一条真人消息」基准立刻前移，running 登记一到就能正确接管。
     * 发送失败撤掉乐观行（error 由 UI 呈现），轮询若先拿到真实消息则按 id 去重。
     */
    const send = useCallback(
        async (content: string) => {
            const text = content.trim()
            if (text === '' || sendingRef.current) return false
            sendingRef.current = true
            setSending(true)
            setError(null)
            const tempId = `${OPTIMISTIC_ID_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2)}`
            const optimistic: TeamChatMessage = {
                id: tempId,
                teamId,
                senderKind: sender.kind,
                senderId: sender.id,
                senderName: sender.name,
                content: text,
                createdAt: Date.now(),
            }
            setMessages((prev) => [...prev, optimistic])
            messagesRef.current = [...messagesRef.current, optimistic]
            try {
                const msg = await transport.send({ teamId, content: text })
                setMessages((prev) => {
                    const withoutTemp = prev.filter((m) => m.id !== tempId)
                    return withoutTemp.some((m) => m.id === msg.id) ? withoutTemp : [...withoutTemp, msg]
                })
                return true
            } catch (err) {
                setMessages((prev) => prev.filter((m) => m.id !== tempId))
                setError(err instanceof Error ? err.message : String(err))
                return false
            } finally {
                sendingRef.current = false
                setSending(false)
            }
        },
        [teamId, transport, sender.kind, sender.id, sender.name],
    )

    /**
     * 多选删除（2026-11-01）：批量删除本地时间线上的消息（后端同步硬删）。
     * transport 未实现删除通路 → 直接 no-op（UI 层据此隐藏删除入口）。
     * 返回 true = 后端删除成功（本地已同步过滤）；false = 失败（错误进 error，UI 保留选中态）。
     */
    const removeMessages = useCallback(
        async (ids: string[]) => {
            if (transport.removeMessages === undefined || ids.length === 0) return false
            try {
                await transport.removeMessages(teamId, ids)
                const gone = new Set(ids)
                setMessages((prev) => (prev.some((m) => gone.has(m.id)) ? prev.filter((m) => !gone.has(m.id)) : prev))
                setError(null)
                return true
            } catch (err) {
                setError(err instanceof Error ? err.message : String(err))
                return false
            }
        },
        [teamId, transport],
    )

    /** 最新 load 的引用：重置 effect 只认 teamId，靠它拿当前 transport 对应的 load。 */
    const loadRef = useRef(load)
    useEffect(() => {
        loadRef.current = load
    }, [load])

    /**
     * 上一次「已初始化过」的群聊 id（区分「换群聊」与「首次挂载 / 切页面回来重新挂载」）。
     *
     * 2026-11-27 根治（用户实报：群聊输入框写了草稿，切到别的页面再回来就被清空；单聊正常）：
     * 下面这个 effect 依赖 `[teamId]`，而 **React 首次挂载同样会执行一次** —— 切页面回来 =
     * TeamChat 重新挂载 = 跑一次 effect = 把 composerDraft 桶里的 `team:<teamId>` 写成 ''，
     * 草稿、引用、附件（同桶同键）就一起没了。单聊页没有这种「挂载即重置」的 effect，所以没事。
     */
    const initedTeamRef = useRef<string | null>(null)
    /** 切换群聊 → 重置并重载（只认 teamId，不允许因 transport/load 身份变化而重跑）。 */
    useEffect(() => {
        const switched = initedTeamRef.current !== null && initedTeamRef.current !== teamId
        initedTeamRef.current = teamId
        // 首次挂载 / 同群重新挂载：草稿桶必须原样保留，只补一次首屏加载。
        if (switched) {
            // 立即清快照（不等 messages state 落地）——否则切群聊瞬间的心跳可能拿旧群聊的
            // 最后一条 id 当游标去查新群聊（查不到不会出错，但语义含糊）。
            messagesRef.current = []
            setMessages([])
            setHasMore(false)
            prependRef.current = false
            // 注意：**不再 setDraft('')** —— 草稿桶按 `team:<teamId>` 分键，换群聊时旧草稿
            // 留在旧群自己的桶里（切回去还在），写空反而会把**新群已有草稿**清掉。
            setError(null)
            setRunning([])
        }
        void loadRef.current()
    }, [teamId])

    /**
     * 新消息到达 → 自动滚底（仅条数变化时，避免流式更新时抖动）。
     * ⚠️ 「加载更早」是头部插入，跳过这一次：否则视口被甩回底部，用户以为点击没生效。
     * 滚动位置由 TeamChat#onLoadMore 按高度差补回。
     * ⚠️ 2026-11-08 再补一道 followRef 闸门：轮询追加的新消息只在用户贴底时才滚底，
     *    向上翻历史时不拽走视口（此前无条件 scrollIntoView，翻历史会被甩回底部）。
     *    首屏/迟到内容（图片、字体）导致的后续高度增长由 TeamChat 的 ResizeObserver 兜底贴底。
     */
    useEffect(() => {
        if (prependRef.current) {
            prependRef.current = false
            return
        }
        if (!followRef.current) return
        const el = bottomRef.current
        if (el) el.scrollIntoView({ block: 'end' })
    }, [messages.length])

    return {
        messages,
        loading,
        loadingMore,
        /** 是否还有更早消息（探针判定；TeamChat 据此决定「加载更早」按钮是否渲染）。 */
        hasMore,
        sending,
        error,
        draft,
        setDraft,
        bottomRef,
        /** 自动跟随开关（TeamChat onScroll 写入；true=贴底才自动滚底）。 */
        followRef,
        load,
        loadMore,
        send,
        /** 多选删除（2026-11-01）：批量删除聊天室消息（transport 未实现 = no-op）。 */
        removeMessages,
        canRemoveMessages: transport.removeMessages !== undefined,
    /** 执行中追加（2026-10-30）：群聊当前运行中的员工 + 手动刷新（确认追加后同步）。 */
    running,
    refreshRunning,
    /**
     * 群聊叫停（2026-11-06 方案 A·群聊③）：打断运行中员工的当前轮并立即刷新运行名单。
     * transport 未实现 interrupt → no-op 返回 false（唤醒行不渲染停止按钮）。
     */
    stopRunning: async (employeeId?: string): Promise<boolean> => {
        if (transport.interrupt === undefined) return false
        try {
            await transport.interrupt({ teamId, employeeId })
            refreshRunning()
            return true
        } catch {
            return false
        }
    },
    canStopRunning: transport.interrupt !== undefined,
    }
}
