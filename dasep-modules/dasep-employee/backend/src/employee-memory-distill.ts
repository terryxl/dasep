/**
 * 长期记忆·自动蒸馏（2026-11-01）—— 把「一轮对话里值得跨会话记住的东西」蒸馏进状态 md。
 *
 * ## 与「零成本投影」的区别
 * `employee-state-projection.ts` 是**规则投影**：从任务板把结构化事实拼进 TEAM.md / SELF.md，
 * 零 token、可重现。本文件是**模型蒸馏**：把员工自然语言回复里「跨会话有价值」的持久信息
 * （决策 / 约定 / 用户偏好 / 团队规范 / 职责变化 / 学到的工具用法）抽出来，写进各状态 md 的
 * `## 自动蒸馏` 段。两者并存、互不覆盖——投影重写时保留蒸馏段，蒸馏段由模型独占写。
 *
 * ## 三个作用域（群 / 群员工 / 员工，全部实现）
 *  - 员工：`employees/<employeeId>/SELF.md`
 *  - 群：`teams/<teamId>/TEAM.md`
 *  - 群员工：`teams/<teamId>/<employeeId>.md`（该员工在此团队的上下文）
 * 作用域由会话维度（`chat` / `team` / `task`）推导；`task` 额外按任务所属团队补群 / 群员工。
 *
 * ## 触发（单一收口，best-effort）
 *  - `employee-assembly.ts` 的 `agent/assistant-stream` end 帧（员工一轮回复落定）→ `distillFromTurn`；
 *  - `employee-rpc.ts` 的 `employee/distillMemory`（手动 / 测试）→ `distillScopes`。
 *
 * ## 失败口径（与投影同）
 * 蒸馏是**增强项**（给人/模型读的状态摘要，不是真源）：LLM 未就绪 / 调用失败 / 写盘失败
 * 一律吞掉，绝不影响员工回复、任务完成等主流程。长期记忆开关（`long_term_memory=0`）直接跳过。
 */
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
// 2026-11-13：员工生效模型单一真源（员工设置 > 设置页主模型），后台 LLM 调用统一走它。
import { resolveEffectiveModel } from './domain/employee-model.ts'
import type {
    IEmployeeSessionStore,
    IEmployeeStore,
    ITeamStore,
    ITaskBoardStore,
} from './domain/index.ts'
import {
    distillEmployeeSelf,
    distillTeamMemberState,
    distillTeamState,
    readEmployeeSelf,
    readTeamMemberState,
    readTeamState,
    safeId,
} from './employee-state-store.ts'

const log = () => getDefaultLogger('dasep-employee.memory-distill')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-memory-distill.ts' }

/** LLM 调用面（由壳侧注入；未注入 → 蒸馏整体跳过）。 */
export type DistillLlm = (opts: {
    system: string
    prompt: string
    maxTokens?: number
    timeoutMs?: number
    /**
     * 显式指定模型（2026-11-03 群聊 Router L1 用）：壳侧 `generateText` 原生支持
     * provider/model 覆盖，不传则用其「模型与智能」默认。蒸馏 / 摘要不需要传。
     */
    provider?: string
    model?: string
}) => Promise<string>

/** 蒸馏所需依赖（store 在调用点已就绪）。 */
export interface MemoryDistillerDeps {
    distillLlm: DistillLlm
    employees: IEmployeeStore
    sessionStore: IEmployeeSessionStore
    teams: ITeamStore
    /** 任务板（可选）：task 维度会话按 `task.teamId` 推导群作用域。 */
    taskBoard?: Pick<ITaskBoardStore, 'get'>
    /**
     * P0-5 计费归集（可选）：每次蒸馏 LLM 调用成功后回调，由调用方落 `memory/distill`
     * 审计事件（复用既有 auditStore 通道；未注入 = 只蒸馏不记账，不影响蒸馏本身）。
     */
    onBilling?: (b: {
        employeeId: string
        teamId: string | null
        kind: 'distill-self' | 'distill-team' | 'distill-member'
        inputChars: number
        outputChars: number
    }) => void
}

/** 蒸馏作用域。 */
type DistillScope =
    | { kind: 'employee'; employeeId: string }
    | { kind: 'team'; teamId: string }
    | { kind: 'employee-team'; teamId: string; employeeId: string }

/** 壳侧注入的 LLM 实现（模块内通过本注册表取用，避免模块 import 壳源码）。 */
/**
 * ⚠️ 用 globalThis 而非模块级变量：模块的 assembly 由壳以**源码**加载、RPC 由模块**产物**
 * 加载，二者是不同的模块实例（不是同一份 `employee-memory-distill`）。模块级单例无法跨实例共享，
 * 故挂在 `globalThis` 上，保证自动触发（源码实例）与手动 RPC（产物实例）看到同一个 LLM 句柄。
 */
const DISTILL_LLM_KEY = Symbol.for('dasep-employee.distillLlm')

/** 壳侧（host/dasep-employee-assembly.ts）在 apply 时注入 LLM 实现。 */
export function registerDistillLlm(fn: DistillLlm | null): void {
    ;(globalThis as Record<symbol, unknown>)[DISTILL_LLM_KEY] = fn
}

/** 取壳侧注入的 LLM 实现；未注入返回 null。 */
export function getDistillLlm(): DistillLlm | null {
    const v = (globalThis as Record<symbol, unknown>)[DISTILL_LLM_KEY]
    return typeof v === 'function' ? (v as DistillLlm) : null
}

/**
 * 按「该员工的生效模型」包装 LLM 句柄（2026-11-13 用户定版口径）。
 *
 * 员工设置的模型是这个员工**所有操作**的默认模型（管家也是员工，同样适用）；只有员工
 * 没设置 / 值非法，才回落「设置 · 模型与智能」的主模型。后台链路（团队草案、长期记忆
 * 蒸馏等）过去一律用桥默认，导致「员工换了模型，后台仍打启动时那个不可用的慢模型」。
 *
 * 包装后每次调用自动带 provider/model；调用方**显式**传的 provider/model（例如群聊 Router
 * 的专用便宜模型）优先级更高，不被覆盖。解析不到模型 / LLM 未注入 → 原样返回，
 * 让桥默认或既有报错链路兜底，绝不因为「模型口径」把功能弄挂。
 */
export function distillLlmForEmployee(employeeModel: string): DistillLlm | null {
    const base = getDistillLlm()
    if (base === null) return null
    const ref = resolveEffectiveModel(employeeModel)
    if (ref === null) return base
    log().info('员工生效模型已解析', {
        where: `${WHERE.file}#distillLlmForEmployee`,
        fields: { source: ref.source, provider: ref.provider, model: ref.model },
    })
    return (opts) => base({
        ...opts,
        provider: opts.provider ?? ref.provider,
        model: opts.model ?? ref.model,
    })
}

/** 蒸馏系统提示词（真源）。导出供主程序 host 蒸馏插件按同口径估算 inputChars（P1-3 计费桥）。 */
export const DISTILL_SYSTEM = [
    '你是数字员工的长期记忆蒸馏器。',
    '你会收到：①该作用域已有的长期记忆蒸馏笔记；②最近一轮对话中员工的自然语言回复；③上下文（员工/团队）。',
    '请从中提取**跨会话有价值的持久信息**：达成的决策、约定、用户的偏好与习惯、团队规范、' +
        '员工职责/身份的变化、学到的工具或技能用法、需要长期记住的事实。',
    '**不要**记录一次性任务进度（那些由任务板维护，不属于长期记忆）；**不要**记录临时闲聊。',
    '把「已有笔记」与「本轮新信息」合并去重、冲突以新信息为准，输出更新后的笔记。',
    '**只输出 Markdown 无序列表**：每条一行、简洁中文、以「- 」开头；不要标题、不要解释、' +
        '不要任何代码围栏或包裹符号。如果本轮没有任何值得长期记住的新信息且已有笔记无需改动，就原样输出已有笔记。',
].join('\n')

/** 清洗模型返回的蒸馏笔记：去掉代码围栏 / 标题行，保留无序列表正文。 */
function cleanDistill(raw: string): string {
    let t = raw.trim()
    t = t.replace(/^```(?:markdown|md)?\s*/i, '').replace(/```\s*$/i, '')
    t = t
        .split('\n')
        .filter((l) => {
            const s = l.trim()
            return !/^#{1,6}\s/.test(s) && !/^[-*]\s*自动蒸馏\s*$/.test(s)
        })
        .join('\n')
        .trim()
    return t
}

/**
 * 蒸馏纯函数（P1-3 Step 3 抽出，供员工侧 distillOneScope 与主程序蒸馏插件共用）：
 * 「已有笔记 + 本轮回复」→ LLM 合并去重 → 清洗后的新笔记（仅无序列表）。
 *
 * 行为契约（员工侧行为逐字节不变的关键）：
 * - 回复 <40 字 → 返回 null（不值得一次模型调用）；
 * - 已有笔记空 → 以「（无）」占位；非空 → 截前 1200 字；
 * - 本轮回复截前 6000 字；LLM maxTokens=1024、timeoutMs=90_000；
 * - 模型输出经 cleanDistill 清洗，为空 → 返回 null（调用方不写盘）。
 * 本函数不 catch：异常冒泡给调用方（员工侧由 distillOneScope 吞掉，主程序侧 fail-open）。
 */
export interface RunDistillOpts {
    llm: DistillLlm
    /** 作用域人类可读标签（喂给模型做上下文）。 */
    scopeLabel: string
    /** 已有蒸馏笔记（可空串；内部按员工侧同口径截断）。 */
    existingNotes: string
    /** 本轮助手回复文本。 */
    replyText: string
    maxTokens?: number
    timeoutMs?: number
}

export async function runDistill(o: RunDistillOpts): Promise<string | null> {
    // 跳过无意义短回复（寒暄 / 单字确认等不值得一次模型调用）。
    if (o.replyText.trim().length < 40) return null
    const existingText = o.existingNotes.trim() === '' ? '（无）' : o.existingNotes.trim().slice(0, 1200)
    const prompt = [
        `【上下文】${o.scopeLabel}`,
        '',
        '【已有长期记忆蒸馏笔记】',
        existingText,
        '',
        '【本轮对话中员工回复】',
        o.replyText.trim().slice(0, 6000),
        '',
        '请输出更新后的长期记忆蒸馏笔记（仅无序列表）：',
    ].join('\n')
    const out = await o.llm({
        system: DISTILL_SYSTEM,
        prompt,
        maxTokens: o.maxTokens ?? 1024,
        timeoutMs: o.timeoutMs ?? 90_000,
    })
    const notes = cleanDistill(out)
    return notes === '' ? null : notes
}

/** 取某作用域已有的蒸馏笔记（用于喂给模型做合并）。 */
function readScopeNotes(scope: DistillScope): string {
    switch (scope.kind) {
        case 'employee':
            return readEmployeeSelf(scope.employeeId)
        case 'team':
            return readTeamState(scope.teamId)
        case 'employee-team':
            return readTeamMemberState(scope.teamId, scope.employeeId)
    }
}

/** 作用域的人类可读标签（喂给模型做上下文）。 */
function scopeLabel(scope: DistillScope, employeeName: string): string {
    switch (scope.kind) {
        case 'employee':
            return `员工「${employeeName}」的单聊长期记忆（跨团队）`
        case 'team':
            return `团队长期记忆（员工「${employeeName}」参与的群）`
        case 'employee-team':
            return `员工「${employeeName}」在某个团队中的长期记忆（其在该团队的职责/上下文）`
    }
}

/** 把蒸馏结果写入对应作用域的状态 md。 */
function writeScopeNotes(scope: DistillScope, notes: string): void {
    switch (scope.kind) {
        case 'employee':
            distillEmployeeSelf(scope.employeeId, notes)
            break
        case 'team':
            distillTeamState(scope.teamId, notes)
            break
        case 'employee-team':
            distillTeamMemberState(scope.teamId, scope.employeeId, notes)
            break
    }
}

/**
 * 蒸馏单个作用域（best-effort，任何失败静默跳过）。
 */
async function distillOneScope(
    d: MemoryDistillerDeps,
    scope: DistillScope,
    employeeId: string,
    employeeName: string,
    replyText: string,
): Promise<void> {
    try {
        // 跳过无意义短回复（寒暄 / 单字确认等不值得一次模型调用）。
        if (replyText.trim().length < 40) return
        const scopeId = scope.kind === 'employee' ? scope.employeeId : scope.teamId
        log().info('长期记忆蒸馏开始', {
            where: `${WHERE.file}#distillOneScope`,
            fields: { kind: scope.kind, scopeId, employeeName },
        })
        // P1-3 Step 3：蒸馏算法抽为 runDistill 纯函数（员工侧与主程序复用，行为逐字节不变）。
        const notes = await runDistill({
            llm: d.distillLlm,
            scopeLabel: scopeLabel(scope, employeeName),
            existingNotes: readScopeNotes(scope).trim(),
            replyText,
        })
        if (notes === null) return
        writeScopeNotes(scope, notes)
        // P0-5：计费归集（best-effort 回调；LLM 无 usage，按 system+prompt / notes 字符估算）。
        if (typeof d.onBilling === 'function') {
            const kind = scope.kind === 'employee' ? 'distill-self' : scope.kind === 'team' ? 'distill-team' : 'distill-member'
            d.onBilling({
                employeeId,
                teamId: scope.kind === 'employee' ? null : scope.teamId,
                kind,
                // 估算口径：提示词 ≈ system + 本轮回复（截断口径与 runDistill 一致）。
                inputChars: DISTILL_SYSTEM.length + Math.min(replyText.trim().length, 6000),
                outputChars: notes.length,
            })
        }
        log().info('长期记忆蒸馏已写入', {
            where: `${WHERE.file}#distillOneScope`,
            fields: { kind: scope.kind, scopeId, chars: notes.length, lines: notes.split('\n').filter((l) => l.trim() !== '').length },
        })
    } catch (err) {
        log().warn('长期记忆蒸馏失败（跳过本次）', {
            fields: { kind: scope.kind, error: String(err) },
        })
    }
}

/** 由会话维度推导本次要蒸馏的作用域集合（严格隔离：每类会话只写自己的作用域）。 */
/**
 * 蒸馏作用域的团队是否真实存在（2026-11-03）。
 *
 * 群会话的 `sessionKey` 就是 teamId、任务会话的 teamId 来自任务行，而团队删除时**不级联**
 * 这两处引用。不校验就会往 `teams/<已删团队>/TEAM.md` 写长期记忆 —— 幽灵目录，
 * 没人会读，还占磁盘，排查时还会被当成「记忆串群」。
 *
 * 查库失败 → 按「存在」放行（蒸馏是增强项，不能因抖动把记忆静默丢光）。
 */
async function teamExists(d: MemoryDistillerDeps, teamId: string, where: string): Promise<boolean> {
    try {
        const team = await d.teams.get(teamId)
        if (team === undefined) {
            log().warn('蒸馏作用域团队不存在（跳过，避免写进幽灵目录）', {
                where: `${WHERE.file}#${where}`,
                teamId,
            })
            return false
        }
        return true
    } catch (err) {
        log().warn('团队存在性校验失败（按存在放行，避免丢记忆）', {
            where: `${WHERE.file}#${where}`,
            teamId,
            error: err instanceof Error ? err.message : String(err),
        })
        return true
    }
}

async function resolveScopes(
    d: MemoryDistillerDeps,
    employeeId: string,
    chatKind: string,
    sessionKey: string,
): Promise<DistillScope[]> {
    if (chatKind === 'team' && safeId(sessionKey) !== '') {
        const teamId = sessionKey
        if (!(await teamExists(d, teamId, 'resolveScopes'))) return []
        return [
            { kind: 'team', teamId },
            { kind: 'employee-team', teamId, employeeId },
        ]
    }
    if (chatKind === 'task' && safeId(sessionKey) !== '') {
        // 任务必须有团队归属。拿不到团队（taskBoard 未注入 / 任务不存在 / teamId 非法）时
        // **什么都不蒸馏**——绝不能回落到员工个人 SELF.md（那会把群/任务上下文泄漏进单聊）。
        if (d.taskBoard === undefined) return []
        const task = await d.taskBoard.get(sessionKey).catch((err) => {
            log().warn('任务板查询失败（任务会话蒸馏跳过，避免回落 SELF.md 泄漏）', {
                where: `${WHERE.file}#resolveScopes`,
                sessionId: sessionKey,
                error: String(err),
            })
            return undefined
        })
        const teamId = task === undefined ? '' : safeId(task.teamId ?? '')
        if (teamId === '') return []
        if (!(await teamExists(d, teamId, 'resolveScopes'))) return []
        return [
            { kind: 'team', teamId },
            { kind: 'employee-team', teamId, employeeId },
        ]
    }
    // chat / test / 其它：只蒸馏员工个人长期记忆（SELF.md）。这是员工自己的单聊记忆，
    // 不携带任何群/任务上下文，符合「单聊与群完全隔离」。
    return [{ kind: 'employee', employeeId }]
}

/**
 * 一轮对话结束后自动蒸馏（由 `agent/assistant-stream` end 帧触发）。
 *
 * 流程：sessionId → 员工（停用/关长期记忆跳过）→ 推导作用域 → 逐作用域蒸馏写入。
 * 全链路 best-effort：任何一步失败都不抛、不阻断员工回复。
 */
export async function distillFromTurn(
    args: MemoryDistillerDeps & { sessionId: string; replyText: string },
): Promise<void> {
    const { sessionId, replyText, ...d } = args
    try {
        const sess = await d.sessionStore.getBySession(sessionId)
        if (sess === undefined) return
        const emp = await d.employees.get(sess.employeeId)
        if (emp === undefined) return
        // 长期记忆开关门控：员工关了长期记忆，系统却在后台记，属于「关了还偷偷记」（信任问题）。
        if (!emp.longTermMemory) {
            log().info('长期记忆蒸馏跳过（员工已关闭长期记忆）', {
                where: `${WHERE.file}#distillFromTurn`,
                fields: { employeeId: emp.id },
            })
            return
        }
        // 只 distill 活跃员工的会话；停用员工的旧回复不值得再记。
        if (emp.status !== 'active') {
            log().info('长期记忆蒸馏跳过（员工非活跃）', {
                where: `${WHERE.file}#distillFromTurn`,
                fields: { employeeId: emp.id },
            })
            return
        }
        // 2026-11-13：蒸馏是「这个员工的操作」→ 模型跟随员工设置，没设置才用主模型。
        const scoped: MemoryDistillerDeps = {
            ...d,
            distillLlm: distillLlmForEmployee(emp.model) ?? d.distillLlm,
        }
        const scopes = await resolveScopes(scoped, emp.id, sess.chatKind ?? 'chat', sess.sessionKey ?? '')
        for (const scope of scopes) {
            await distillOneScope(scoped, scope, emp.id, emp.name, replyText)
        }
    } catch (err) {
        log().warn('长期记忆蒸馏（turn）失败（跳过）', { fields: { sessionId, error: String(err) } })
    }
}

/**
 * 手动触发蒸馏（RPC / 测试用）：显式文本 + 作用域。
 *
 * 必填 employeeId 与 text；teamId 可选——给了就额外蒸馏群与群员工两个作用域。
 * 受长期记忆开关门控（关闭 → 抛错，让调用方知道）。
 */
export async function distillScopes(
    args: MemoryDistillerDeps & { employeeId: string; teamId?: string; text: string },
): Promise<string[]> {
    const { employeeId, teamId, text, ...d } = args
    const emp = await d.employees.get(employeeId)
    if (emp === undefined) throw new Error(`员工不存在: ${employeeId}`)
    if (!emp.longTermMemory) throw new Error(`员工「${emp.name}」已关闭长期记忆，不蒸馏`)
    const scopes: DistillScope[] = [{ kind: 'employee', employeeId }]
    const tid = safeId(teamId ?? '')
    if (tid !== '') {
        scopes.push({ kind: 'team', teamId: tid })
        scopes.push({ kind: 'employee-team', teamId: tid, employeeId })
    }
    // 2026-11-13：手动蒸馏也是「这个员工的操作」→ 模型跟随员工设置，没设置才用主模型。
    const scoped: MemoryDistillerDeps = {
        ...d,
        distillLlm: distillLlmForEmployee(emp.model) ?? d.distillLlm,
    }
    const written: string[] = []
    for (const scope of scopes) {
        const before = readScopeNotes(scope).trim()
        await distillOneScope(scoped, scope, employeeId, emp.name, text)
        // 写成功（笔记非空且发生了变化）才计入已处理作用域。
        const after = readScopeNotes(scope).trim()
        if (after !== '' && after !== before) written.push(scope.kind)
    }
    return written
}
