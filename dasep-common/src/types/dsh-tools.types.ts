/**
 * DASEP 工具 API 契约（dasep-common / types）——「壳 UI ↔ 桌面后台」的标准调用面。
 *
 * 定位：**独立于 DSH 既有机制**（不借用官方 @Remote / ctx.http / connection 等），
 * 由我们自己的 DSH 插件（dasep-desktop/host/dasep-tools.ts）在 webserver 上挂
 * prefix 路由 `/api/<channel>/*` 提供；**风格与 DSH 一致**（client-request / server-response
 * 信封 + `<channel>/<method>` 斜杠命名），前端经 src/dsh/client.ts 统一调用。
 *
 * 新增功能范式：
 *  1. 本文件加方法常量 + 请求/响应 DTO；
 *  2. dasep-core/src/tools/dasep-tools-controller.ts 实现 handler（能力在 core，与宿主解耦）；
 *  3. DSH 插件薄装配（已存在，无需改）；页面 client.ts 加方法。
 */

import type { ApprovalTask } from '../permission-approval/approval-task.types.ts'
import type { ApprovalEffectResult } from '../permission-approval/effect-runner.ts'

/** 工具 API 的 channel 命名空间（独立于官方 session/workspace/settings 等）。 */
export const DASEP_TOOLS_CHANNEL = 'dasep' as const

/** 工具 API 方法名（斜杠格式 `<namespace>/<method>`，与 DSH 端点风格一致）。 */
export const DASEP_TOOLS_METHODS = {
    /** 按日期压缩 ~/.dasep/logs/<dateKey> 目录并上传 SaaS（能力：dasep-core/logs/upload.ts）。 */
    uploadDayLogs: 'logs/uploadDay',
    /** 在宿主机文件管理器里定位一个路径（能力：dasep-core/tools/reveal-path.ts）。 */
    revealPath: 'fs/revealPath',
    /**
     * 按 DSH 附件引用读取真实附件内容（能力：dasep-core/tools/attachment-read.ts）。
     *
     * DSH 附件是**内容寻址**存储：`attachmentId` 形如 `sha256:<64hex>`，真实文件位于
     * `<DSH_HOME>/attachments/v1/objects/<sha256前2位>/<sha256>`。前端跑在 WebView 读不了
     * 本地文件，故由本 RPC resolve 路径 + 读内容（base64）+ 元数据（size / mtime / mime）。
     */
    readAttachment: 'fs/readAttachment',
    /**
     * 打开本地文件（可选定位到行）。能力：dasep-core/tools/open-file-at-line.ts。
     *
     * 优先用 VS Code CLI `code --goto path:line` 精确定位（本地文件链接 `#L24` / `#L24-L30`
     * 的语义）；未安装编辑器则 fallback 系统默认应用打开（无法定位到行，结果里说明）。
     */
    openFileAtLine: 'fs/openFileAtLine',
    /**
     * 按宿主绝对路径读取任意本地文件内容（消息里本地图片链接 → 缩略图卡片用）。
     *
     * 与 {@link readAttachment} 的区别：那个只认 DSH 内容寻址附件 `sha256:<hex>`；
     * 这个接受任意宿主绝对路径（消息 markdown 里 `[name](E:\path\to.png)` /
     * `![alt](E:\path\to.png)` 解析出来的路径），返回结构与 {@link ReadAttachmentResult}
     * 对齐，前端可复用同一套图片/文本渲染分支。
     *
     * 安全：图片类上限 10MB、文本类 256KB，超限不回 base64（前端降级为普通文件按钮）。
     */
    readLocalFile: 'fs/readLocalFile',
    /**
     * 前端操作 / 异常日志落盘（能力：工具控制器 → `ILogger` → `FileLogStore`）。
     *
     * 前端跑在 WebView（浏览器 realm）：**没有文件系统、没有 ctx**，只能经此 RPC 把日志
     * 送到 Node 侧（DSH 进程）落 `~/.dasep/logs/<日期>/app.log`。见 dasep-desktop/src/dsh/log.ts。
     */
    writeLog: 'log/write',
    /** 查询当前生效的全局日志级别（`config/app.json` 的 `logging.level`；前端据此决定 debug 是否入队 RPC）。 */
    getLogLevel: 'log/level',
    /** 推送当前会话沙箱权限档到 Node 侧（skill-guard escalation 归一化用）。 */
    setSandboxMode: 'sandbox/setMode',
    /** 查询当前挂起的授权问答（只读档写/命令工具被拦后，前端轮询弹出授权条）。 */
    approvalPending: 'approval/pending',
    /** 回应一次授权问答（前端点「授权 / 禁止操作」）。 */
    approvalRespond: 'approval/respond',
    /** 查询业务审核单（跨天落盘，`ApprovalTask`；前端任务展示 / 等待轮询用）。 */
    approvalTicketList: 'approval/ticket-list',
    /**
     * 查询**最近**审核单（含已通过 / 已驳回 / 已过期，审计与「审批历史」页签用）。
     *
     * 与 `approval/ticket-list` 的分工：那个只给 `pending`（任务中心 / 待审列表），
     * 本方法给 `listRecent(limit)` 的终态单据 —— 否则审批中心永远看不到历史单。
     */
    approvalTicketRecent: 'approval/ticket-recent',
    /**
     * 裁决一张业务审核单（本地审批中心「通过 / 驳回」）。
     *
     * 与 `approval/respond`（回合内内存授权条）**不是一回事**：那个是 120s 内存 pending，
     * 这个是落盘单据的状态推进（乐观锁 + 一次性消费）。
     */
    approvalTicketRespond: 'approval/ticket-respond',
    /** 查询当前挂起的模型问询（host answerer 接管 user-questions/request 后挂起，前端轮询弹层）。 */
    userQuestionPending: 'user-question/pending',
    /** 提交答案 / 跳过一次模型问询（settle 同进程 pending，解除模型工具等待）。 */
    userQuestionRespond: 'user-question/respond',
    /**
     * 按 table 坐标取业务表的数据行（全域数映表格页用）。
     *
     * ⚠️ 实现**不在** dasep-core（core 与业务数据层解耦），而是 `dasep-desktop/host/dasep-tools.ts`
     * 的本地扩展方法：与 `dasep_table_list` 工具**同进程、同一份 `queryTable`**。
     * 前端若直接读自己那份 fixture，会与「审批通过后自动执行」写的数据分叉
     * （浏览器内存 ≠ DSH 进程内存），故列表行一律走这里。
     */
    tableQuery: 'table/query',
} as const

/** logs/uploadDay 请求参数（信封 payload.args）。日期支持 2026-10-07 / 2026-10-7 / 2026/10/7。 */
export interface UploadDayLogsArgs {
    date: string
}

/** fs/revealPath 请求参数（信封 payload.args）。 */
export interface RevealPathArgs {
    /** 宿主文件系统绝对路径（目录或文件）。 */
    path: string
}

/**
 * fs/revealPath 结果。
 *
 * **不**复用 DSH 的 `session/openWorkspacePath`：那条链路的 Windows 实现把原生进程
 * 以 `windowsHide: true`（= `SW_HIDE`）拉起，Explorer 窗口被隐藏创建 —— 进程起来了、
 * 还回 `{opened:true}`，屏幕上却什么都没有（症状：「点了没反应」）。本方法自己起进程。
 */
export interface RevealPathResult {
    /** 调用是否成功（路径不存在 / 平台不支持 / 命令非 0 退出 → false）。 */
    ok: boolean
    /** 是否已把目标交给文件管理器（成功时 true）。 */
    opened: boolean
    /** 原始路径（回显，便于前端提示与排障）。 */
    path: string
    /** 实际执行的命令（如 `explorer.exe /select,E:\x`），便于日志定位。 */
    command?: string
    /** 失败原因（`ok` 为假时给出）。 */
    error?: string
}

/* ── log/write：前端（WebView）日志落盘 ───────────────────────────────────────
 * 「前端所有操作（增 / 删 / 改 / 配置）+ catch 异常」都要能落到 .dasep 日志里。
 * 前端没有 fs、没有 ctx，只有 HTTP/RPC 一条通道能到 Node 侧，故设此方法：
 *   前端 uiLogger(...) → 批量节流 → RPC `dasep/log/write` → 工具控制器 → ILogger → FileLogStore
 * ------------------------------------------------------------------------- */

/** 前端日志等级（与 {@link ILogger} 对齐；前端用不到 trace，不收）。 */
export type DasepLogLevel = 'debug' | 'info' | 'warn' | 'error'

/** log/level 结果：当前生效的全局日志级别（`config/app.json` 的 `logging.level`）。 */
export interface GetLogLevelResult {
    level: DasepLogLevel
}

/**
 * 一条前端日志。
 *
 * **必带定位三件套**（用户要求「日志信息需要包含操作、所在文件类方法」）：
 * `scope`（归属模块）+ `op`（操作：add/remove/update/config…）+ `where`（文件#方法）。
 * 三者都会并入落盘行的结构化字段，便于检索。
 */
export interface DasepLogEntry {
    level: DasepLogLevel
    /** 归属 scope，建议 `dasep-ui.<模块>`（如 `dasep-ui.settings`）。 */
    scope: string
    /** 人读消息。 */
    message: string
    /** 结构化字段；`Error` 已由前端展开为 `{name, message, stack}`。 */
    fields?: Record<string, unknown>
    /** 操作名（增 / 删 / 改 / 配置 / 打开…），便于检索。 */
    op?: string
    /** 所在文件 / 类 / 方法（如 `settings/ModelSettings.tsx#addModel`）。 */
    where?: string
    /** 前端产生时刻（ms）；缺省由宿主补 `Date.now()`。 */
    ts?: number
}

/** log/write 请求参数（信封 payload.args）。 */
export interface DasepLogWriteArgs {
    entries: DasepLogEntry[]
}

/** log/write 结果（不抛：落盘失败只回 `ok:false` + 原因，不影响前端主流程）。 */
export interface DasepLogWriteResult {
    ok: boolean
    /** 实际写入条数。 */
    written: number
    /** 失败原因（`ok` 为假时给出）。 */
    error?: string
}

/** 工具 API 统一请求信封（与 DSH client-request 同构，页面侧调用此格式）。 */
export interface DshToolsRequestEnvelope {
    type: 'client-request'
    rpcId: string
    /** 形如 `dasep/logs/uploadDay`（channel 前缀见 {@link DASEP_TOOLS_CHANNEL}）。 */
    method: string
    payload: { args: Record<string, unknown> }
}

/** 工具 API 统一响应信封（与 DSH server-response 同构：result 为 {ok,value} 或 {ok:false,error}）。 */
export interface DshToolsResponseEnvelope<T = unknown> {
    type: 'server-response'
    rpcId: string
    result:
        | { ok: true; value: T }
        | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }
}

/* ── approval/pending + approval/respond：只读档授权问答 ────────────────────────
 * 模型在只读档调用写/命令类工具 → skill-guard pre-execute 返回 ask →
 * dasep-approval answerer 挂 pending（approval-store）→ 前端轮询本方法取到 →
 * 输入框下方弹出授权条（工具名 + 原因 + 授权 / 禁止操作）→ 点按钮回应。
 * 授权 = 当前模型回合内写/命令放行；禁止 = 本回合不再询问、模型收到拒绝即停。
 * ------------------------------------------------------------------------- */

/** approval/pending 请求参数（可只取某会话；省略 = 全部）。 */
export interface ApprovalPendingArgs {
    /** 只查该会话的挂起授权（前端按当前会话过滤）。 */
    sessionId?: string
}

/** approval/respond 请求参数。 */
export interface ApprovalRespondArgs {
    /** 授权请求 id（来自 approval/pending 返回）。 */
    id: string
    /** true=授权（允许本次操作，本回合后续写/命令放行）；false=禁止操作（本回合停止询问）。 */
    allow: boolean
    /**
     * 回应方所属会话（2026-10-29 归属校验）：给了就必须与该 ask 的 sessionId 一致，
     * 不一致 → 不消费（防「A 会话的授权条批掉 B 会话的请求」这类串台）。
     * 省略 = 不做归属校验（任务中心的全局汇总入口用；单会话 UI 必须带）。
     */
    sessionId?: string
    /**
     * 记忆档位（2026-11-10 第三个选项「始终允许」）：`'session'` = 本会话内跨回合不再询问
     * 同类操作。省略 = 只写回合记忆（老行为）。仅对策略询问（scope='turn'）生效，
     * 沙箱提权（scope='once'）会被后端静默忽略。不落盘、不跨会话、不跨进程重启。
     */
    remember?: 'session'
}

/** approval/respond 结果（不抛：id 不存在时 ok=false）。 */
export interface ApprovalRespondResult {
    ok: boolean
    /** 是否已消费（false = 该请求已超时/已回应/从未存在/不属于该会话）。 */
    consumed: boolean
    /** 未消费原因（仅 ok=false 时给）。 */
    error?: string
    /** 机器可读的未消费原因：not-found=已失效；session-mismatch=归属不符（该 ask 仍挂起）。 */
    reason?: 'not-found' | 'session-mismatch'
}

/* ── approval/ticket-list：业务审核单（跨天落盘，§6.5 ApprovalTask）───────────
 * 闸门判定为 approve → 建单落盘（dasep_approval_task）→ 回合正常结束 →
 * 前端轮询本方法取到单据 → 任务展示 / 等待审批（pending 持续可见）。
 * 与 approval/pending（回合内内存授权条）**是两回事**：共用 UI，模型不合并。
 * ------------------------------------------------------------------------- */

/** approval/ticket-list 请求参数（可只取某会话；省略 = 全部待审，任务中心汇总）。 */
export interface ApprovalTicketListArgs {
    /** 只查该会话的单据；省略 = 全部待审。 */
    sessionId?: string
}

/** approval/ticket-list 结果。 */
export interface ApprovalTicketListResult {
    /** 单据列表（按 `askedAt` 倒序；含已裁决 / 已过期，前端按状态渲染）。 */
    tickets: readonly ApprovalTask[]
}

/* ── approval/ticket-recent：最近审核单（含终态，审批中心「我发起的 / 审批历史」）── */

/** approval/ticket-recent 请求参数。 */
export interface ApprovalTicketRecentArgs {
    /** 最多取多少条（默认 100，钳到 1..500）。 */
    limit?: number
}

/* ── approval/ticket-respond：裁决一张业务审核单 ───────────────────────────── */

/** approval/ticket-respond 请求参数。 */
export interface ApprovalTicketRespondArgs {
    /** 单据 id（`ApprovalTask.taskId`，不是人读单号）。 */
    taskId: string
    /** `true` = 通过；`false` = 驳回。 */
    approve: boolean
    /** 审核意见（可选，写进 `decision.comment`）。 */
    comment?: string
    /** 审核人 userId（本地无登录态可省略 ⇒ `'local'`）。 */
    by?: string
}

/** approval/ticket-respond 结果。 */
export interface ApprovalTicketRespondResult {
    /** 是否裁决成功（乐观锁失败 / 单据已非 pending ⇒ false）。 */
    ok: boolean
    /** 裁决后的状态（`ok=false` 时给当前状态，前端据此提示「已被处理 / 已过期」）。 */
    status?: ApprovalTask['status']
    /** 失败原因（人话，可直接展示）。 */
    error?: string
    /**
     * ★ 批准后**自动执行**的结果（`approve=true` 且 `ok=true` 时给）。
     *
     * 「通过」与「执行」是同一次请求里的两步（见 `host/dasep-tools.ts#attachApprovalEffect`）：
     * 用户不需要再回会话发一次指令。`executed=false` 表示没有执行（已执行过 / 该单不可自动执行 /
     * 执行失败），`message` 里是原因 —— 前端必须展示出来，不能让审批人以为改过了。
     */
    effect?: ApprovalEffectResult
}

/* ── approval/ticket-delete：彻底删除一张审核单记录（审批中心行尾红色按钮）────── */

/** approval/ticket-delete 请求参数。 */
export interface ApprovalTicketDeleteArgs {
    /** 单据 id（`ApprovalTask.taskId`，不是人读单号）。 */
    taskId: string
}

/** approval/ticket-delete 结果。 */
export interface ApprovalTicketDeleteResult {
    /** 是否真的删掉了（单据已不存在 ⇒ false）。 */
    ok: boolean
    /** 失败原因（人话，可直接展示）。 */
    error?: string
}

/* ── fs/readAttachment：读取 DSH 附件内容（附件卡片预览 / 打开所在目录） ───────── */

/** fs/readAttachment 请求参数（信封 payload.args）。 */
export interface ReadAttachmentArgs {
    /** DSH 附件引用（`sha256:<64hex>`，见 message content 的 file/image 块 attachmentId）。 */
    attachmentId: string
}

/** fs/readAttachment 结果（**不抛**：`ok:false` 时 `error` 带原因）。 */
export interface ReadAttachmentResult {
    ok: boolean
    /** 回显附件引用。 */
    attachmentId: string
    /** resolve 出的宿主绝对路径（失败时可能为空）。 */
    path: string
    /** 附件展示名（由 attachmentId 派生或调用方传入；失败时为空）。 */
    name: string
    /** 字节数（stat 成功时给出）。 */
    size: number
    /** 文件修改时间（epoch ms，= 附件"创建/生成时间"，stat 成功时给出）。 */
    mtimeMs: number
    /** 推断的 MIME 类型（按扩展名/内容嗅探；未知为空）。 */
    mime: string
    /** 文件内容 base64（文本/图片预览用；超限或非可读时省略）。 */
    base64?: string
    /** 失败原因（`ok` 为假时给出）。 */
    error?: string
}

/* ── fs/openFileAtLine：打开本地文件（可选定位到行，本地链接 #L24 语义） ───────── */

/** fs/openFileAtLine 请求参数（信封 payload.args）。 */
export interface OpenFileAtLineArgs {
    /** 宿主绝对路径。 */
    path: string
    /** 目标行号（≥1）；缺省/无效则不定位、仅打开。 */
    line?: number
}

/** fs/openFileAtLine 结果（**不抛**：`ok:false` 时 `error` 带原因）。 */
export interface OpenFileAtLineResult {
    ok: boolean
    /** 是否已把文件交给某个应用（VS Code / 默认应用；成功时 true）。 */
    opened: boolean
    /** true=经编辑器（VS Code --goto）定位到行；false=默认应用打开（无法定位行）。 */
    viaEditor: boolean
    /** 回显路径。 */
    path: string
    /** 回显行号（若有）。 */
    line?: number
    /** 实际执行命令（便于日志定位）。 */
    command?: string
    /** 失败 / 无法定位原因（`ok:false` 或 `viaEditor:false` 时说明）。 */
    error?: string
}

/* ── fs/readLocalFile：按宿主绝对路径读任意本地文件（消息里本地图片链接缩略图用） ── */

/** fs/readLocalFile 请求参数（信封 payload.args）。 */
export interface ReadLocalFileArgs {
    /** 宿主绝对路径（调用方负责把相对 cwd 的路径 resolve 成绝对路径）。 */
    path: string
}

/**
 * fs/readLocalFile 结果（**不抛**：`ok:false` 时 `error` 带原因）。
 *
 * 形状与 {@link ReadAttachmentResult} 对齐，前端可复用同一套图片/文本预览分支；
 * 区别仅在入参是任意绝对路径而非 DSH 附件引用。
 */
export interface ReadLocalFileResult {
    ok: boolean
    /** 回显路径。 */
    path: string
    /** 文件名（basename，前端卡片标题用）。 */
    name: string
    /** 字节数（stat 成功时给出）。 */
    size: number
    /** 文件修改时间（epoch ms）。 */
    mtimeMs: number
    /** 推断的 MIME 类型（按扩展名；未知为空）。 */
    mime: string
    /** 文件内容 base64（图片/文本预览用；超限或二进制类型时省略）。 */
    base64?: string
    /**
     * 大小超限标记（图片 > 10MB / 文本 > 256KB 时：ok 仍为 true，但不回 base64）；
     * 前端据此降级为普通文件按钮，不发图。
     */
    tooLarge?: boolean
    /** 失败原因（`ok` 为假时给出）。 */
    error?: string
}
