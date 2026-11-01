/**
 * 工单 Assessor 的装配层（第 5 步）：`Assessor` 端口的实现。
 *
 * ## 它做的四件事（顺序不能换）
 *
 * ```
 * ① candidateDelivered(evalId)   候选已交给本地评估器 → 让 Eval 的截止时间开始计
 * ② pool()                       读员工候选池（唯一一次异步 I/O）
 * ③ assessCandidate(...)         纯判定：accept / ignore / ask
 * ④ decide(...)                  落 Decision（accept 还会建单派工）；ask 再补一条问人请求
 * ```
 *
 * ① 放在最前面不是形式：上游只在 `evaluation.delivered` 之后才算超时
 * （`evals.ts#due`）。不调它，一旦评估卡住（`pool()` 挂住、或 decide 抛错被吞），
 * 这个 Eval **永远不会过期**，话题会永久 active、每个 tick 空转。
 *
 * ## 三处「不能想当然」的地方
 *
 * 1. **`request` 必须同步返回**。引擎在 `atomic()` 里调它，await 会把事务拉长。
 *    异步部分自己跑，所有异常必须就地转成 `unavailable`（见 `fail`）。
 * 2. **observe 模式不能发 accept**。`Policy.admitsInferred` 在 `observe` 与 `off` 下都是 false，
 *    但两者的业务含义不同（观察 vs 关闭），所以审计里单独记 `mode`。
 *    判定出 accept 却发不出去时，落成 `ignore` + `audit.wouldAccept` —— 这正是
 *    「只记录本可接」的实现方式，不是失败。
 * 3. **owner 必须紧跟 decide 写**。第 4 步的执行器在**微任务**里读 `workerOf`，
 *    而 `decide` 是同步返回的 —— 所以 `setOwner` 一定早于派工出队。反过来
 *    （先派工后写 owner）工单会以「未指派员工」直接 failed，且不报错。
 */

import type { Assessor, Candidate, EngineForMainSession, Outcome, Policy, Ticket } from './domain/ticket-core/index.ts'
import {
    assessCandidate,
    DEFAULT_TICKET_RULES,
    stripMarks,
    type AssessTicketView,
    type AssessTriggerView,
    type AssessVerdict,
    type AssessorOptions,
    type CandidateScore,
    type RankFn,
    type TicketRule,
} from './domain/ticket-assessor.ts'
import type { MatchCandidate } from './matching.js'

/** 工单归属员工的读写（第 4 步 `TicketOwnerStore`，实现见 `db/ticket-sql-repo.ts`）。 */
export interface TicketOwnerWriter {
    setOwner(ticketId: string, employeeId: string): void
}

/**
 * 问人请求：**工单还没建**，问人「这事要不要做 / 该谁做」。
 *
 * 不要与 `Ticket.attention` 混：那个是工单已建、员工干活时问人，由 Report 携带。
 * 这一条没有 ticketId —— 因为它的全部意义就是「不建单也要问」。
 * 第 6 步把它接到 IM 与审批中心；人的答复作为**新 Trigger**（explicit）喂回引擎。
 */
export interface TicketAskRequest {
    threadKey: string
    /** 触发这条问询的事件（人的答复会另起一条 Trigger，不复用这条）。 */
    triggerId: string
    source: string
    question: string
    /** 供人选择的员工（歧义时有值；「没人可派」时为空）。 */
    candidates: readonly CandidateScore[]
    at: string
    audit: Record<string, unknown>
}

/** 问人出口（第 6 步实现；本步默认只写日志）。 */
export interface TicketAskPort {
    ask(request: TicketAskRequest): void | Promise<void>
}

export interface TicketAssessorLog {
    (event: string, fields: Record<string, unknown>): void
}

export interface TicketAssessorAssembly {
    /** 引擎的窄接口：判定只允许「落 Decision」与「登记候选已投递」。 */
    engine: Pick<EngineForMainSession, 'decide' | 'candidateDelivered'>
    /** 候选池（`buildCandidatePool`：已按在职过滤）。**每次评估现读**，员工在岗变化即刻生效。 */
    pool: () => Promise<readonly MatchCandidate[]>
    /**
     * 与 Engine 共用**同一个** Policy provider。
     *
     * 不能在这里另建一个 Policy：引擎在 `decide` 里会再比一次 `policyVersion`，
     * 两个快照版本不一致会把 Eval 判成 `policyChanged` 重排队（每次评估都重排 = 死循环）。
     */
    policy: () => Pick<Policy, 'admitsInferred' | 'version'>
    /** 现读接单模式，仅用于审计区分 `observe`（本可接）与 `off`（不接）。 */
    acceptMode?: () => 'off' | 'observe' | 'auto'
    ask?: TicketAskPort
    owners?: TicketOwnerWriter
    rules?: readonly TicketRule[]
    options?: Partial<AssessorOptions>
    /**
     * 「完全没命中」时的分数基线（按**当前**权重与负载基准算：`weights.load + weights.success × 0.5`）。
     *
     * 存在的理由：打分模型的量纲随 `employeeModule.match` 的权重改变，把 `minScore` 写死成常数，
     * 一改权重门槛就失真（某一组权重下会把「完全无关的人」也接进来）。缺省 0.25（默认权重的基线）。
     */
    baseline?: () => number
    /** 高于基线多少才算「实质命中」（默认 0.05）。 */
    minGain?: number
    /** 打分（装配层绑模块设置里的权重与负载基准）。 */
    rank: RankFn
    now?: () => string
    log?: TicketAssessorLog
}

/** 装配结果：`assessor` 交给引擎；`settle()` 只给测试与优雅退出用（生产别 await）。 */
export interface TicketAssessor {
    assessor: Assessor
    /** 等当前所有在途评估结束。 */
    settle(): Promise<void>
}

/** 从 core `Trigger` 取 DASEP 扩展的点名目标（IM Source 写 `meta.employeeId`）。 */
function targetEmployeeOf(meta: Record<string, unknown> | undefined): string | undefined {
    const raw = meta?.employeeId ?? meta?.targetEmployeeId
    return typeof raw === 'string' && raw !== '' ? raw : undefined
}

/** core `Trigger` → 判定视图。 */
function toTriggerView(trigger: Candidate['triggers'][number]): AssessTriggerView {
    return {
        id: trigger.id,
        source: trigger.source,
        text: trigger.text,
        human: trigger.human,
        ...(trigger.addressed === undefined ? {} : { addressed: trigger.addressed }),
        at: trigger.at,
        targetEmployeeId: targetEmployeeOf(trigger.meta),
    }
}

/** core `Ticket` → 判定视图（只用 title + 是否开启）。 */
function toTicketView(ticket: Ticket): AssessTicketView {
    return { id: ticket.id, title: ticket.title, open: ticket.ended === undefined }
}

/**
 * 组装一个可直接交给引擎的 Assessor。
 *
 * 只在这个函数里持有可变状态（在途任务集合、日志），判定本身全部在纯函数里 ——
 * 所以「为什么这条被判成 ask」永远可以离线复现（同样的输入必然同样的结论）。
 */
export function createTicketAssessor(input: TicketAssessorAssembly): TicketAssessor {
    const log = input.log ?? (() => {})
    const now = input.now ?? (() => new Date().toISOString())
    const inFlight = new Set<Promise<void>>()
    const rules = input.rules ?? DEFAULT_TICKET_RULES

    /**
     * 结论落库：accept / ignore / unavailable 都走这里。
     *
     * `employeeId` 单独传而不塞进 `outcome`：core 的 `AssessmentOutcome` 是吸附来的、零改动，
     * 往里加字段等于改上游（升级时会冲突）。归属员工本来就是 DASEP 的扩展概念（单独一列）。
     */
    const decide = (triggerId: string, outcome: Outcome, employeeId?: string): void => {
        try {
            const decision = input.engine.decide(triggerId, outcome)
            log('工单判定已落库', {
                where: 'dasep-employee/ticket-assessor#decide',
                fields: { triggerId, kind: decision.kind, ticketId: decision.ticketId ?? null, strength: decision.strength },
            })
            // owner 必须紧跟 decide：执行器在微任务里读它，晚一步工单就「未指派员工」直接 failed。
            if (outcome.kind === 'accept' && decision.ticketId !== undefined && employeeId !== undefined) {
                try {
                    input.owners?.setOwner(decision.ticketId, employeeId)
                } catch (error) {
                    log('工单归属员工写入失败（工单会以未指派失败，可人工补派）', {
                        where: 'dasep-employee/ticket-assessor#decide',
                        fields: { ticketId: decision.ticketId, employeeId, error: messageOf(error) },
                    })
                }
            }
        } catch (error) {
            log('工单判定落库失败', {
                where: 'dasep-employee/ticket-assessor#decide',
                fields: { triggerId, kind: outcome.kind, error: messageOf(error) },
            })
        }
    }

    /** 兜底：评估本身出错 → 记 unavailable（上游会重排队两次，之后落成「待处理问题」让人看见）。 */
    const fail = (candidate: Candidate, triggerId: string | undefined, error: unknown): void => {
        const reason = messageOf(error)
        if (triggerId === undefined) {
            // 连 trigger 都没有（空候选）：只能登记投递，让超时机制接管，绝不静默丢。
            log('评估失败且候选无事件，交由超时兜底', { evalId: candidate.evalId, error: reason })
            settleByTimeout(candidate)
            return
        }
        decide(triggerId, { evalId: candidate.evalId, kind: 'unavailable', reason: { code: 'assessFailed', values: { error: reason } } })
    }

    /** 最后一次兜底：只登记「候选已投递」，让 `evaluateDue` 的截止时间生效。 */
    const settleByTimeout = (candidate: Candidate): void => {
        try {
            input.engine.candidateDelivered(candidate.evalId)
        } catch (error) {
            log('登记候选投递失败（该 Eval 可能永不超时）', { evalId: candidate.evalId, error: messageOf(error) })
        }
    }

    const run = async (candidate: Candidate): Promise<void> => {
        const primary = candidate.thread.evaluating?.primary ?? candidate.triggers.at(-1)?.id
        // ① 先登记投递：之后无论卡在哪一步，Eval 都有截止时间。
        settleByTimeout(candidate)
        if (primary === undefined) {
            log('候选没有事件，跳过判定', { evalId: candidate.evalId, threadKey: candidate.thread.key })
            return
        }
        let pool: readonly MatchCandidate[]
        try {
            pool = await input.pool()
        } catch (error) {
            fail(candidate, primary, error)
            return
        }
        const verdict = assessCandidate({
            threadKey: candidate.thread.key,
            strength: candidate.strength,
            triggers: candidate.triggers.map(toTriggerView),
            tickets: candidate.tickets.map(toTicketView),
            pool,
            rank: input.rank,
            rules,
            // 门槛跟着权重走：显式给了 minScore 的调用方优先（测试与特例用）。
            options: { minScore: (input.baseline?.() ?? 0.25) + (input.minGain ?? 0.05), ...input.options },
        })
        apply(candidate, primary, verdict, pool.length)
    }

    /** 判定 → 引擎结论（含 observe/off 的翻译与 ask 的先后顺序）。 */
    const apply = (candidate: Candidate, triggerId: string, verdict: AssessVerdict, poolSize: number): void => {
        const base = auditOf(candidate, verdict, poolSize)
        if (verdict.kind === 'ignore') {
            log('工单判定：忽略', { threadKey: candidate.thread.key, code: verdict.code, ticketId: verdict.ticketId ?? null })
            decide(triggerId, { evalId: candidate.evalId, kind: 'ignore', reason: verdict.reason, audit: base })
            return
        }
        if (verdict.kind === 'ask') {
            log('工单判定：问人', { threadKey: candidate.thread.key, code: verdict.code, candidates: verdict.candidates.length })
            // 顺序：先落 Decision（这条事件本地已处理完）再问人。
            // 反过来「先问人后落库」的话，落库失败会让人看到问题、而输入还在队列里等着重复问。
            decide(triggerId, {
                evalId: candidate.evalId,
                kind: 'ignore',
                reason: { code: 'askedHuman', values: { code: verdict.code, question: verdict.question } },
                audit: { ...base, asked: true, question: verdict.question },
            })
            ask({ candidate, triggerId, verdict, audit: base })
            return
        }
        // accept：inferred 还要过接单模式；explicit 不看（人已决定）。
        const admitted = candidate.strength === 'explicit' || input.policy().admitsInferred(verdict.rules)
        if (!admitted) {
            const mode = input.acceptMode?.() ?? 'observe'
            log('工单判定：本可接但接单模式不允许', { threadKey: candidate.thread.key, mode, employeeId: verdict.employeeId })
            decide(triggerId, {
                evalId: candidate.evalId,
                kind: 'ignore',
                reason: { code: mode === 'off' ? 'acceptOff' : 'observed', values: { text: `${verdict.employeeName}（${verdict.score}）` } },
                audit: { ...base, wouldAccept: true, mode },
            })
            return
        }
        log('工单判定：接单', {
            threadKey: candidate.thread.key,
            employeeId: verdict.employeeId,
            score: verdict.score,
            rules: verdict.rules,
            byMention: verdict.byMention,
        })
        decide(triggerId, {
            evalId: candidate.evalId,
            kind: 'accept',
            title: verdict.title,
            scope: verdict.scope,
            reason: verdict.reason,
            ...(verdict.rules.length > 0 ? { rules: verdict.rules } : {}),
            audit: base,
        }, verdict.employeeId)
    }

    /** 问人出口：失败不影响 Decision（本地已落 ignore），但要留证据给第 6 步的 Outbox 重试。 */
    const ask = (context: { candidate: Candidate; triggerId: string; verdict: Extract<AssessVerdict, { kind: 'ask' }>; audit: Record<string, unknown> }): void => {
        const primary = context.candidate.triggers.find((item) => item.id === context.triggerId) ?? context.candidate.triggers[0]
        const request: TicketAskRequest = {
            threadKey: context.candidate.thread.key,
            triggerId: context.triggerId,
            source: primary?.source ?? context.candidate.thread.ref.source,
            question: context.verdict.question,
            candidates: context.verdict.candidates,
            at: now(),
            audit: context.audit,
        }
        if (input.ask === undefined) {
            log('问人请求没有出口（第 6 步接 Outbox 前只落审计）', {
                threadKey: request.threadKey,
                question: request.question,
                candidates: request.candidates.map((item) => item.name),
            })
            return
        }
        try {
            const result = input.ask.ask(request)
            if (result instanceof Promise) {
                result.catch((error: unknown) => {
                    log('问人请求发送失败', { threadKey: request.threadKey, error: messageOf(error) })
                })
            }
        } catch (error) {
            log('问人请求发送失败', { threadKey: request.threadKey, error: messageOf(error) })
        }
    }

    const assessor: Assessor = {
        request(candidate) {
            // 同步返回是硬约束（引擎在 atomic 里调）；异步部分自己兜住全部异常。
            const task = run(candidate)
                .catch((error: unknown) => {
                    fail(candidate, candidate.thread.evaluating?.primary ?? candidate.triggers.at(-1)?.id, error)
                })
                .finally(() => {
                    inFlight.delete(task)
                })
            inFlight.add(task)
        },
    }

    return {
        assessor,
        async settle() {
            while (inFlight.size > 0) await Promise.all([...inFlight])
        },
    }
}

/** 审计载荷（进 `Decision.audit`）：判定依据、分数、候选，全部可离线复现。 */
function auditOf(candidate: Candidate, verdict: AssessVerdict, poolSize: number): Record<string, unknown> {
    const goal = candidate.triggers.map((trigger) => stripMarks(trigger.text)).join('\n').slice(0, 200)
    const base: Record<string, unknown> = {
        stage: 'ticket-assessor',
        strength: candidate.strength,
        threadKey: candidate.thread.key,
        policyVersion: candidate.policyVersion,
        poolSize,
        goal,
    }
    if (verdict.kind === 'accept') {
        return {
            ...base,
            code: verdict.byMention ? 'mentioned' : 'ruleMatched',
            employeeId: verdict.employeeId,
            employeeName: verdict.employeeName,
            score: verdict.score,
            rules: verdict.rules,
            byMention: verdict.byMention,
        }
    }
    if (verdict.kind === 'ask') {
        return {
            ...base,
            code: verdict.code,
            candidates: verdict.candidates.map((item) => ({ id: item.id, name: item.name, score: item.score })),
        }
    }
    return { ...base, code: verdict.code, ...(verdict.ticketId === undefined ? {} : { duplicateOf: verdict.ticketId }) }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
