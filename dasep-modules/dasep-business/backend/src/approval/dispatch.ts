/**
 * 模块审核接收处理器 —— `businessDispatchHandler`（dasep-business / backend / approval）。
 *
 * 把原桌面 `host/dasep-mock-connector.ts#passWriteGate` 的「判定 + 建单」逻辑整体重构为
 * **返回裁决**（`ApprovalDispatchResult`），供模块审核注册表 `dispatchForTool` 调用：
 *
 * ★ **部署形态不再改变判定**（2026-11-19）：
 * - 以前本地（local，缺省）是「写工具整条判定直接放行」—— 页面按钮与对话窗口两条路待遇不同；
 * - 现在两种形态走**同一条** 授权 → 策略 → 建单 链路（`judgeTableWrite` + `decideToolExecution`），
 *   差异只在执行侧（local 由 `executeLocal` 落地，SaaS 由云端执行器）。
 *
 * 分支：
 * - 非写工具（list/export / 业务只读 capability）⇒ `{ ok:true, verdict:'allow' }`；
 * - `unauthorized` ⇒ `{ ok:false, verdict:'block', reason:'[unauthorized] …' }`；
 * - `block`      ⇒ `{ ok:false, verdict:'block', reason:'[blocked] …' }`；
 * - `pass`        ⇒ `{ ok:true, verdict:'allow' }`（直接执行）；
 * - `approve`     ⇒ 预演（update 才预演）/ diff / 幂等键（只用稳定入参）/ C3d 短路
 *   （findLive + markConsumed 命中即放行）/ createApprovalTask + store.insert
 *   ⇒ `{ ok:true, verdict:'approve-required', taskId, ticketCode, reason:<完整用户文案> }`。
 *
 * store 取 `getApprovalCenter()?.store`；未就绪 ⇒ 抛 `[approval_unavailable]`（fail-closed）。
 * 建单身份（tenantId/userId/departmentId）取**判定结果里那一份策略**（`decision.policy`）。
 *
 * @module backend/src/approval/dispatch
 */

import { appendApprovalAudit, buildApprovalIdempotencyKey, buildArgsSummary, createApprovalTask, getDataRoot, getDefaultLogger, logCatch, type ApprovalDispatchInput, type ApprovalDispatchResult, BUSINESS_TABLE_CREATE_TOOL, BUSINESS_TABLE_DELETE_TOOL, BUSINESS_TABLE_EXPORT_TOOL, BUSINESS_TABLE_LIST_TOOL, BUSINESS_TABLE_UPDATE_TOOL } from '@dasep-ai/common'
import { getApprovalCenter, isSaasDeployment } from '@dasep-ai/core'
import { getForgeDb, toServerName } from '../openapi-forge/connector.ts'
import { BusinessSystemStore } from '../openapi-forge/schema.ts'
import { describeRow, judgeTableWrite, previewUpdate, resolveWriteSubjectOfToolId } from '../table-query.ts'

/** 日志定位。 */
/**
 * 判断「单据里存的入参」与「本次要落的稳定入参」内容是否一致。
 *
 * 只比**稳定入参**那几项（表 / id / body / patch / 原因），不比 `changes`
 * （它含 `before` 值，随数据变，不代表用户改了内容）。用于区分
 * 「用户又改了一次（要覆盖）」与「同一份内容重复保存（复用待审单）」。
 */
function sameContentAs(stored: unknown, next: Record<string, unknown>): boolean {
    if (typeof stored !== 'object' || stored === null) return false
    const s = stored as Record<string, unknown>
    const pick = (o: Record<string, unknown>) => ({
        table: o.table,
        id: o.id,
        body: o.body,
        patch: o.patch,
        reason: o.reason,
    })
    return JSON.stringify(pick(s)) === JSON.stringify(pick(next))
}

const WHERE = { file: 'dasep-modules/dasep-business/backend/src/approval/dispatch.ts' }
/** 审批链路的固定日志 scope（拒绝留痕、覆盖待审单等关键节点都用它）。 */
const log = () => getDefaultLogger('dasep-business-approval')

/**
 * 拒绝留痕：交给 `dasep-common` 的 {@link appendApprovalAudit}（结构化 JSONL + 按大小轮转），
 * 这里再补一行**标准日志**（走既有的 `getDefaultLogger`，便于在 app.log 里按 scope 追）。
 *
 * 用户 2026-11-23 口径：「直接拒绝不建单，但要能回答**谁在什么时候被拒了什么**」；
 * 另要求"关键节点 / 异常捕捉都落日志文件，直接调用现在已有的日志写逻辑"。
 *
 * 为什么不用审批单：`block` 的语义就是"不该进人工队列"——建单会让人以为还有机会批。
 * 失败**绝不**影响裁决（审计挂了也不能把一次拒绝变成 500）。
 */
function appendDecisionAudit(entry: {
    decision: 'block' | 'unauthorized' | 'judge-error'
    toolId: string
    table: string
    op: string
    targetId: string
    reason: string
    ruleId?: string
    userId?: string
}): void {
    const mode = isSaasDeployment() ? 'saas' : 'local'
    appendApprovalAudit({
        t: new Date().toISOString(),
        kind: 'write-decision',
        decision: entry.decision,
        toolId: entry.toolId,
        table: entry.table,
        op: entry.op,
        ...(entry.targetId === '' ? {} : { id: entry.targetId }),
        ...(entry.ruleId === undefined || entry.ruleId === '' ? {} : { ruleId: entry.ruleId }),
        ...(entry.userId === undefined || entry.userId === '' ? {} : { userId: entry.userId }),
        mode,
        reason: entry.reason,
    })
    // 标准日志：一行摘要（写类拒绝是治理事件，按 warn 记；判定失败按 error 由调用方另行 logCatch）
    getDefaultLogger('dasep-business-approval').info(
        entry.decision === 'block' ? '写操作被审批策略拒绝（不建单，已留痕）' : '写操作被拒绝（授权 / 判定失败，已留痕）',
        {
            ...WHERE,
            fn: 'appendDecisionAudit',
            fields: {
                decision: entry.decision,
                toolId: entry.toolId,
                table: entry.table,
                op: entry.op,
                ...(entry.targetId === '' ? {} : { id: entry.targetId }),
                ...(entry.ruleId === undefined || entry.ruleId === '' ? {} : { ruleId: entry.ruleId }),
                ...(entry.userId === undefined || entry.userId === '' ? {} : { userId: entry.userId }),
                mode,
                reason: entry.reason,
            },
        },
    )
}

/**
 * 单据是否已过期（`expiresAt` 是 ISO 字符串）。
 * 解析不了就当**未过期**：宁可复用也不因解析失败多开单。
 */
function isExpired(task: { expiresAt?: string | null }, now: number): boolean {
    const at = typeof task.expiresAt === 'string' ? Date.parse(task.expiresAt) : NaN
    return Number.isFinite(at) && at <= now
}

/** 系统归属解析结果（审批单 `business` 块上的快照）。 */
interface SystemRef {
    systemId: string
    systemName: string
}

/**
 * 从被拦工具的 `table` 坐标反查所属业务系统（`dasep_business_system`）。
 *
 * `table` = `<connectorId>.<entity>`；connectorId 的真实形态有三种，逐一匹配：
 * 业务系统行 id（P3 真实目录）/ `system_code`（契约里的系统标识）/ `instance_name`
 * （连接器 serverName）。都查不到 ⇒ `undefined`（不阻断建单，只是清单里不显示系统）。
 */
async function resolveSystemOf(table: string): Promise<SystemRef | undefined> {
    const connectorId = table.split('.')[0] ?? ''
    if (connectorId === '') return undefined
    const db = getForgeDb()
    if (db === null) return undefined
    try {
        const rows = await new BusinessSystemStore(db).listSystems()
        const hit = rows.find(
            (r) =>
                r.id === connectorId ||
                r.system_code === connectorId ||
                r.instance_name === connectorId ||
                toServerName(r.id) === connectorId,
        )
        return hit === undefined ? undefined : { systemId: hit.id, systemName: hit.name }
    } catch (error) {
        logCatch(getDefaultLogger('dasep-business-store'), { ...WHERE, fn: 'resolveSystemOf' }, error, { connectorId })
        return undefined
    }
}

/** 单元格给人看的形态（`null` 留空，不出现 "null" 字样）。 */
function cellText(value: unknown): string {
    if (value === null || value === undefined) return ''
    return String(value)
}

/**
 * 从 `input.toolId` + `input.args` 解析 `(table, op)`。
 *
 * - 平台写工具（`dasep_table_update/delete`）：op 由工具常量定，table 从 `args.table`；
 * - 业务 toolId（形如 `yonyou-prod.voucher.update`）：table = 去掉末段，op = 末段；
 * - 非写（list/export/其它 capability）⇒ `undefined`（调用方按 allow 放行）。
 */
function resolveWriteTarget(input: ApprovalDispatchInput): { table: string; op: 'create' | 'update' | 'delete' } | undefined {
    const args = (input.args ?? {}) as Record<string, unknown>
    if (input.toolId === BUSINESS_TABLE_UPDATE_TOOL) {
        const table = typeof args.table === 'string' ? args.table.trim() : ''
        return table === '' ? undefined : { table, op: 'update' }
    }
    if (input.toolId === BUSINESS_TABLE_DELETE_TOOL) {
        const table = typeof args.table === 'string' ? args.table.trim() : ''
        return table === '' ? undefined : { table, op: 'delete' }
    }
    // 平台新建工具（2026-11-20 补）：`values` 是这行要建的字段。
    if (input.toolId === BUSINESS_TABLE_CREATE_TOOL) {
        const table = typeof args.table === 'string' ? args.table.trim() : ''
        return table === '' ? undefined : { table, op: 'create' }
    }
    // 平台读工具 / 非业务 toolId：非写路径
    if (input.toolId === BUSINESS_TABLE_LIST_TOOL || input.toolId === BUSINESS_TABLE_EXPORT_TOOL) {
        return undefined
    }
    // 业务 toolId：`<connector>.<entity>.<capability>` / 真实契约的 `<...>_<capability>`
    const raw = input.toolId
    // ★ 先按目录 bindings **精确反查**（工具名 == 可授权名，同一个字符串）：
    //   真实契约的物理名可能是 `..._company_delete_delete`，剥后缀推出的「表」并不存在。
    const byCatalog = resolveWriteSubjectOfToolId(raw)
    if (byCatalog !== undefined) return byCatalog
    // 真实目录的工具名是 `表名_能力`（如 `sys-xxx_voucher_update`），兼容旧 `表名.能力`
    const match = /([._])(create|update|delete)$/.exec(raw)
    if (match === null) return undefined
    const table = raw.slice(0, -match[0].length)
    return table === '' ? undefined : { table, op: match[2] as 'create' | 'update' | 'delete' }
}

/**
 * 模块审核接收处理器：返回裁决（不抛业务结果异常；仅 store 未就绪时 fail-closed 抛错）。
 */
export async function businessDispatchHandler(input: ApprovalDispatchInput): Promise<ApprovalDispatchResult> {
    const target = resolveWriteTarget(input)
    // 非写工具（list/export/只读 capability）⇒ 放行
    if (target === undefined) return { ok: true, verdict: 'allow' }

    const { table, op } = target
    const args = (input.args ?? {}) as Record<string, unknown>
    /**
     * 主键取值：`id` 优先，其次**按契约路径参数名**兜底。
     *
     * 为什么：真实契约的删除接口路径是 `/api/archive/company/delete/{deleteId}`，
     * 编译出的工具参数自然叫 `deleteId`（MCP 客户端照 schema 传的就是这个名字）。
     * 早先只认 `id`，于是闸门拿不到主键 → `describeRow` 抛「缺少主键」→ MCP 回 500
     * （2026-11-20 实报）。这里只做**别名归一**，判定与建单逻辑一个字不动。
     */
    const idOf = (a: Record<string, unknown>): string => {
        const direct = a.id
        if (direct !== undefined && direct !== null && String(direct).trim() !== '') {
            return String(direct).trim()
        }
        for (const [key, value] of Object.entries(a)) {
            if (!/id$/i.test(key)) continue
            if (value === undefined || value === null) continue
            const text = String(value).trim()
            if (text !== '') return text
        }
        return ''
    }
    const id = idOf(args)
    const reason = typeof args.reason === 'string' && args.reason !== '' ? args.reason : undefined

    // ── 本地模式：**不再整条放行**（2026-11-19 用户口径「页面按钮与对话窗口同一出口」）──
    // 以前这里直接 `{ ok:true, verdict:'allow' }`，理由是"policy / assets 都是 SaaS 下发、
    // 本地没有真源"。现在两件事变了：
    //   1. 本地目录（`buildReflectCatalog`）本来就给每个表单能力生成了 allow 条目；
    //   2. 策略改成两种形态都注入（唯一真源 `config/business-approval.json`，
    //      本地/云端由 `resolveEffectivePolicy` 决定取哪一份）。
    // 所以本地也能跑同一条 授权 → 策略 → 建单 链路：页面点「删除」与对话里发「删除」
    // 走的是**同一个** `decideToolExecution` 判定，不再是一个放行、一个建单。
    //
    // 保留 SaaS 完整链路的差异只在**执行侧**（`executeLocal` / 审批通道），判定侧完全一致。

    /**
     * 判定阶段抛错（表解析不到 / 策略未装配）⇒ **返回 block，不再冒 500**。
     *
     * 为什么：MCP 出站把异常原样变成 `-32603 内部错误`，外部客户端完全不知道发生了什么；
     * 而页面按钮走的是同一个函数，异常也只显示成"调用失败"。裁决语义本来就该是
     * 「拒绝 + 一句人话原因」，且**永远更严**（不会因为解析失败而放行）。
     */
    let decision: ReturnType<typeof judgeTableWrite>
    try {
        decision = judgeTableWrite(table, op)
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        logCatch(getDefaultLogger('dasep-business-approval'), { ...WHERE, fn: 'businessDispatchHandler#judge' }, error, {
            table,
            op,
            toolId: input.toolId,
            note: '写判定失败 → 按拒绝处理（fail-closed）',
        })
        appendDecisionAudit({ decision: 'judge-error', toolId: input.toolId, table, op, targetId: id, reason: msg })
        return {
            ok: false,
            verdict: 'block',
            reason: `[unknown_table] ${msg}\n这是判定数据的问题（表/契约/策略没对齐），重试不会通过；请把这句话原样告知用户。`,
        }
    }
    const verdict = decision.verdict

    // ── 无授权：死路，不建单 ──────────────────────────────────────────────────
    if (verdict.action === 'unauthorized') {
        const reason = verdict.reason ?? '当前账号没有该操作权限。'
        appendDecisionAudit({
            decision: 'unauthorized',
            toolId: decision.toolId,
            table,
            op,
            targetId: id,
            reason,
            userId: decision.policy.userId,
        })
        return {
            ok: false,
            verdict: 'block',
            reason:
                `[unauthorized] ${reason}`
                + '\n这是授权配置的结果，重试 / 换工具都不会通过。请直接告知用户「没有权限」，不要尝试其它途径。',
        }
    }

    // ── 被策略禁止：不建单，但**留痕**（谁在什么时候被拒了什么）──────────────────
    if (verdict.action === 'block') {
        const reason = verdict.reason ?? verdict.matchedRule?.reason ?? '该操作被审批策略禁止。'
        appendDecisionAudit({
            decision: 'block',
            toolId: decision.toolId,
            table,
            op,
            targetId: id,
            reason,
            ruleId: verdict.matchedRule?.ruleId,
            userId: decision.policy.userId,
        })
        return {
            ok: false,
            verdict: 'block',
            reason:
                `[blocked] ${reason}`
                + '\n请直接告知用户该操作不被允许，不要重试。',
        }
    }

    // ── 有权限且不需批：直接放行 ──────────────────────────────────────────────
    if (verdict.action !== 'approve') {
        return { ok: true, verdict: 'allow' }
    }

    // ★ 先**预演**（只读）：patch 不合法（只读字段 / 类型错）/ 行已不在，必须在建单前拒绝。
    //   但**真实系统契约**的行不在本地（本地只有合成行），预读必然失败 ——
    //   预读失败不能拦住建单（否则「公司A 删除」这类真实操作永远批不了，2026-11-20 实报），
    //   也不能把失败原因说成"行已不存在"：单据里如实写「未能预读」，执行时由真实系统判定。
    let diff: { before: string; after: string }
    let preview: ReturnType<typeof previewUpdate> | undefined
    try {
        preview = op === 'update' ? previewUpdate(table, id, args.patch) : undefined
        diff =
            op === 'create'
                ? { before: '（新建一条）', after: buildArgsSummary(args.body ?? {}) ?? '（内容为空）' }
                : preview !== undefined
                    ? {
                        before: preview.changed.map((c) => `${c.label}：${cellText(c.before)}`).join('；'),
                        after: preview.changed.map((c) => `${c.label}：${cellText(c.after)}`).join('；'),
                    }
                    : { before: describeRow(table, id), after: '（整行已删除）' }
    } catch (error) {
        logCatch(getDefaultLogger('dasep-business-approval'), { ...WHERE, fn: 'businessDispatchHandler#preview' }, error, {
            table,
            op,
            id,
            note: '预读失败 → 建单照旧，单据里如实标注（真实系统的行本地不持有）',
        })
        diff = {
            before: '（未能预读该行：真实系统的行不在本地，这里没有副本；审批通过后由真实系统判定）',
            after: op === 'update' ? buildArgsSummary(args.patch as Record<string, unknown>) ?? '（按提交内容修改）'
                : op === 'create' ? buildArgsSummary(args.body ?? {}) ?? '（新建一条）'
                    : '（整行已删除）',
        }
    }

    const store = getApprovalCenter()?.store
    if (store === undefined) {
        throw new Error('[approval_unavailable] 审批服务未就绪，本次写操作已拒绝（fail-closed）。')
    }
    const sessionId = input.sessionId || 'local'
    const subject = { kind: 'operation' as const, toolId: decision.toolId }
    // 归属主体（跨会话共用一张单，但不跨用户复用）
    const ownerKey = `${decision.policy.merchantId}:${decision.policy.userId}`
    // 幂等键只用**稳定入参**算：changes 里的 before 值随数据变，不能进键。
    const keyArgs = {
        table,
        ...(op === 'create' ? { body: args.body } : { id }),
        ...(op === 'update' ? { patch: args.patch } : {}),
        ...(reason === undefined ? {} : { reason }),
    }
    const idempotencyKey = buildApprovalIdempotencyKey(subject, buildArgsSummary(keyArgs), ownerKey)
    // 落库的 `args` 是**批准后自动执行**的依据：必须完整、可逐字还原。
    const taskArgs = {
        ...keyArgs,
        ...(preview === undefined
            ? {}
            : {
                changes: preview.changed.map((c) => ({
                    field: c.field,
                    label: c.label,
                    before: c.before,
                    after: c.after,
                })),
            }),
    }

    // C3d 短路：已有批准的活单 → 消费掉（一单一次，防重放）并放行本次执行。
    // 跨会话也命中：同一条业务操作在别的会话批过，这里直接消费，不重复建单。
    const live = await store.findLive(idempotencyKey)
    if (live !== undefined && (await store.markConsumed(live.taskId))) {
        return { ok: true, verdict: 'allow' }
    }

    // ★ 同一行（同表 + 同 id + 同操作）已有**待审单** ⇒ 用最新内容**覆盖**它，不另建单。
    //   为什么（2026-11-23 用户实报"多次修改按第一次内容落库"）：待审单的 `args` 就是
    //   批准后自动执行的依据。若每次保存各建一张单，批得早晚不同就会用过期快照覆盖新内容。
    //   口径（用户拍板）：同一行只留一张单、最新的内容赢（单号不变，内容已更新）。
    if (store.updatePendingContent !== undefined) {
        const pendings = await store.listPending()
        const same = pendings.find(
            (p) =>
                p.toolName === decision.toolId
                && p.business?.type === table
                && (p.business?.id ?? '') === id,
        )
        // 内容完全没变（用户又点了保存但没改）⇒ 直接按"复用待审单"答复，不做覆盖 ——
        // 否则同一份内容会被反复"更新"、revision 空涨；也不走下面的建单流程，
        // 免得拿一个可能已被历史单占用的键去 INSERT。
        // ⚠️ 不能拿幂等键比：撞上终态后键会带 `#g<generation>` 后缀，同内容也能算出不同的键。
        if (same !== undefined && sameContentAs(same.args, keyArgs)) {
            const verb = op === 'create' ? '新建' : op === 'update' ? '修改' : '删除'
            return {
                ok: true,
                verdict: 'approve-required',
                taskId: same.taskId,
                ticketCode: same.ticketCode,
                reason:
                    `已有一张待审单在等审核（单号 ${same.ticketCode}），本次没有另建单。\n`
                    + `对「${decision.title}」id=${id} 的${verb}仍受审批策略管控，本次**尚未执行**。\n`
                    + '现在请告诉用户：在「任务中心 → 业务审批（等待审核）」里点通过，并说明单号。'
                    + '不要重试、不要改用其它工具绕过。',
            }
        }
        if (same !== undefined) {
            // ⚠️ **不能改 `idempotency_key`**（2026-11-23 实报 `UNIQUE constraint failed`）：
            //    唯一索引压在 `idempotency_key` 单列上，而本次算出的「原始键」很可能已被
            //    同一行的历史单占着（建单路径靠 `#g<代次>` 绕开，见下面 buildAttempt）。
            //    覆盖只换内容即可 —— 业务单批准时 `runApprovedEffect` 执行完立刻 `markConsumed`，
            //    防重放靠单据状态，不靠这个键跟着内容变。
            let replaced = false
            try {
                replaced = await store.updatePendingContent(same.taskId, {
                    args: taskArgs,
                    argsSummary: buildArgsSummary(taskArgs),
                    diff,
                })
            } catch (error) {
                // 覆盖失败不能把用户的保存打坏：warn 后落回建单流程（那边会复用这张待审单）
                log().warn('覆盖待审单内容时出错，落回建单流程', {
                    where: `${WHERE.file}#businessDispatchHandler`,
                    fields: { table, op, id, ticketCode: same.ticketCode, error: String(error) },
                })
            }
            if (replaced) {
                const verb = op === 'create' ? '新建' : op === 'update' ? '修改' : '删除'
                log().info('同一行的新提交已覆盖待审单内容（不另建单）', {
                    where: `${WHERE.file}#businessDispatchHandler`,
                    fields: { table, op, id, toolId: decision.toolId, ticketCode: same.ticketCode },
                })
                return {
                    ok: true,
                    verdict: 'approve-required',
                    taskId: same.taskId,
                    ticketCode: same.ticketCode,
                    reason:
                        `已更新待审单内容（单号 ${same.ticketCode}）——同一行的新内容覆盖了上一次提交，没有另建单。\n`
                        + `对「${decision.title}」id=${id} 的${verb}仍受审批策略管控，本次**尚未执行**。\n`
                        + `待审内容：${diff.before} → ${diff.after}\n`
                        + '审核通过后系统会**自动执行**最新这份内容。现在请告诉用户：在「任务中心 → 业务审批（等待审核）」里点通过，并说明单号与改了什么。',
                }
            }
            // 覆盖失败（刚好被裁决 / 已过期）⇒ 落回正常建单流程
            log().warn('待审单内容覆盖失败（可能刚被裁决），本次改为另开新单', {
                where: `${WHERE.file}#businessDispatchHandler`,
                fields: { table, op, id, ticketCode: same.ticketCode },
            })
        }
    }

    // 建单身份（tenantId/userId/departmentId）：取**本次判定所用**的那份策略
    // （`judgeTableWrite` 与 `decideToolExecution` 用的是同一份，本地 / SaaS 都一样）。
    // 以前这里另走 `businessDecisionData()` 读审批中枢注册表 —— 本地没有注册声明，
    // 一路到建单才抛 `[approval_unavailable]`：授权能过、策略说"要批"，却在建单处炸掉。
    const policy = decision.policy
    // 系统归属（审批清单按系统过滤）：从 table 坐标反查业务系统行，查不到就不写（不阻断建单）。
    const system = await resolveSystemOf(decision.table)
    let created: ReturnType<typeof createApprovalTask>
    try {
        created = createApprovalTask({
            subject,
            sessionId,
            toolName: decision.toolId,
            taskKind: 'operation.invoke',
            risk: decision.risk,
            tenantId: policy.merchantId,
            userId: policy.userId,
            departmentId: policy.departmentId,
            args: taskArgs,
            argsSummary: buildArgsSummary(taskArgs),
            business: {
                type: decision.table,
                id,
                title: decision.title,
                ...(system === undefined ? {} : { systemId: system.systemId, systemName: system.systemName }),
            },
            rule: verdict.rule,
            matchedRule: verdict.matchedRule,
            diff,
        })
    } catch (error) {
        throw new Error(`[approval_unavailable] 建单失败，本次写操作已拒绝：${(error as Error).message}`)
    }
    // ── 落库 + 幂等复用 ───────────────────────────────────────────────────
    // ⚠️ 这里必须区分「已有待审单」和「已有**终态**单」（2026-11-20 用户实报：
    //   修改保存 → 提示"已提交审核" → 任务中心里没有这张单）。
    //   原因：唯一索引是 `idempotency_key`，而键 = hash(subject+args+owner)，不含次数。
    //   同一处修改被驳回后再保存，键完全一致 ⇒ INSERT 冲突 ⇒ 走"复用原单号"分支，
    //   于是界面上报了一张**已驳回**的旧单号，`approval/ticket-list`（只列待审）当然是空。
    //   正确语义：待审中 → 复用（防重复建单）；已驳回/已过期/已消费 → 这是**新的**提交，
    //   必须另开一张单（换键 + 新单号），否则用户永远等不到可审的单。
    const baseKey = created.task.idempotencyKey
    /** 按「同内容第 N 次提交」造一张单（第 1 次直接用 baseKey，之后加代次后缀）。 */
    const buildAttempt = (generation: number): ReturnType<typeof createApprovalTask> => {
        if (generation === 1) return created
        const again = createApprovalTask({
            subject,
            sessionId,
            toolName: decision.toolId,
            taskKind: 'operation.invoke',
            risk: decision.risk,
            tenantId: policy.merchantId,
            userId: policy.userId,
            departmentId: policy.departmentId,
            args: taskArgs,
            argsSummary: buildArgsSummary(taskArgs),
            business: {
                type: decision.table,
                id,
                title: decision.title,
                ...(system === undefined ? {} : { systemId: system.systemId, systemName: system.systemName }),
            },
            rule: verdict.rule,
            matchedRule: verdict.matchedRule,
            diff,
        })
        // 唯一索引压在 idempotency_key 上，不含提交次数 ⇒ 换「代次后缀」给新的提交一张自己的键
        again.task.idempotencyKey = `${baseKey}#g${generation}`
        return again
    }

    let finalTask = created.task
    let outcome: 'created' | 'reused-pending' | 'resubmitted' = 'created'
    let previousCode: string | undefined
    // 最多试 6 代：第 1 代走原键；撞上**终态**旧单就再开一代；撞上**待审中**旧单就复用。
    for (let generation = 1; generation <= 6; generation += 1) {
        const attempt = buildAttempt(generation)
        const res = await store.insert(attempt.task)
        if (res.ok) {
            finalTask = attempt.task
            outcome = generation === 1 ? 'created' : 'resubmitted'
            break
        }
        const existing = res.existing
        if (existing.status === 'pending' && !isExpired(existing, Date.now())) {
            finalTask = existing
            outcome = 'reused-pending'
            break
        }
        // 终态（rejected / expired / consumed / approved-consumed）→ 下一代
        previousCode = existing.ticketCode
        if (generation === 6) {
            throw new Error(`[approval_unavailable] 建单失败，本次写操作已拒绝：同一内容的重投单写入冲突（最近一张 ${existing.ticketCode}）。`)
        }
    }
    const ticket = finalTask.ticketCode
    const verb = op === 'create' ? '新建' : op === 'update' ? '修改' : '删除'
    const writeTarget = op === 'create' ? `对「${decision.title}」的新建` : `对「${decision.title}」id=${id} 的${verb}`
    // 三种结果的用户文案必须不同，否则模型/用户会以为"又提交了一张新单"
    const lead =
        outcome === 'reused-pending'
            ? `已有一张待审单在等审核（单号 ${ticket}），本次没有另建单。`
            : outcome === 'resubmitted'
                ? `已重新提交审核（新单号 ${ticket}）——上一张单（${previousCode}）已不在待审状态（被驳回 / 已过期 / 已用掉），所以这次另开了一张。`
                : `已提交人工审核（单号 ${ticket}）。`
    const message =
        `${lead}\n`
        + `${writeTarget}受审批策略管控（${verdict.matchedRule?.reason ?? '高风险写操作'}），`
        + '本次**尚未执行**。\n'
        + `待审内容：${diff.before} → ${diff.after}\n`
        + '审核通过后系统会**自动执行**，用户不需要再发一次指令。\n'
        + '现在请告诉用户：在「任务中心 → 业务审批（等待审核）」里点通过，并说明单号与改了什么。'
        + '不要重试、不要改用其它工具绕过。'

    return {
        ok: true,
        verdict: 'approve-required',
        taskId: finalTask.taskId,
        ticketCode: ticket,
        reason: message,
    }
}
