/** 输入框里的历史任务引用：纯文本 token + 内存/本地登记表 + <quote data> 编码。 */
import { encodeQuotes, type QuoteRef } from '@dasep-ai/common'

export interface TaskRefOption {
    id: string
    title: string
    /** 父任务 id；null = 主任务（根）。 */
    parentTaskId: string | null
    assignerId: string | null
    assignerName: string
    assignerKind: 'human' | 'employee' | 'unknown'
    assigneeId: string | null
    assigneeName: string
    createdAt: number
    /**
     * 状态判定原始字段（2026-12-05，后端 employee/taskRefs 提供）：# 弹层显示状态标签用。
     * 全部可选 —— 旧缓存 / 老后端没这些字段时，taskRefPhase 会按「待认领」兜底，不影响引用编码。
     * 文案与口径统一走 task-status.ts，不在这里另造一套。
     */
    status?: 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'dead_letter'
    reviewState?: 'submitted' | 'accepted' | 'rejected' | null
    dispatchState?: 'proposed' | 'approved' | 'rejected' | null
    cancelledAt?: number | null
    askState?: 'waiting' | null
    blockedBy?: string[]
    ownerId?: string | null
}

/** 主子分组后的一行：主任务 + 它名下的子任务。 */
export interface TaskRefGroup {
    task: TaskRefOption
    children: TaskRefOption[]
}

/**
 * 把扁平任务列表按 parentTaskId 归成主子两级（与任务板 groupTasks 同口径：父优先，
 * 父不在当前集里则自成主任务，不丢行）。主任务按「自身/子任务里的最新时间」倒序，
 * 子任务按创建时间正序（创建先后）。
 */
export function groupTaskRefs(refs: readonly TaskRefOption[]): TaskRefGroup[] {
    const byId = new Map(refs.map((r) => [r.id, r]))
    const childrenOf = new Map<string, TaskRefOption[]>()
    const roots: TaskRefOption[] = []
    for (const r of refs) {
        const parent = r.parentTaskId === null ? undefined : byId.get(r.parentTaskId)
        if (parent === undefined) {
            roots.push(r)
        } else {
            const list = childrenOf.get(parent.id) ?? []
            list.push(r)
            childrenOf.set(parent.id, list)
        }
    }
    const groups: TaskRefGroup[] = roots.map((task) => ({
        task,
        children: (childrenOf.get(task.id) ?? []).slice().sort((a, b) => a.createdAt - b.createdAt),
    }))
    groups.sort((a, b) => {
        const aLatest = Math.max(a.task.createdAt, ...a.children.map((c) => c.createdAt))
        const bLatest = Math.max(b.task.createdAt, ...b.children.map((c) => c.createdAt))
        return bLatest - aLatest
    })
    return groups
}

/** 候选是否命中查询（标题 / 分配者 / 执行者任一包含）。 */
export function taskRefMatches(ref: TaskRefOption, q: string): boolean {
    if (q === '') return true
    return (
        ref.title.toLowerCase().includes(q) ||
        ref.assignerName.toLowerCase().includes(q) ||
        ref.assigneeName.toLowerCase().includes(q)
    )
}

/**
 * 按查询过滤分组：主任务命中、或其名下有子任务命中，整组保留；未命中的子任务剔掉。
 * 返回扁平的可见候选序列（主 + 展开的子），供键盘上下选择与渲染共用。
 */
export function filterTaskRefGroups(
    groups: readonly TaskRefGroup[],
    q: string,
    collapsedIds: ReadonlySet<string>,
): { groups: TaskRefGroup[]; flat: TaskRefOption[] } {
    const out: TaskRefGroup[] = []
    const flat: TaskRefOption[] = []
    for (const g of groups) {
        const rootHit = taskRefMatches(g.task, q)
        const children = g.children.filter((c) => taskRefMatches(c, q))
        if (!rootHit && children.length === 0) continue
        const keptChildren = rootHit ? g.children : children
        out.push({ task: g.task, children: keptChildren })
        flat.push(g.task)
        if (!collapsedIds.has(g.task.id)) flat.push(...keptChildren)
    }
    return { groups: out, flat }
}

export interface TaskRefData {
    kind: 'task-ref'
    taskId: string
    title: string
    assigner: string
    assignerId: string | null
    assignerKind: string
    assignee: string
    assigneeId: string | null
}

interface RegisteredTaskRef { token: string; data: TaskRefData }

const STORAGE_KEY = 'dasep.employee.composer.taskRefs.v1'
/**
 * 2026-12-03：键改成 **taskId**。
 * 旧版以展示 token 为键，标题截 120 字后同前缀 + 同分配/执行者的任务会互相覆盖，
 * 引用卡片看着选了两条，实际只认最后一条。
 */
const refs = new Map<string, RegisteredTaskRef>()
const pendingSends = new Map<string, string>()

export function setPendingTaskRefSend(employeeId: string, payload: string): void {
    pendingSends.set(employeeId, payload)
}
export function consumePendingTaskRefSend(employeeId: string): string | undefined {
    const payload = pendingSends.get(employeeId)
    pendingSends.delete(employeeId)
    return payload
}

function storage(): Storage | null {
    try { return window.localStorage } catch { return null }
}

function load(): void {
    if (refs.size > 0) return
    try {
        const raw = storage()?.getItem(STORAGE_KEY)
        if (raw === null || raw === undefined) return
        const arr = JSON.parse(raw) as unknown
        if (!Array.isArray(arr)) return
        for (const item of arr) {
            if (item === null || typeof item !== 'object') continue
            const v = item as Record<string, unknown>
            const data = (v.kind === 'task-ref' ? v : v.data) as Record<string, unknown>
            if (data?.kind !== 'task-ref' || typeof data.taskId !== 'string') continue
            const parsed: TaskRefData = {
                kind: 'task-ref', taskId: data.taskId,
                title: String(data.title ?? ''), assigner: String(data.assigner ?? ''),
                assignerId: typeof data.assignerId === 'string' ? data.assignerId : null,
                assignerKind: String(data.assignerKind ?? 'unknown'),
                assignee: String(data.assignee ?? ''),
                assigneeId: typeof data.assigneeId === 'string' ? data.assigneeId : null,
            }
            const token = typeof v.token === 'string' && v.token !== ''
                ? v.token
                : `#任务「${parsed.title.replace(/[\r\n]/g, ' ').slice(0, 120)}」·${parsed.assigner}→${parsed.assignee}`
            refs.set(parsed.taskId, { token, data: parsed })
        }
    } catch { /* 损坏缓存不影响普通输入 */ }
}

function persist(): void {
    try {
        storage()?.setItem(STORAGE_KEY, JSON.stringify([...refs.values()].slice(-300).map(({ token, data }) => ({ token, ...data }))))
    } catch { /* 隐私模式 / 配额不足：仅进程内有效 */ }
}

export function taskRefToken(task: TaskRefOption): string {
    const assigner = task.assignerName || '分配者未知'
    const assignee = task.assigneeName || '待认领'
    return `#任务「${task.title.replace(/[\r\n]/g, ' ').slice(0, 120)}」·${assigner}→${assignee}`
}

export function registerTaskRef(task: TaskRefOption): string {
    load()
    const token = taskRefToken(task)
    refs.set(task.id, {
        token,
        data: {
            kind: 'task-ref', taskId: task.id, title: task.title,
            assigner: task.assignerName, assignerId: task.assignerId, assignerKind: task.assignerKind,
            assignee: task.assigneeName, assigneeId: task.assigneeId,
        },
    })
    persist()
    return token
}

/** 当前已登记的全部标签文本（供弹层判定「这枚 # 已选过、别再弹」）。 */
export function registeredTaskRefTokens(): string[] {
    load()
    return [...refs.values()].map((r) => r.token).filter((t) => t !== '')
}

export interface TaskRefSpan { start: number; end: number; token: string; data: TaskRefData }

export function findTaskRefSpans(text: string): TaskRefSpan[] {
    load()
    const found: TaskRefSpan[] = []
    for (const { token, data } of refs.values()) {
        if (token === '') continue
        let from = 0
        while (from < text.length) {
            const at = text.indexOf(token, from)
            if (at < 0) break
            found.push({ start: at, end: at + token.length, token, data })
            from = at + token.length
        }
    }
    // 同起点时长的优先（token 互为前缀时别把长的吞掉），再按起点过滤重叠。
    return found
        .sort((a, b) => a.start - b.start || b.end - a.end)
        .filter((s, i, all) => i === 0 || s.start >= all[i - 1]!.end)
}

export function taskRefsInText(text: string): TaskRefData[] {
    return [...new Map(findTaskRefSpans(text).map((s) => [s.data.taskId, s.data])).values()]
}

/** 仅替换已登记 token；用户手打的 # 文本保持原样。 */
export function encodeTaskRefs(text: string): string {
    const spans = findTaskRefSpans(text)
    if (spans.length === 0) return text
    let body = text
    const quoted: QuoteRef[] = []
    for (const span of [...spans].reverse()) {
        body = body.slice(0, span.start) + body.slice(span.end)
    }
    for (const span of spans) {
        const d = span.data
        quoted.push({
            messageId: null, seq: null, role: 'user', from: 'external',
            sourceLabel: `历史任务 · ${d.title}`,
            text: `任务「${d.title}」\n分配者：${d.assigner}\n执行者：${d.assignee}\n任务 id：${d.taskId}`,
            data: d,
        })
    }
    return encodeQuotes(quoted, body)
}

export function stripTaskRefs(text: string): string {
    let out = text
    for (const span of [...findTaskRefSpans(text)].reverse()) out = out.slice(0, span.start) + out.slice(span.end)
    return out
}
