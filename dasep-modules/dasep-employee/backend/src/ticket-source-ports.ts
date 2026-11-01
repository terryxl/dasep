/**
 * 工单来源的装配层（第 7 步）：`ingest()` = 校验 → 位点闸门 → 进引擎 → 推水位。
 *
 * ## 顺序为什么是「先进库、后推水位」
 *
 * 中间有一步会失败（进程被杀、磁盘满、引擎抛错），两种顺序的后果不对称：
 *
 * - 先推水位、后进库：崩在中间 = **事件永久丢失**，而且水位已经越过它，重投也会被当陈旧拒掉。
 * - 先进库、后推水位：崩在中间 = 重投时 `Trigger.id` 命中已存行，返回 `duplicate`，无害。
 *
 * 所以这里选择「至少一次」：重复由确定性 id 吸收，绝不为了「恰好一次」冒丢事件的风险。
 *
 * ## 为什么 `filtered` 也推水位
 *
 * 被来源开关拦下的事件**也存进库了**（`Intake.receive` 会写 `filtered` 去向 + 拒绝原因），
 * 所以「重投一次」不可能得到不同结论：`receive` 见到同 id 直接返回 `duplicate`。
 * 把水位留住并不能换来「开关打开后自动补处理」，只会让后续事件反复撞同一段历史。
 * 真要补处理走引擎的 `reevaluate`（人从面板发起），不是靠重投。
 *
 * 只有**引擎抛错**（这条根本没落库）才不推水位 —— 那才是「没处理过」。
 *
 * ## 为什么 `evaluateDue()` 在这里调
 *
 * 不调的话，事件要等下一个 60 秒 tick 才被评估。人刚在群里 @ 完员工、或者告警刚进来，
 * 却要等一分钟才开始动 —— 体感就是「没反应」。上游把 `evaluateDue` 设计成显式的时钟推进，
 * 就是给这种「事件刚到」的时刻用的。
 */
import {
    buildTrigger,
    cursorIsAfter,
    cursorOf,
    decodeCursor,
    primaryThreadKey,
    sourceFamily,
    sourceIsCursored,
    type SourceEventInput,
    type TriggerRejectionCode,
} from './domain/ticket-source.ts'
import type { EngineForSources, ReceiveResult, Trigger } from './domain/ticket-core/index.ts'
import type { ITicketCursorStore } from './db/ticket-cursor-store.ts'

/** 摄取结论（调用方据此记日志 / 回执；`stale` 与 `rejected` 都不是异常）。 */
export type IngestStatus = 'stored' | 'duplicate' | 'filtered' | 'stale' | 'rejected' | 'failed'

export interface IngestResult {
    status: IngestStatus
    triggerId?: string
    /** 引擎的原始答复（`stored` / `duplicate` / `filtered`）。 */
    received?: ReceiveResult
    /** `rejected` 时是出错的字段名；其余是补充码（如 `behindCursor`）。 */
    reason?: TriggerRejectionCode | 'behindCursor' | 'engineFailed'
    message?: string
    /** 本次事件的位点值（排障用）。 */
    cursor?: string
    /** 位点是否真的前进了。 */
    advanced?: boolean
}

export interface TicketSourceAssembly {
    engine: Pick<EngineForSources, 'receive'> & { evaluateDue(): void }
    /** 位点仓储。缺省 = 不做位点闸门（实时流来源本来也不需要）。 */
    cursors?: ITicketCursorStore
    /**
     * 首连地板：**没有位点**时把它当水位。
     *
     * 第一次接某个 feed 时，对方可能把历史几千条全推过来。没有地板，这些会被逐条评估。
     * 值可以是任何可解析时间（`cursorOf` 会归一），也接受按家族配置（`webhook` 兜住 `webhook:xxx`）。
     */
    floors?: Readonly<Record<string, string>>
    /**
     * 位点作用域。缺省：需要位点的来源（webhook 家族）按**主话题**分桶，其余来源返回 undefined。
     *
     * 按话题分桶是必须的：一个 feed 里混着多条产线，若共用一个水位，
     * 3 号线推了一条新事件就把 5 号线还没到的旧事件全判成陈旧。
     */
    cursorScopeOf?: (trigger: Trigger) => string | undefined
    /**
     * 「这条事件是不是早就存过」的探针（`repo.triggers.get(id) !== undefined`）。
     *
     * 只用来**给结论起名**，不参与放行判断：闸门前移是水位，去重的真源永远是
     * `dasep_ticket_trigger` 的主键。少了它，feed 的正常重投会被报成 `stale`，
     * 运维分不清「对方在重投刚才那条」和「对方在灌三天前的积压」——这两件事的处理方式完全不同。
     */
    storedTrigger?: (triggerId: string) => boolean
    log?: (event: string, fields: Record<string, unknown>) => void
}

export interface TicketSources {
    ingest(input: SourceEventInput): IngestResult
    /** 批量摄取（`chatSourceEvents` 的返回值可以直接喂）。 */
    ingestAll(inputs: readonly SourceEventInput[]): IngestResult[]
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function createTicketSources(assembly: TicketSourceAssembly): TicketSources {
    const { engine, cursors } = assembly
    const floors = assembly.floors ?? {}
    const log = assembly.log ?? (() => {})
    const scopeOf =
        assembly.cursorScopeOf ??
        ((trigger: Trigger): string | undefined => (sourceIsCursored(trigger.source) ? primaryThreadKey(trigger) : undefined))

    /** 首连地板：先按精确 key，再按家族。 */
    const floorOf = (source: string): string | undefined => {
        const exact = floors[source] ?? floors[sourceFamily(source)]
        return exact === undefined ? undefined : cursorOf(exact)
    }

    const ingest = (input: SourceEventInput): IngestResult => {
        const built = buildTrigger(input)
        if (!built.ok) {
            // 拒绝要说清是哪一格：静默丢事件是这类接线里最难查的故障。
            log('来源事件被拒（字段不合法）', { source: input.source, eventId: input.eventId, code: built.code, message: built.message })
            return { status: 'rejected', reason: built.code, message: built.message }
        }
        const { trigger, cursor } = built
        const scopeKey = cursors === undefined ? undefined : scopeOf(trigger)

        if (cursors !== undefined && scopeKey !== undefined && scopeKey !== '') {
            const known = cursors.get(trigger.source, scopeKey)
            // 库里存着不可解析的位点（手工改过 / 早期版本）→ 当「没有位点」：
            // 否则一个坏值会把这条 feed 永久钉死在「陈旧」上，而且没有任何报错。
            const usable = known !== undefined && decodeCursor(known) !== undefined ? known : undefined
            if (known !== undefined && usable === undefined) {
                // 光「当没有」还不够：SQL 的单调守卫是字符串比较，坏值会永远挡住后续推进
                // （`'2026-…' > '坏值'` 为假）。必须把它从库里清掉，否则这条 feed 静默死掉。
                log('位点值不可解析，已清除（按无位点处理）', { source: trigger.source, scope: scopeKey, cursor: known })
                cursors.forget(trigger.source, scopeKey)
            }
            const watermark = usable ?? floorOf(trigger.source)
            if (watermark !== undefined && !cursorIsAfter(cursor, watermark)) {
                // 同一条重投 vs 旧积压：结论不同，处置也不同（前者正常，后者要查对方为什么在灌历史）。
                const already = assembly.storedTrigger?.(trigger.id) === true
                log(already ? '来源事件重复投递（已收过）' : '来源事件早于水位，按陈旧丢弃', {
                    source: trigger.source, scope: scopeKey, triggerId: trigger.id, cursor, watermark,
                })
                if (already) return { status: 'duplicate', triggerId: trigger.id, cursor, received: 'duplicate', advanced: false }
                return { status: 'stale', triggerId: trigger.id, cursor, reason: 'behindCursor', message: `水位 ${watermark}` }
            }
        }

        let received: ReceiveResult
        try {
            received = engine.receive(trigger)
        } catch (error) {
            // 引擎抛错（事务失败、约束冲突）：这条没进去，水位也不能动，否则就永久丢了。
            log('来源事件进引擎失败（水位未推进，可重投）', {
                source: trigger.source, triggerId: trigger.id, error: messageOf(error),
            })
            return { status: 'failed', triggerId: trigger.id, cursor, reason: 'engineFailed', message: messageOf(error) }
        }

        // 先 receive 后推水位：崩在中间只造成重放，而重放被确定性 id 吸收（见文件头）。
        let advanced = false
        if (cursors !== undefined && scopeKey !== undefined && scopeKey !== '') {
            try {
                advanced = cursors.advance(trigger.source, scopeKey, cursor, trigger.id)
            } catch (error) {
                // 推水位失败不影响这次事件的正确性（它已经进库了），下次重投会命中 duplicate。
                log('位点推进失败（事件已入库，重投会去重）', { source: trigger.source, scope: scopeKey, error: messageOf(error) })
            }
        }

        if (received === 'stored') {
            try {
                engine.evaluateDue()
            } catch (error) {
                log('事件已入库但立即评估失败（等下一个 tick）', { triggerId: trigger.id, error: messageOf(error) })
            }
        }
        if (received !== 'stored') {
            log('来源事件未入库（引擎结论）', { source: trigger.source, triggerId: trigger.id, received })
        }
        return { status: received, triggerId: trigger.id, cursor, advanced, received }
    }

    return {
        ingest,
        ingestAll(inputs) {
            return inputs.map((input) => ingest(input))
        },
    }
}
