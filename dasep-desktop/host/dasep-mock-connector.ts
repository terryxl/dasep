/**
 * dasep-mock-connector —— 业务表**四个平台级工具**（查询 / 导出 / 改 / 删）的宿主侧装配。
 *
 * ## 为什么是「两个工具」而不是「一表一工具」
 *
 * mock 目录里有 31 张表单、按能力展开 ~100 个 operation。若每个 operation 注册成一个工具，
 * 单轮工具 schema 会把上下文顶爆（现状 24 个工具已占 input 的 82%）。所以工具面收敛成两个：
 *
 * | 工具 | 内部判的 `toolId` | 作用 |
 * |---|---|---|
 * | `dasep_table_list` | `${table}.list` | 查询（筛选 / 排序 / 分页） |
 * | `dasep_export_xlsx` | `${table}.list` | 查询 + 直接落盘 xlsx（行数据不进上下文） |
 * | `dasep_table_update` | `${table}.update` | 改一行（只改指定字段）；写类 ⇒ 通常 `approve` 建单挂起 |
 * | `dasep_table_delete` | `${table}.delete` | 删一行；**目录里没这个能力就一律 `unauthorized`** |
 *
 * ## 写路径为什么必须走「判定 → 建单 / 执行」两步
 *
 * 「能不能改」与「要不要人批」是两件事（§6.7：`授权 ≠ 审批`）：
 * `judgeTableWrite()` 一次性回答两者（`decideToolExecution`），本文件只按 `action` 分派：
 * - `unauthorized` → 抛 `[unauthorized]`，模型据此直接告知「没有权限」（**不建单**）；
 * - `approve` → 建 `ApprovalTask` 落盘（带 `diff` = 会改成什么）→ 抛「已提交人工审核（单号 AP-…）」
 *   （ToolCard 显示琥珀色「待审批」而不是红色失败）；**本次不执行**，但审批通过后由
 *   `host/dasep-approval-runner.ts` **自动执行** —— 用户不需要再发一次指令；
 * - `pass` → 执行。
 *
 * 科目余额表正是这两条的样本：`update` 在目录里（写类 ⇒ `risk='high'` ⇒ r5 命中 ⇒ 建单），
 * `delete` 不在目录里（无条目 ⇒ fail-closed ⇒ 直接拒）。**不需要为某张表写特判**。
 *
 * **授权粒度没有损失**：两个工具都拿 `<table>.list` 去 `data/table-query.ts` 求值
 * （`evalAssets` + `fieldPolicy` + `masked`），与页面右列表同一份清单、同一个判据。
 *
 * ## 为什么导出不判业务 `export` 能力
 *
 * 「保存到 excel」是**本地沙箱写文件**（用户口径 2026-10-17），不是调上游的导出接口。
 * 上游 `export` 能力（如 `yonyou-prod.voucher.export`）依然是**另一件事**：那是业务侧的
 * 「导出/下载」动作，有自己的授权条目与审批规则（r3/r4）。本工具不碰它 ——
 * 它只做「把你有权读到的行，写成本地文件」。
 *
 * ⚠️ **只读档拦导出**：写盘属本地沙箱，但业务工具**不进** `permission-matrix.json`
 * （业务审批/授权的真源在云端，见 `dasep-common/permission-approval/business-tools.ts`），
 * 所以这条档位约束写在 `execute` 里（`getSandboxMode() === 'read-only'` → 抛
 * `[sandbox_readonly]`），不靠矩阵列工具名。
 *
 * ## 与云端的切换点（**零代码改动**）
 *
 * 本文件只有一处 import 涉及数据来源：`queryTable`（`data/table-query.ts`）。
 * 接云端时把那个文件的 `rowsOf()` 换成上游调用即可；工具名、参数 schema、出参、
 * 授权口径、落盘位置全部不变。
 *
 * ## 双进程守卫
 *
 * 与 `dasep-connector-bridge` 同款：host MiniContext 没有 `ctx.tools`（且 `ctx.inject`
 * 不存在）→ `registerConnectorTools` 安全 no-op；工具只在 DSH 进程注册。
 * ⚠️ 不能 `export const inject = ['tools']`（会让本插件在 host 侧永不激活），也不能包
 * `onStart`（真 cordis 的 ready 早于插件加载，回调一次都不跑）—— 理由见
 * `dasep-connector-core/src/index.ts#mountToolBridge` 的注释。
 *
 * @module host/dasep-mock-connector
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
// ⚠️ 必须指到 **dist 入口**，不能 import 目录：Node ESM 不支持目录导入
// （`ERR_UNSUPPORTED_DIR_IMPORT`）；connector-core 是要构建的 TS 包，用 dist 也避免 DSH
// 去 type-strip 它的整张 TS 模块图（同款理由见 `host/dasep-connector-bridge.ts` 文件头）。
import { registerConnectorTools } from '../../dasep-plugins/connectors/dasep-connector-core/dist/index.js'
import type { ConnectorAction, JsonSchemaNode } from '../../dasep-plugins/connectors/dasep-connector-core/dist/index.js'
import { buildApprovalIdempotencyKey, buildArgsSummary, createApprovalTask, getSandboxMode } from 'dasep-common'
import {
    TableQueryError,
    deleteRow,
    describeRow,
    judgeTableWrite,
    listTables,
    previewUpdate,
    queryTable,
    updateRow,
    writableFieldsOf,
} from '../data/table-query.ts'
import type { TableQuery, TableQueryResult, TableUpdateResult } from '../data/table-query.ts'
import { businessDecisionData } from '../data/business-approval-data.ts'
import {
    TABLE_DELETE_TOOL,
    TABLE_EXPORT_TOOL,
    TABLE_LIST_TOOL,
    TABLE_UPDATE_TOOL,
} from '../src/lib/dasep-table-tools.ts'
import { getApprovalTaskStore } from './dasep-approval-store.ts'
import { readConfigFile, resolveConfigPath } from './dasep-config-file.ts'
import { buildXlsx } from './xlsx-lite.ts'

export const name = 'dasep-mock-connector'

/* ── 参数 schema（两个工具共用前半段）────────────────────────────────────── */

/** 筛选条件（与 `data/table-query.ts#FilterOp` 同口径；算子漏写按 `eq`）。 */
const FILTER_SCHEMA: JsonSchemaNode = {
    type: 'array',
    description:
        '筛选条件，多个条件之间是 AND。例：币种是人民币 → [{ field: "currency", op: "eq", value: "人民币" }]'
        + '（枚举字段可以直接写中文标签，服务端会归一成真实值）。算子：eq / ne / in / contains / lt / lte / gt / gte。',
    items: {
        type: 'object',
        properties: {
            field: { type: 'string', description: '字段名（必须是 dasep_table_list 返回的 columns 里的 field）' },
            op: { type: 'string', enum: ['eq', 'ne', 'in', 'contains', 'lt', 'lte', 'gt', 'gte'], description: '缺省 eq' },
            value: {
                description: '筛选值；in 传数组。',
                anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'array' }],
            },
        },
        required: ['field', 'value'],
        additionalProperties: false,
    },
}

const ORDER_BY_SCHEMA: JsonSchemaNode = {
    type: 'object',
    description: '排序。不传则用表单的默认排序（「前 N 条」就是默认排序取前 N 条）。',
    properties: {
        field: { type: 'string', description: '字段名' },
        dir: { type: 'string', enum: ['asc', 'desc'], description: '缺省 asc' },
    },
    required: ['field'],
    additionalProperties: false,
}

/** 从参数里挑出查询部分（两个工具共用，避免各写一份映射）。 */
function toQuery(args: {
    filter?: unknown
    orderBy?: unknown
    limit?: unknown
    offset?: unknown
    fields?: unknown
}): TableQuery {
    return {
        ...(Array.isArray(args.filter) ? { filter: args.filter as TableQuery['filter'] } : {}),
        ...(args.orderBy !== undefined && args.orderBy !== null ? { orderBy: args.orderBy as TableQuery['orderBy'] } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
        ...(Array.isArray(args.fields) ? { fields: args.fields as readonly string[] } : {}),
    }
}

/** 单元格给人看的形态（`null` 留空，避免出现 "null" 字样）。 */
function cellText(value: unknown): string {
    if (value === null || value === undefined) return ''
    return String(value)
}

/**
 * 查询结果的**紧凑文本**（给模型看，不是给前端）。
 *
 * 刻意不用 JSON：一行一条、`|` 分隔，比 `[{...},{...}]` 省一半 token，弱模型也更容易照抄。
 */
function renderList(value: unknown): { type: string; text: string }[] {
    const r = value as TableQueryResult
    const from = r.offset + 1
    const to = r.offset + r.returned
    const lines = [
        `${r.title}（${r.table}）· 共 ${r.total} 行，本次返回第 ${from}–${to} 行，按 ${r.orderBy.field} ${r.orderBy.dir}`,
        r.columns.map((c) => c.label).join(' | '),
        ...r.rows.map((row) => r.columns.map((c) => cellText(row[c.field])).join(' | ')),
    ]
    if (r.hasMore) {
        lines.push(`还有 ${r.total - to} 行未返回；继续取用 offset=${to}，同一组 filter / orderBy 不要变。`)
    }
    return [{ type: 'text', text: lines.join('\n') }]
}

/* ── 导出落盘 ─────────────────────────────────────────────────────────────── */

const EXPORTS_SUBDIR = 'exports'

/**
 * 导出目录：工作区下的 `exports/`（`config.yml#defaultWorkspace.path`）。
 *
 * 放工作区内有两个好处：① `workspace-write` 档本来就能写，不需要额外授权；
 * ② `present` / 工作区变更卡片能直接引用（不会指到用户找不到的地方）。
 * 没有配置工作区时落到 `~/.dasep/dasep-desktop/exports`（只读档下写入会被沙箱拦，符合预期）。
 */
function exportsDir(): string {
    try {
        const config = readConfigFile(resolveConfigPath())
        const workspace = config.defaultWorkspace as { path?: unknown } | undefined
        if (typeof workspace?.path === 'string' && workspace.path.trim() !== '') {
            return join(workspace.path, EXPORTS_SUBDIR)
        }
    } catch {
        // 配置损坏 / 不存在：不要让导出整个失败，退到用户目录（比抛错更可用）
    }
    return join(homedir(), '.dasep', 'dasep-desktop', EXPORTS_SUBDIR)
}

/** `yyyyMMdd-HHmmss`（本地时区，跟用户看到的一致）。 */
function stamp(at: Date): string {
    const p = (n: number): string => String(n).padStart(2, '0')
    return `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`
}

/**
 * 文件名清洗：只留 basename，去掉路径分隔符与 Windows 非法字符，禁止 `..`。
 *
 * 模型给的 `fileName` 一律当**不可信输入**：`../../.ssh/authorized_keys` 这种必须被压成
 * 一个普通名字，绝不能靠 `join()` 的语义兜底。
 */
function safeFileName(raw: string | undefined, title: string): string {
    const fallback = `${title}-${stamp(new Date())}`
    const base = (raw ?? '').trim() === '' ? fallback : raw!.trim().replace(/\.xlsx$/i, '')
    const cleaned = base
        .replace(/[\\/:*?"<>|]/g, '')
        .replace(/\.\./g, '.')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80)
    return `${cleaned === '' ? 'export' : cleaned}.xlsx`
}

/* ── 写操作闸门（授权 × 审批 → 放行 / 建单挂起 / 直接拒）──────────────────── */

/** 执行上下文里的会话 id（审批单要能定位「回到哪个会话」；无登录态兜底 `'local'`）。 */
function sessionOf(exec: { agent?: unknown } | undefined): string {
    const agent = exec?.agent as { id?: unknown } | undefined
    const id = typeof agent?.id === 'string' ? agent.id.trim() : ''
    return id === '' ? 'local' : id
}

interface WriteGateInput {
    readonly table: string
    readonly op: 'update' | 'delete'
    readonly id: string
    readonly patch?: unknown
    /** 给的理由（进审核单，便于审核人判断）。 */
    readonly reason?: string
}

/**
 * 过闸：返回 = 放行（调用方执行）；抛错 = 拒绝或挂起。
 *
 * ⚠️ 抛错的两种语义**不能混**：`[unauthorized]` 是「没权限」（死路），
 * 「已提交人工审核（单号 …）」是「已挂起等审批」（**不是失败**）。模型侧靠这个区分
 * 决定「直接告诉用户没权限」还是「告诉用户已提交审批」。
 */
async function passWriteGate(input: WriteGateInput, exec: { agent?: unknown } | undefined): Promise<void> {
    const decision = judgeTableWrite(input.table, input.op)
    const verdict = decision.verdict

    if (verdict.action === 'unauthorized') {
        throw new Error(
            `[unauthorized] ${verdict.reason ?? '当前账号没有该操作权限。'}`    //（缺少授权条目：${decision.toolId}）
            + '\n这是授权配置的结果，重试 / 换工具都不会通过。请直接告知用户「没有权限」，不要尝试其它途径。',
        )
    }
    if (verdict.action === 'block') {
        throw new Error(
            `[blocked] ${verdict.reason ?? verdict.matchedRule?.reason ?? '该操作被审批策略禁止。'}`
            + '\n请直接告知用户该操作不被允许，不要重试。',
        )
    }
    if (verdict.action !== 'approve') return

    // ── 需要人工审核 ──────────────────────────────────────────────────────────
    // ★ 先**预演**（只读）：patch 不合法（只读字段 / 类型错）/ 行已不在，必须在建单前拒绝。
    //   批准后会自动执行（见 host/dasep-approval-runner.ts）—— 让审批人批一张执行不了的单
    //   比直接拒绝更糟。
    const preview = input.op === 'update' ? previewUpdate(input.table, input.id, input.patch) : undefined
    const diff =
        preview !== undefined
            ? {
                before: preview.changed.map((c) => `${c.label}：${cellText(c.before)}`).join('；'),
                after: preview.changed.map((c) => `${c.label}：${cellText(c.after)}`).join('；'),
            }
            : { before: describeRow(input.table, input.id), after: '（整行已删除）' }

    const store = getApprovalTaskStore()
    if (store === null) {
        throw new Error('[approval_unavailable] 审批服务未就绪，本次写操作已拒绝（fail-closed）。')
    }
    const sessionId = sessionOf(exec)
    const subject = { kind: 'operation' as const, toolId: decision.toolId }
    // 幂等键只用**稳定入参**算：`changes` 里的 before 值随数据变，不能进键
    //（否则同一句指令在数据变过后会变成一张新单）。
    const keyArgs = {
        table: input.table,
        id: input.id,
        ...(input.op === 'update' ? { patch: input.patch } : {}),
        ...(input.reason === undefined || input.reason === '' ? {} : { reason: input.reason }),
    }
    const idempotencyKey = buildApprovalIdempotencyKey(subject, buildArgsSummary(keyArgs), sessionId)
    // 落库的 `args` 是**批准后自动执行**的依据：必须完整、可逐字还原（`argsSummary` 会截断）
    const args = {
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

    const live = await store.findLive(sessionId, idempotencyKey)
    if (live !== undefined && (await store.markConsumed(live.taskId))) {
        // 已有批准的活单：消费掉（一单一次，防重放）并放行本次执行
        return
    }

    let created
    try {
        // 建单身份（tenantId/userId/departmentId）取自审批中枢注册声明的策略主体
        // （不再引桌面 data/approval-policy；中枢未就绪则 fail-closed）。
        const policy = businessDecisionData().policy
        created = createApprovalTask({
            subject,
            sessionId,
            toolName: decision.toolId,
            taskKind: 'operation.invoke',
            risk: decision.risk,
            tenantId: policy.merchantId,
            userId: policy.userId,
            departmentId: policy.departmentId,
            args,
            argsSummary: buildArgsSummary(args),
            business: { type: decision.table, id: input.id, title: decision.title },
            rule: verdict.rule,
            matchedRule: verdict.matchedRule,
            // 变更前后差异：审批人据此看到「会改成什么」，不用去猜 patch
            diff,
        })
    } catch (error) {
        throw new Error(`[approval_unavailable] 建单失败，本次写操作已拒绝：${(error as Error).message}`)
    }
    const inserted = await store.insert(created.task)
    // 同键已存在（重复提交）⇒ 复用原单号，不重复建单
    const ticket = inserted.ok ? created.task.ticketCode : inserted.existing.ticketCode
    const verb = input.op === 'update' ? '修改' : '删除'
    throw new Error(
        `已提交人工审核（单号 ${ticket}）。\n`
        + `对「${decision.title}」id=${input.id} 的${verb}受审批策略管控（${verdict.matchedRule?.reason ?? '高风险写操作'}），`
        + '本次**尚未执行**。\n'
        + `待审内容：${diff.before} → ${diff.after}\n`
        + '审核通过后系统会**自动执行**，用户不需要再发一次指令。\n'
        + '现在请告诉用户：已提交审核、单号是多少、改了什么、审核通过后会自动生效。'
        + '不要重试、不要改用其它工具绕过（重试只会多建一张单）。',
    )
}

/* ── 四个 action ─────────────────────────────────────────────────────────── */

/** mock 阶段可查的表（写进 description，模型不用猜名字）。 */
function tableCatalogue(): string {
    try {
        // 工具描述在模块加载期就求值：审批中枢此时多半未就绪（fail-closed 抛错）。
        // 这里吞掉未就绪错误、降级为空目录串 —— 不因此让插件模块加载崩溃；
        // 真正取数 / 判定时会按 fail-closed 正确报错。
        return listTables()
            .map((t) => `'${t.table}'（${t.title}）`)
            .join('、')
    } catch {
        return ''
    }
}

const LIST_ACTION: ConnectorAction = {
    name: TABLE_LIST_TOOL,
    description:
        '查询一张业务系统表单的数据（当前账号有读权限的表）。'
        + `\n用法：table 取用户消息里 <mcp> 块的 table 属性，不要自己拼；可用表：${tableCatalogue()}。`
        + '\n返回：列定义（columns，含中文表头与 field）+ 行（rows）+ total / returned / offset / hasMore。'
        + '\n"前 N 条"：limit=N，不传 orderBy 时按表单默认排序取前 N 条（结果里 orderBy 会告诉你实际排序）。'
        + '\n只取需要的列时传 fields（仍受字段权限约束：不可见字段要不到、脱敏字段返回 ******）。'
        + '\n注意：返回的行已经在服务端按授权做过字段裁剪与脱敏，不要再假设存在隐藏字段。',
    parameters: {
        type: 'object',
        properties: {
            table: {
                type: 'string',
                description: `业务表坐标（= <mcp> 块的 table 属性），如 'yonyou-prod.subject-balance'。可用：${tableCatalogue()}`,
            },
            filter: FILTER_SCHEMA,
            orderBy: ORDER_BY_SCHEMA,
            limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回行数上限（默认表单分页大小，最大 200）' },
            offset: { type: 'integer', minimum: 0, description: '跳过多少行（翻页用，默认 0）' },
            fields: { type: 'array', items: { type: 'string' }, description: '只返回这些列（缺省 = 全部可见列）' },
        },
        required: ['table'],
        additionalProperties: false,
    },
    output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => renderList(value),
    },
    effect: 'read',
    isConcurrencySafe: () => true,
    execute: async (args) => {
        const a = args as { table?: unknown } & Parameters<typeof toQuery>[0]
        const table = typeof a.table === 'string' ? a.table : ''
        try {
            return queryTable(table, toQuery(a))
        } catch (error) {
            // 取数失败是**可预期的业务结果**（未授权 / 无契约 / 字段不对），
            // 转成模型能读懂的一句话，而不是让它看到栈、也不是让它重试到 not-found 上限。
            if (error instanceof TableQueryError) throw new Error(`[${error.code}] ${error.message}`)
            throw error
        }
    },
}

const EXPORT_ACTION: ConnectorAction = {
    name: TABLE_EXPORT_TOOL,
    description:
        '把业务表（按同样的筛选 / 排序 / 行数）导出为本地 Excel 文件（.xlsx），并返回文件路径。'
        + '\n一次调用完成「查询 + 落盘」：**不要**先 dasep_table_list 再把行贴进来，行数据不需要经过上下文。'
        + '\n文件落在当前工作区的 exports/ 目录；返回 path 后必须用 present 工具把该路径呈现给用户。'
        + '\nfileName 可省略（默认「表单名-时间戳.xlsx」）；只写文件名，不要写路径。'
        + '\n导出的是**当前账号有权读到的列与值**（不可见字段不会出现，脱敏字段是 ******）。',
    parameters: {
        type: 'object',
        properties: {
            table: {
                type: 'string',
                description: `业务表坐标（同 dasep_table_list），如 'yonyou-prod.subject-balance'。可用：${tableCatalogue()}`,
            },
            filter: FILTER_SCHEMA,
            orderBy: ORDER_BY_SCHEMA,
            limit: { type: 'integer', minimum: 1, maximum: 200, description: '导出多少行（默认表单分页大小，最大 200）' },
            offset: { type: 'integer', minimum: 0, description: '跳过多少行（默认 0）' },
            fields: { type: 'array', items: { type: 'string' }, description: '导出哪些列（缺省 = 全部可见列）' },
            fileName: { type: 'string', description: '文件名（可不带 .xlsx）；不传则用「表单名-时间戳」' },
        },
        required: ['table'],
        additionalProperties: false,
    },
    output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
            const v = value as { path: string; rows: number; total: number; title: string; truncated: boolean }
            const tail = v.truncated
                ? `（该表共 ${v.total} 行，本次只导出前 ${v.rows} 行；需要全部请分批 offset 导出）`
                : ''
            return [
                {
                    type: 'text',
                    text: `已导出 ${v.title} ${v.rows} 行${tail}\n文件：${v.path}\n请用 present 工具把这个路径呈现给用户。`,
                },
            ]
        },
    },
    // 本地写文件：同名覆盖是幂等的，允许重试（网络类失败不会发生在这条路径上）
    effect: 'read',
    execute: async (args) => {
        const a = args as { table?: unknown; fileName?: unknown } & Parameters<typeof toQuery>[0]
        const table = typeof a.table === 'string' ? a.table : ''
        // 只读档不许写盘：这是**本地沙箱**的事，不属业务授权 —— 业务工具已不进
        // `permission-matrix.json`（见 `dasep-common/permission-approval/business-tools.ts`），
        // 因此档位约束在实现里判，不靠矩阵列工具名。
        if (getSandboxMode() === 'read-only') {
            throw new Error(
                '[sandbox_readonly] 当前会话为只读档，导出需要写本地文件（exports/），已被沙箱档位拦下。'
                + '请让用户把输入框下方的权限切到「工作空间写入」或「完全访问」后重试；请勿重复调用本工具。',
            )
        }
        let result: TableQueryResult
        try {
            result = queryTable(table, toQuery(a))
        } catch (error) {
            if (error instanceof TableQueryError) throw new Error(`[${error.code}] ${error.message}`)
            throw error
        }
        const dir = exportsDir()
        mkdirSync(dir, { recursive: true })
        const fileName = safeFileName(typeof a.fileName === 'string' ? a.fileName : undefined, result.title)
        const path = join(dir, fileName)
        const bytes = buildXlsx({
            name: result.title,
            columns: result.columns.map((c) => ({ key: c.field, label: c.label })),
            rows: result.rows,
        })
        writeFileSync(path, bytes)
        return {
            path,
            rows: result.returned,
            total: result.total,
            title: result.title,
            columns: result.columns.map((c) => c.label),
            truncated: result.hasMore,
        }
    },
}

/** 可写字段目录（只列真有可写字段的表；无契约的表写路径会报 `no_contract`）。 */
function writableCatalogue(): string {
    const lines: string[] = []
    let tables: readonly { table: string; title: string; system: string }[] = []
    try {
        // 同 tableCatalogue：模块加载期中枢未就绪时降级为空，不崩插件加载。
        tables = listTables()
    } catch {
        tables = []
    }
    for (const t of tables) {
        try {
            const fields = writableFieldsOf(t.table)
            if (fields.length === 0) continue
            lines.push(`'${t.table}'（${t.title}）：${fields.map((f) => `${f.name}（${f.label}）`).join('、')}`)
        } catch {
            // 无契约 / 未授权的表不进目录（它们本来也写不了）
        }
    }
    return lines.length === 0 ? '（当前没有可写的表）' : lines.join('\n')
}

const UPDATE_ACTION: ConnectorAction = {
    name: TABLE_UPDATE_TOOL,
    description:
        '修改业务表的一行：**只改 patch 里给出的字段**。'
        + '\n用法：table 取用户消息里 <mcp> 块的 table 属性；id 取 <quote data> 的 ref.data.ids[0]（用户引用的那条）。'
        + '\n只传要改的字段（如 { "level": 2 }），不要整行回传；契约只读的字段改不动（会被拒）。'
        + `\n可写字段：\n${writableCatalogue()}`
        + '\n⚠️ 返回「已提交人工审核（单号 AP-…）」= 已挂起等审批，**不是失败** —— 不要重试、不要换工具，直接告诉用户单号与改了什么。'
        + '审核通过后系统会自动执行本条修改，用户不需要再发一次。'
        + '\n⚠️ 返回 [unauthorized] = 没有权限，直接告知用户，不要重试。',
    parameters: {
        type: 'object',
        properties: {
            table: { type: 'string', description: "业务表坐标（= <mcp> 块的 table 属性），如 'yonyou-prod.subject-balance'" },
            id: { type: 'string', description: '主键值 —— 用户引用的那一条（<quote data> 的 ref.data.ids[0]）' },
            patch: {
                type: 'object',
                description: '要改的字段（只写要改的），如 { "level": 2 }',
                additionalProperties: true,
            },
            reason: { type: 'string', description: '修改原因（写进审核单，便于审核人判断；可选）' },
        },
        required: ['table', 'id', 'patch'],
        additionalProperties: false,
    },
    output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
            const v = value as TableUpdateResult
            const lines = v.changed.map((c) => `${c.label}（${c.field}）：${cellText(c.before)} → ${cellText(c.after)}`)
            return [{ type: 'text', text: `${v.title}（${v.table}）已修改 id=${v.id}\n${lines.join('\n')}` }]
        },
    },
    // 写操作：**不允许自动重试**（重试 = 重复建单 / 重复落库）
    effect: 'write',
    execute: async (args, exec) => {
        const a = args as { table?: unknown; id?: unknown; patch?: unknown; reason?: unknown }
        const table = typeof a.table === 'string' ? a.table : ''
        const id = a.id === undefined || a.id === null ? '' : String(a.id)
        try {
            await passWriteGate(
                {
                    table,
                    op: 'update',
                    id,
                    patch: a.patch,
                    reason: typeof a.reason === 'string' ? a.reason : undefined,
                },
                exec,
            )
            return updateRow(table, id, a.patch)
        } catch (error) {
            if (error instanceof TableQueryError) throw new Error(`[${error.code}] ${error.message}`)
            throw error
        }
    },
}

const DELETE_ACTION: ConnectorAction = {
    name: TABLE_DELETE_TOOL,
    description:
        '删除业务表的一行。'
        + '\n用法：table 取 <mcp> 块的 table 属性；id 取 <quote data> 的 ref.data.ids[0]。'
        + '\n⚠️ 删除是不可逆的写操作：只在用户明确要求删除**这一条**时才调用。'
        + '\n⚠️ 返回 [unauthorized] = 该表没有删除能力 / 当前账号无删除权限 —— **这是最终结果**，'
        + '直接告知用户「没有删除权限」，不要重试、不要改用 update 或其它工具绕过。'
        + '\n⚠️ 返回「已提交人工审核（单号 AP-…）」= 已挂起等审批（若策略要求），同样不要重试。',
    parameters: {
        type: 'object',
        properties: {
            table: { type: 'string', description: "业务表坐标（= <mcp> 块的 table 属性），如 'yonyou-prod.subject-balance'" },
            id: { type: 'string', description: '主键值 —— 用户引用的那一条（<quote data> 的 ref.data.ids[0]）' },
            reason: { type: 'string', description: '删除原因（写进审核单；可选）' },
        },
        required: ['table', 'id'],
        additionalProperties: false,
    },
    output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
            const v = value as { title: string; table: string; id: string; row: Record<string, unknown> }
            const preview = Object.entries(v.row)
                .slice(0, 6)
                .map(([k, val]) => `${k}=${cellText(val)}`)
                .join('；')
            return [{ type: 'text', text: `${v.title}（${v.table}）已删除 id=${v.id}\n被删行：${preview}` }]
        },
    },
    effect: 'write',
    execute: async (args, exec) => {
        const a = args as { table?: unknown; id?: unknown; reason?: unknown }
        const table = typeof a.table === 'string' ? a.table : ''
        const id = a.id === undefined || a.id === null ? '' : String(a.id)
        try {
            await passWriteGate(
                { table, op: 'delete', id, reason: typeof a.reason === 'string' ? a.reason : undefined },
                exec,
            )
            return deleteRow(table, id)
        } catch (error) {
            if (error instanceof TableQueryError) throw new Error(`[${error.code}] ${error.message}`)
            throw error
        }
    },
}

const ACTIONS: readonly ConnectorAction[] = [LIST_ACTION, EXPORT_ACTION, UPDATE_ACTION, DELETE_ACTION]

/* ── 装配（姿势照抄 connector-core 的 mountToolBridge）──────────────────── */

export function apply(ctx: unknown): void {
    const c = ctx as { inject?: (deps: string[], cb: (scoped: unknown) => void) => void }
    // 超时 15s：一次内存查询 + 一次本地落盘，远小于这个数；给足余量避免慢盘误杀
    const config = { request_timeout_ms: 15000 }
    if (typeof c.inject === 'function') {
        c.inject(['tools'], (scoped) => {
            registerConnectorTools(scoped as never, ACTIONS, config)
        })
        return
    }
    // host MiniContext（无 ctx.inject、无 ctx.tools）→ 内部守卫会 no-op 并记一条日志
    registerConnectorTools(ctx as never, ACTIONS, config)
}
