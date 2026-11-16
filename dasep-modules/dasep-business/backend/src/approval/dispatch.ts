/**
 * 模块审核接收处理器 —— `businessDispatchHandler`（dasep-business / backend / approval）。
 *
 * 把原桌面 `host/dasep-mock-connector.ts#passWriteGate` 的「判定 + 建单」逻辑整体重构为
 * **返回裁决**（`ApprovalDispatchResult`），供模块审核注册表 `dispatchForTool` 调用：
 *
 * ★ **部署形态先说**（`dasep-core#resolveDeploymentMode`）：
 * - **本地（local，缺省）**：非写工具放行；写工具**整条判定直接放行**（不建单、不做云端
 *   授权目录判定）。本地没有 SaaS 下发的 policy / assets，留着的 mock 目录会把真实业务系统
 *   误判成「无契约」；本地真正的边界是沙箱档位 + 连接器凭据。
 * - **SaaS（`deployment.mode = saas`）**：下面的完整链路（授权 → 策略 → 建单 → 人工裁决）。
 *
 * SaaS 分支：
 * - 非写工具（list/export / 业务只读 capability）⇒ `{ ok:true, verdict:'allow' }`；
 * - `unauthorized` ⇒ `{ ok:false, verdict:'block', reason:'[unauthorized] …' }`；
 * - `block`      ⇒ `{ ok:false, verdict:'block', reason:'[blocked] …' }`；
 * - `pass`        ⇒ `{ ok:true, verdict:'allow' }`（直接执行）；
 * - `approve`     ⇒ 预演（update 才预演）/ diff / 幂等键（只用稳定入参）/ C3d 短路
 *   （findLive + markConsumed 命中即放行）/ createApprovalTask + store.insert
 *   ⇒ `{ ok:true, verdict:'approve-required', taskId, ticketCode, reason:<完整用户文案> }`。
 *
 * store 取 `getApprovalCenter()?.store`；未就绪 ⇒ 抛 `[approval_unavailable]`（fail-closed）。
 * 建单身份（tenantId/userId/departmentId）从 `businessDecisionData().policy` 取。
 *
 * @module backend/src/approval/dispatch
 */

import { buildApprovalIdempotencyKey, buildArgsSummary, createApprovalTask, getDefaultLogger, logCatch, type ApprovalDispatchInput, type ApprovalDispatchResult, BUSINESS_TABLE_DELETE_TOOL, BUSINESS_TABLE_EXPORT_TOOL, BUSINESS_TABLE_LIST_TOOL, BUSINESS_TABLE_UPDATE_TOOL } from '@dasep-ai/common'
import { getApprovalCenter, isSaasDeployment } from '@dasep-ai/core'
import { businessDecisionData } from '../business-approval-data.ts'
import { getForgeDb, toServerName } from '../openapi-forge/connector.ts'
import { BusinessSystemStore } from '../openapi-forge/schema.ts'
import { describeRow, judgeTableWrite, previewUpdate } from '../table-query.ts'

/** 日志定位。 */
const WHERE = { file: 'dasep-modules/dasep-business/backend/src/approval/dispatch.ts' }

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
function resolveWriteTarget(input: ApprovalDispatchInput): { table: string; op: 'update' | 'delete' } | undefined {
    const args = (input.args ?? {}) as Record<string, unknown>
    if (input.toolId === BUSINESS_TABLE_UPDATE_TOOL) {
        const table = typeof args.table === 'string' ? args.table.trim() : ''
        return table === '' ? undefined : { table, op: 'update' }
    }
    if (input.toolId === BUSINESS_TABLE_DELETE_TOOL) {
        const table = typeof args.table === 'string' ? args.table.trim() : ''
        return table === '' ? undefined : { table, op: 'delete' }
    }
    // 平台读工具 / 非业务 toolId：非写路径
    if (input.toolId === BUSINESS_TABLE_LIST_TOOL || input.toolId === BUSINESS_TABLE_EXPORT_TOOL) {
        return undefined
    }
    // 业务 toolId：`<connector>.<entity>.<capability>`
    const raw = input.toolId
    // 真实目录的工具名是 `表名_能力`（如 `sys-xxx_voucher_update`），兼容旧 `表名.能力`
    const match = /([._])(update|delete)$/.exec(raw)
    if (match === null) return undefined
    const table = raw.slice(0, -match[0].length)
    return table === '' ? undefined : { table, op: match[2] as 'update' | 'delete' }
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
    const id = args.id === undefined || args.id === null ? '' : String(args.id).trim()
    const reason = typeof args.reason === 'string' && args.reason !== '' ? args.reason : undefined

    // ── 本地模式：整条业务判定直接放行（不审批，也不做云端授权目录判定）──────────
    // 为什么连目录判定都不做：
    //   1) 审批与授权清单都是 **SaaS 下发**的（policy / assets / operations），本地没有下发源；
    //   2) 本地留着的 `data/business-catalog.ts` 是开发期 mock 目录，真实业务系统（系统接入里
    //      登记、契约生成的 `sys-xxx.voucher`）根本不在里面 —— 拿它判权会把本地真实写操作
    //      全判成「无契约」拒掉，属于用错误的数据源做安全决策；
    //   3) 本地真正的边界是沙箱档位（permission-matrix）+ 连接器凭据（只能操作被授权的那台
    //      系统），不是这张审批/授权表。
    // SaaS 部署（`deployment.mode = saas`）仍走完整链路：授权 → 策略 → 建单 → 人工裁决。
    if (!isSaasDeployment()) {
        return { ok: true, verdict: 'allow' }
    }

    const decision = judgeTableWrite(table, op)
    const verdict = decision.verdict

    // ── 无授权：死路，不建单 ──────────────────────────────────────────────────
    if (verdict.action === 'unauthorized') {
        return {
            ok: false,
            verdict: 'block',
            reason:
                `[unauthorized] ${verdict.reason ?? '当前账号没有该操作权限。'}`
                + '\n这是授权配置的结果，重试 / 换工具都不会通过。请直接告知用户「没有权限」，不要尝试其它途径。',
        }
    }

    // ── 被策略禁止：不建单 ────────────────────────────────────────────────────
    if (verdict.action === 'block') {
        return {
            ok: false,
            verdict: 'block',
            reason:
                `[blocked] ${verdict.reason ?? verdict.matchedRule?.reason ?? '该操作被审批策略禁止。'}`
                + '\n请直接告知用户该操作不被允许，不要重试。',
        }
    }

    // ── 有权限且不需批：直接放行 ──────────────────────────────────────────────
    if (verdict.action !== 'approve') {
        return { ok: true, verdict: 'allow' }
    }

    // ── 需要人工审核：预演 → diff → 幂等键 → C3d 短路 → 建单 ────────────────────
    // ★ 先**预演**（只读）：patch 不合法（只读字段 / 类型错）/ 行已不在，必须在建单前拒绝。
    const preview = op === 'update' ? previewUpdate(table, id, args.patch) : undefined
    const diff =
        preview !== undefined
            ? {
                before: preview.changed.map((c) => `${c.label}：${cellText(c.before)}`).join('；'),
                after: preview.changed.map((c) => `${c.label}：${cellText(c.after)}`).join('；'),
            }
            : { before: describeRow(table, id), after: '（整行已删除）' }

    const store = getApprovalCenter()?.store
    if (store === undefined) {
        throw new Error('[approval_unavailable] 审批服务未就绪，本次写操作已拒绝（fail-closed）。')
    }
    const sessionId = input.sessionId || 'local'
    const subject = { kind: 'operation' as const, toolId: decision.toolId }
    // 幂等键只用**稳定入参**算：changes 里的 before 值随数据变，不能进键。
    const keyArgs = {
        table,
        id,
        ...(op === 'update' ? { patch: args.patch } : {}),
        ...(reason === undefined ? {} : { reason }),
    }
    const idempotencyKey = buildApprovalIdempotencyKey(subject, buildArgsSummary(keyArgs), sessionId)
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
    const live = await store.findLive(sessionId, idempotencyKey)
    if (live !== undefined && (await store.markConsumed(live.taskId))) {
        return { ok: true, verdict: 'allow' }
    }

    // 建单身份（tenantId/userId/departmentId）取自审批中枢注册声明的策略主体。
    const policy = businessDecisionData().policy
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
    const inserted = await store.insert(created.task)
    // 同键已存在（重复提交）⇒ 复用原单号，不重复建单。
    const ticket = inserted.ok ? created.task.ticketCode : inserted.existing.ticketCode
    const verb = op === 'update' ? '修改' : '删除'
    const message =
        `已提交人工审核（单号 ${ticket}）。\n`
        + `对「${decision.title}」id=${id} 的${verb}受审批策略管控（${verdict.matchedRule?.reason ?? '高风险写操作'}），`
        + '本次**尚未执行**。\n'
        + `待审内容：${diff.before} → ${diff.after}\n`
        + '审核通过后系统会**自动执行**，用户不需要再发一次指令。\n'
        + '现在请告诉用户：已提交审核、单号是多少、改了什么、审核通过后会自动生效。\n'
        + '不要重试、不要改用其它工具绕过（重试只会多建一张单）。'

    return {
        ok: true,
        verdict: 'approve-required',
        taskId: created.task.taskId,
        ticketCode: ticket,
        reason: message,
    }
}
