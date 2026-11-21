/**
 * 业务表**四个平台级工具**（查询 / 导出 / 改 / 删）的 action 定义（dasep-business / backend / tools）。
 *
 * 迁移自 `dasep-desktop/host/dasep-mock-connector.ts` 的 4 个 ACTIONS：工具名常量、参数 schema、
 * 描述、渲染、落盘辅助**原样保留**；唯一变化是**写工具（update/delete）的执行**不再直接跑
 * `passWriteGate`，改为经**模块审核注册表** `dispatchForTool` 路由到 `approval/dispatch.ts`
 * 的判定 + 建单逻辑（判定 / 建单 / C3d 短路全部收进 dispatch，行为一致）。
 *
 * | 工具 | 内部判的 `toolId` | 作用 |
 * |---|---|---|
 * | `dasep_table_list`  | `${table}.list`   | 查询（筛选 / 排序 / 分页）—— 直接执行，不走 dispatch |
 * | `dasep_export_xlsx`  | `${table}.list`   | 查询 + 落盘 xlsx —— 直接执行，不走 dispatch |
 * | `dasep_table_update`| `${table}.update` | 改一行；写类 ⇒ 通常 `approve` 建单挂起 —— **走 dispatch** |
 * | `dasep_table_delete`| `${table}.delete` | 删一行；目录无此能力 ⇒ `unauthorized` —— **走 dispatch** |
 *
 * read（list/export）授权判定在 `queryTable` 内完成（不走 dispatch）；write 经模块审核。
 *
 * @module backend/src/tools/business-table-tools
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getSandboxMode, getSessionFormRef, BUSINESS_TABLE_CREATE_TOOL, BUSINESS_TABLE_DELETE_TOOL, BUSINESS_TABLE_EXPORT_TOOL, BUSINESS_TABLE_LIST_TOOL, BUSINESS_TABLE_UPDATE_TOOL } from '@dasep-ai/common'
import { getModuleApprovalRegistry } from '@dasep-ai/core'
import type { ConnectorAction, JsonSchemaNode } from '@dasep-plugins/connector-core'
import {
    TableQueryError,
    deleteRow,
    listTables,
    queryTable,
    queryTableLive,
    updateRow,
    writableFieldsOf,
} from '../table-query.ts'
import type { TableQuery, TableQueryResult, TableUpdateResult } from '../table-query.ts'
import { buildXlsx } from './xlsx-lite.ts'
import { toLosslessJson } from './json-safe.ts'
import { executeLocal } from '../approval-runner.ts'
import { readConfigFile, resolveConfigPath } from './dasep-config-file.ts'

/* ── 参数 schema（工具共用前半段）────────────────────────────────────── */

/** 筛选条件（与 `table-query.ts#FilterOp` 同口径；算子漏写按 `eq`）。 */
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
 * 写工具「已提交审批」结果的统一渲染。
 *
 * approve-required 是**成功**结果（见 runWriteThroughGate），没有 row / changed 等执行明细。
 * 四个 output.render 必须先过这里，否则 delete 会撞 `Object.entries(undefined)`、
 * update 会撞 `v.changed.map`，被 DSH 包成 `output.render failed`，模型误判为执行失败并重试。
 */
function renderPendingWrite(
    value: { pending?: unknown; ticketCode?: unknown; table?: unknown },
    action: string,
): { type: string; text: string }[] | undefined {
    const v = value as { pending?: boolean; ticketCode?: string; table?: string }
    if (v.pending !== true) return undefined
    const ticket = typeof v.ticketCode === 'string' && v.ticketCode !== '' ? `（单号 ${v.ticketCode}）` : ''
    const table = typeof v.table === 'string' && v.table !== '' ? `${v.table} ` : ''
    return [{ type: 'text', text: `已提交人工审核${ticket}：${table}${action}。审核通过后系统会自动执行，不需要再发一次指令。` }]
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
 * 模型给的 `fileName` 一律当**不可信输入**压成一个普通名字。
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

/* ── 写操作经模块审核 dispatch ──────────────────────────────────────────── */

/** 执行上下文里的会话 id（审批单要能定位「回到哪个会话」；无登录态兜底 `'local'`）。 */
function sessionOf(exec: { agent?: unknown } | undefined): string {
    const agent = exec?.agent as { id?: unknown } | undefined
    const id = typeof agent?.id === 'string' ? agent.id.trim() : ''
    return id === '' ? 'local' : id
}

/**
 * ★ **工具准入 `when`（2026-11-13 用户铁律）**：「技能/引用类工具严禁默认进用户提问的工具名单；
 * 必须用户显式使用才准入」。本模块四个平台业务表工具的**显式使用信号** =
 * 本轮引用了全域数映表单（前端 `submit` 按本轮文本里的 `<mcp>` 块写 form-ref-store）。
 *
 * 注册面 `ctx.tools.register(def, { when })` 在 DSH resolve 每轮实时判定 —— 未引用时四工具
 * **根本不进 wire**（比桌面 assemble 钩子的 fail-open 裁剪更硬：钩子 agent 取不到时不裁，
 * 历史上漏过）。与 `dasep-auto-tool-profile#filterBusinessTools` + pre-execute 拒绝成对，
 * 三层同读 `getSessionFormRef`，同进同退。
 */
function formRefWhen(context: { agent?: unknown }): boolean {
    const agent = context?.agent as { id?: unknown; session?: { id?: unknown } } | undefined
    const sid = typeof agent?.id === 'string' && agent.id !== ''
        ? agent.id
        : typeof agent?.session?.id === 'string'
            ? agent.session.id
            : ''
    return getSessionFormRef(sid)
}

/**
 * 写工具执行：经模块审核注册表 `dispatchForTool` 路由到 `approval/dispatch.ts`
 * （判定 + 建单 / C3d 短路收在 dispatch）。按返回 verdict 分派：
 * - `allow` → 直接执行 updateRow/deleteRow（C3d 短路命中放行即此路）；
 * - `approve-required` → 按**成功**返回 `{pending:true, ticketCode, message}`（挂起等审批不是失败，
 *   见下方 `runWriteThroughGate` 内注释；早先透传抛错让模型以为"删不掉"并反复重试）；
 * - `block` → dispatch 的 `reason` 已带完整用户文案（含 `[unauthorized]` / `[blocked]` 前缀），透传抛出。
 *
 * 注册表未注册 / 未路由到本模块 ⇒ `[approval_unavailable]` fail-closed（不静默放行）。
 */
async function runWriteThroughGate(
    args: { table?: unknown; id?: unknown; patch?: unknown; values?: unknown; reason?: unknown },
    exec: { agent?: unknown } | undefined,
    op: 'create' | 'update' | 'delete',
): Promise<unknown> {
    const table = typeof args.table === 'string' ? args.table : ''
    const id = args.id === undefined || args.id === null ? '' : String(args.id)
    const reason = typeof args.reason === 'string' && args.reason !== '' ? args.reason : undefined
    const registry = getModuleApprovalRegistry()
    if (registry == null) {
        throw new Error('[approval_unavailable] 模块审核未注册，本次写操作已拒绝（fail-closed）。')
    }
    const platformToolId =
        op === 'create' ? BUSINESS_TABLE_CREATE_TOOL : op === 'update' ? BUSINESS_TABLE_UPDATE_TOOL : BUSINESS_TABLE_DELETE_TOOL
    const result = await registry.dispatchForTool(platformToolId, {
        subject: { kind: 'operation', toolId: `${table}.${op}` },
        args: {
            table,
            // create 没有主键，dispatch/executeLocal 认的是 `body`
            ...(op === 'create' ? { body: args.values } : { id }),
            ...(op === 'update' ? { patch: args.patch } : {}),
            ...(reason === undefined ? {} : { reason }),
        },
        sessionId: sessionOf(exec),
        ...(reason === undefined ? {} : { reason }),
    })
    if (result === undefined) {
        throw new Error('[approval_unavailable] 模块审核未接管该写工具，本次写操作已拒绝（fail-closed）。')
    }
    if (result.verdict === 'allow') {
        if (op === 'create') {
            // 没命中审批策略（低风险能力）⇒ 直接落库：与批后执行同一个执行器（单出口）。
            return { table, message: await executeLocal({ table, op: 'create', id: '', body: args.values }) }
        }
        return op === 'update' ? updateRow(table, id, args.patch) : deleteRow(table, id);
    }
    // 需人工审核：**这不是失败**。早先这里一律抛 Error，工具结果变成「执行失败！
    // Error: 已提交人工审核（单号 …）」，模型据此认定"删不掉"、甚至换个说法再试一次
    // （2026-11-20 实报：同一行连试两轮 + 后面干脆断言"无法通过当前工具完成"）。
    // 现在按成功返回结构化 pending（与页面侧 `ReflectCallDto.pending` 同一口径），
    // 模型只需如实告诉用户「已提交审核、单号是多少、通过后自动执行」。
    if (result.verdict === 'approve-required') {
        return {
            pending: true,
            verdict: 'approve-required',
            ...(result.taskId === undefined ? {} : { taskId: result.taskId }),
            ...(result.ticketCode === undefined ? {} : { ticketCode: result.ticketCode }),
            message: result.reason ?? '已提交人工审核。审核通过后系统会自动执行，不需要再发一次指令。',
        };
    }
    // approve-required / block：reason 由 dispatch 组装成完整用户文案（含 [unauthorized]/[blocked]/「已提交人工审核」前缀）
    throw new Error(result.reason ?? (result.verdict === 'block' ? '[blocked] 该操作被审批策略禁止。' : '已提交人工审核。'))
}

/* ── 四个 action ─────────────────────────────────────────────────────────── */

/** mock 阶段可查的表（写进 description，模型不用猜名字）。 */
function tableCatalogue(): string {
    try {
        // 工具描述在模块加载期就求值：审批中枢此时多半未就绪（fail-closed 抛错）。
        // 吞掉未就绪错误、降级为空目录串 —— 不因此让插件模块加载崩溃；
        // 真正取数 / 判定时会按 fail-closed 正确报错。
        return listTables()
            .map((t) => `'${t.table}'（${t.title}）`)
            .join('、')
    } catch {
        return ''
    }
}

const LIST_ACTION: ConnectorAction = {
    name: BUSINESS_TABLE_LIST_TOOL,
    description:
        '查询一张业务系统表单的数据（当前账号有读权限的表）。'
        + `\n用法：table 取用户消息里 <mcp> 块的 table 属性，不要自己拼；可用表：${tableCatalogue()}。`
        + '\n返回：列定义（columns，含中文表头与 field）+ 行（rows）+ total / returned / offset / hasMore。'
        + '\n"前 N 条"：limit=N，不传 orderBy 时按表单默认排序取前 N 条（结果里 orderBy 会告诉你实际排序）。'
        + '\n只取需要的列时传 fields（仍受字段权限约束：不可见字段要不到、脱敏字段返回 ******）。'
        + '\n注意：返回的行已经在服务端按授权做过字段裁剪与脱敏，不要再假设存在隐藏字段。'
        + '\n⚠️ 返回 [read_not_wired] = 这张表来自真实系统，本地业务表工具只持有合成行、不承接查询：'
        + '照原文告诉用户「本地不持有该表的真实行」，并改用该契约生成的工具（openapi_* 的 getlist）查询、或在业务系统页面查看。'
        + '**不要**据此编造任何行数据，也**不要**换个 table 名再试。',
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
    when: formRefWhen,
    execute: async (args) => {
        const a = args as { table?: unknown } & Parameters<typeof toQuery>[0]
        const table = typeof a.table === 'string' ? a.table : ''
        try {
            // `queryTableLive`：真实系统走契约 list 接口取真实行，演示目录照旧走本地合成行。
            // 出站前过 `toLosslessJson`：宿主校验只收无损 JSON，带 undefined 值的键会让整份结果
            // 被判 `value is not lossless JSON`（2026-11-20 实报 dasep_table_list 全部失败）。
            return toLosslessJson(await queryTableLive(table, toQuery(a)))
        } catch (error) {
            if (error instanceof TableQueryError) throw new Error(`[${error.code}] ${error.message}`)
            throw error
        }
    },
}

const EXPORT_ACTION: ConnectorAction = {
    name: BUSINESS_TABLE_EXPORT_TOOL,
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
    // 本地写文件：同名覆盖是幂等的，允许重试
    effect: 'read',
    when: formRefWhen,
    execute: async (args, exec) => {
        const a = args as { table?: unknown; fileName?: unknown } & Parameters<typeof toQuery>[0]
        const table = typeof a.table === 'string' ? a.table : ''
        // 只读档不许写盘：本地沙箱的事，不属业务授权。
        // 档位按**会话**读（2026-10-29：store 已 per-session；拿不到会话 = 默认档）。
        const agent = (exec as { agent?: { id?: unknown; session?: { id?: unknown } } } | undefined)?.agent
        const toolSessionId = typeof agent?.id === 'string' && agent.id !== ''
            ? agent.id
            : typeof agent?.session?.id === 'string' && agent.session.id !== ''
                ? agent.session.id
                : undefined
        if (getSandboxMode(toolSessionId) === 'read-only') {
            throw new Error(
                '[sandbox_readonly] 当前会话为只读档，导出需要写本地文件（exports/），已被沙箱档位拦下。'
                + '请让用户把输入框下方的权限切到「工作空间写入」或「完全访问」后重试；请勿重复调用本工具。',
            )
        }
        let result: TableQueryResult
        try {
            result = await queryTableLive(table, toQuery(a))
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
        return toLosslessJson({
            path,
            rows: result.returned,
            total: result.total,
            title: result.title,
            columns: result.columns.map((c) => c.label),
            truncated: result.hasMore,
        })
    },
}

/** 可写字段目录（只列真有可写字段的表；无契约的表写路径会报 `no_contract`）。 */
function writableCatalogue(): string {
    const lines: string[] = []
    let tables: readonly { table: string; title: string; system: string }[] = []
    try {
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

const CREATE_ACTION: ConnectorAction = {
    name: BUSINESS_TABLE_CREATE_TOOL,
    description:
        '新建业务表的一行：`values` 里给这行要填的字段。'
        + '\n用法：table 取用户消息里 <mcp> 块的 table 属性（不要自己拼）。'
        + '\n字段名必须用**契约里的字段名**（不是中文表头）：拿不准就先 dasep_table_list 取一条看列，或看下面的可写字段目录。'
        + `\n可写字段：\n${writableCatalogue()}`
        + '\n⚠️ 新建是写操作：会先过授权与审批 —— 返回「已提交人工审核（单号 AP-…）」= **已挂起等审批，不是失败**，'
        + '不要重试、不要换工具；直接告诉用户单号、要建的是哪张表哪几列，审核通过后系统会自动建出来。'
        + '\n⚠️ 返回 [unauthorized] = 没有新建权限，直接告知用户，不要重试。'
        + '\n⚠️ 返回 [no_capability] = 这张表契约里没有新增接口（add/create）：照原文告诉用户，不要硬试。',
    parameters: {
        type: 'object',
        properties: {
            table: { type: 'string', description: "业务表坐标（= <mcp> 块的 table 属性）" },
            values: {
                type: 'object',
                description: '要建这一行的字段值（键用契约字段名），如 { "company_name": "AAA", "company_description": "BBB" }',
                additionalProperties: true,
            },
            reason: { type: 'string', description: '新建原因（写进审核单；可选）' },
        },
        required: ['table', 'values'],
        additionalProperties: false,
    },
    output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
            const v = value as { table: string; message?: string; pending?: boolean; ticketCode?: string }
            const pending = renderPendingWrite(v, '新增一行')
            if (pending !== undefined) return pending
            return [{ type: 'text', text: v.message ?? `${v.table} 已新建一行` }]
        },
    },
    // 写操作：**不允许自动重试**（重试 = 重复建单 / 重复落库）
    effect: 'write',
    when: formRefWhen,
    execute: async (args, exec) => {
        try {
            return toLosslessJson(await runWriteThroughGate(
                args as { table?: unknown; values?: unknown; reason?: unknown },
                exec,
                'create',
            ))
        } catch (error) {
            if (error instanceof TableQueryError) throw new Error(`[${error.code}] ${error.message}`)
            throw error
        }
    },
}

const UPDATE_ACTION: ConnectorAction = {
    name: BUSINESS_TABLE_UPDATE_TOOL,
    description:
        '修改业务表的一行：**只改 patch 里给出的字段**。'
        + '\n用法：table 取用户消息里 <mcp> 块的 table 属性；id 取 <quote data> 的 ref.data.ids[0]（用户引用的那条）。'
        + '\n只传要改的字段（如 { "level": 2 }），不要整行回传；契约只读的字段改不动（会被拒）。'
        + `\n可写字段：\n${writableCatalogue()}`
        + '\n⚠️ 返回「已提交人工审核（单号 AP-…）」= 已挂起等审批，**不是失败** —— 不要重试、不要换工具，直接告诉用户单号与改了什么。'
        + '审核通过后系统会自动执行本条修改，用户不需要再发一次。'
        + '\n⚠️ 返回 [unauthorized] = 没有权限，直接告知用户，不要重试。'
        + '\n⚠️ 返回 [no_capability] = 这张表契约里就没有 update 接口：照原文告诉用户「该表单没有修改能力」，不要重试。'
        + '\n⚠️ 返回 [write_not_wired] = 这张表来自真实系统，本地业务表不承接修改：照原文说明「没有发出任何请求、数据未改动」。',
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
            const pending = renderPendingWrite(v, '修改一行')
            if (pending !== undefined) return pending
            const lines = v.changed.map((c) => `${c.label}（${c.field}）：${cellText(c.before)} → ${cellText(c.after)}`)
            return [{ type: 'text', text: `${v.title}（${v.table}）已修改 id=${v.id}\n${lines.join('\n')}` }]
        },
    },
    // 写操作：**不允许自动重试**（重试 = 重复建单 / 重复落库）
    effect: 'write',
    when: formRefWhen,
    execute: async (args, exec) => {
        try {
            return toLosslessJson(await runWriteThroughGate(
                args as { table?: unknown; id?: unknown; patch?: unknown; reason?: unknown },
                exec,
                'update',
            ))
        } catch (error) {
            if (error instanceof TableQueryError) throw new Error(`[${error.code}] ${error.message}`)
            throw error
        }
    },
}

const DELETE_ACTION: ConnectorAction = {
    name: BUSINESS_TABLE_DELETE_TOOL,
    description:
        '删除业务表的一行。'
        + '\n用法：table 取 <mcp> 块的 table 属性；id 取 <quote data> 的 ref.data.ids[0]。'
        + '\n⚠️ 删除是不可逆的写操作：只在用户明确要求删除**这一条**时才调用。'
        + '\n⚠️ 返回 [unauthorized] = 当前账号没有删除权限 —— **这是最终结果**，'
        + '直接告知用户「没有权限」，不要重试、不要改用 update 或其它工具绕过。'
        + '\n⚠️ 返回 [no_capability] = 这张表**契约里就没有 delete 接口**（不是权限问题，也不是"数据已被删"）。'
        + '照原文告诉用户「该表单没有删除能力」，不要猜测行是否存在、不要重试。'
        + '\n⚠️ 返回 [write_not_wired] = 这张表来自真实系统，本地业务表只持有合成行、不承接删除。'
        + '照原文说明「没有发出任何请求、数据未改动」，并让用户走契约工具或到业务系统页面操作。'
        + '\n⚠️ 返回 pending:true（含 ticketCode 如 AP-…）= **已提交人工审核，不是失败**：'
        + '如实告诉用户单号、要删的是哪一行、审核通过后系统会自动执行（用户不需要再发一次指令）。'
        + '**不要重试**——重试只会多建一张单，也不要断言"删不掉"。'
        + '\n⚠️ 返回 [row_not_found] = 本地持有行里没有这个 id。真实系统契约表不会走到这一步'
        + '（它们一律先走审核），所以出现它只说明：表名/主键不是这张表的主键，或传的是合成行 id。'
        + '照原文说明，不要由此推断"记录已被删除"。',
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
            const v = value as { title: string; table: string; id: string; row: Record<string, unknown>; pending?: boolean; ticketCode?: string }
            const pending = renderPendingWrite(v, '删除一行')
            if (pending !== undefined) return pending
            const preview = Object.entries(v.row)
                .slice(0, 6)
                .map(([k, val]) => `${k}=${cellText(val)}`)
                .join('；')
            return [{ type: 'text', text: `${v.title}（${v.table}）已删除 id=${v.id}\n被删行：${preview}` }]
        },
    },
    effect: 'write',
    when: formRefWhen,
    execute: async (args, exec) => {
        try {
            return toLosslessJson(await runWriteThroughGate(
                args as { table?: unknown; id?: unknown; reason?: unknown },
                exec,
                'delete',
            ))
        } catch (error) {
            if (error instanceof TableQueryError) throw new Error(`[${error.code}] ${error.message}`)
            throw error
        }
    },
}

/** 五个平台级业务表工具（顺序固定：list / export / create / update / delete）。 */
export const ACTIONS: readonly ConnectorAction[] = [LIST_ACTION, EXPORT_ACTION, CREATE_ACTION, UPDATE_ACTION, DELETE_ACTION]
