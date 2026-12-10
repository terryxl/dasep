/**
 * DASEP 工具 API 控制器（dasep-core / tools）——壳 UI ↔ 桌面后台能力的统一出口。
 *
 * 形态仿 DSH 的 channel/method 组织（`dasep` + `logs/uploadDay` 等），但**独立实现**
 * （不依赖 DSH 运行时 / ctx.http / @Remote）：返回方法表，由 DSH 插件薄装配挂到
 * webserver 的 `/api/dasep/*`；同一控制器未来也可被 Tauri IPC 等其它宿主复用。
 * 新增功能：本文件加一个方法实现即可（契约先在 common/types/dsh-tools.types.ts 声明）。
 */
import { type ApprovalAskView, type ApprovalPendingArgs, type ApprovalRespondArgs, type ApprovalRespondResult, type ApprovalTask, type ApprovalTicketListArgs, type ApprovalTicketListResult, type ApprovalTicketRecentArgs, type ApprovalTicketRespondArgs, type ApprovalTicketRespondResult, type DasepLogEntry, type DasepLogWriteArgs, type DasepLogWriteResult, type GetLogLevelResult, type IApprovalTaskStore, type ILogger, type OpenFileAtLineArgs, type OpenFileAtLineResult, type PermissionScope, type ReadAttachmentArgs, type ReadAttachmentResult, type ReadLocalFileArgs, type ReadLocalFileResult, type RevealPathArgs, type RevealPathResult, type UploadDayLogsArgs, type UploadDayLogsResult, DASEP_TOOLS_CHANNEL, DASEP_TOOLS_METHODS, getDefaultLogger, listPendingApprovals, matchesApprover, normalizeLogConfig, respondApproval, setSandboxMode } from '@dasep-ai/common'
import {
    listPendingUserQuestions, respondUserQuestion, getUserQuestionStoreDiagnostics,
    type UserQuestionAskView, type UserQuestionPendingArgs,
    type UserQuestionRespondArgs, type UserQuestionRespondResult,
} from '@dasep-ai/common'
import { uploadDayLogsToSaaS } from '../logs/upload.ts'
import { revealPath } from './reveal-path.ts'
import { readAttachment } from './attachment-read.ts'
import { readLocalFile } from './read-local-file.ts'
import { openFileAtLine } from './open-file-at-line.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface DasepToolsControllerOptions {
    /** 配置目录（dev=仓库 config / prod=~/.dasep/config；DSH 进程经 dev-all 注入 DASEP_CONFIG_DIR）。 */
    configDir?: string
    /** 日志器（未提供回落 console）。 */
    logger?: ILogger
    /**
     * 业务审核单 DAO 取用器（**惰性**：每次调用时读，未就绪返回 null）。
     * 由 dasep-desktop/host/dasep-tools.ts 装配时传入 `getApprovalTaskStore`；
     * 未提供 = approval/ticket-list 报「未初始化」（不挂死其它方法）。
     */
    getApprovalTaskStore?: () => IApprovalTaskStore | null
    /**
     * 当前裁决主体的权限范围（**惰性**取用，未提供 / 返回 `undefined` = 不校验审核人）。
     *
     * 用途：`approval/ticket-respond` 是**跨模块**通用通道（任务中心 / 审批中心页都走它），
     * 若不校验审核人，任何登录用户都能批别人名下的单 —— 与业务模块自身通道
     *（`dasep.business.approval` 带「审核人不是你」校验）口径不一致。
     *
     * 校验口径刻意保守：**只有单据带 `approver.resolved` 时才校验**；旧单 / 非业务模块的单
     * 没有该字段 ⇒ 照旧放行（与模块侧"旧单不隐藏"同口径）。
     */
    getCurrentApprovalScope?: () => PermissionScope | undefined
}

export interface DasepToolsController {
    /** channel 名（契约见 common DASEP_TOOLS_CHANNEL，与 DSH 风格一致）。 */
    channel: typeof DASEP_TOOLS_CHANNEL
    /** 方法表：key = `<namespace>/<method>`（契约见 common DASEP_TOOLS_METHODS，单一事实源）。 */
    methods: {
        [DASEP_TOOLS_METHODS.uploadDayLogs]: (args: UploadDayLogsArgs) => Promise<UploadDayLogsResult>
        [DASEP_TOOLS_METHODS.revealPath]: (args: RevealPathArgs) => Promise<RevealPathResult>
        [DASEP_TOOLS_METHODS.writeLog]: (args: DasepLogWriteArgs) => Promise<DasepLogWriteResult>
        [DASEP_TOOLS_METHODS.getLogLevel]: (args?: Record<string, never>) => Promise<GetLogLevelResult>
        [DASEP_TOOLS_METHODS.readAttachment]: (args: ReadAttachmentArgs) => Promise<ReadAttachmentResult>
        [DASEP_TOOLS_METHODS.openFileAtLine]: (args: OpenFileAtLineArgs) => Promise<OpenFileAtLineResult>
        [DASEP_TOOLS_METHODS.readLocalFile]: (args: ReadLocalFileArgs) => Promise<ReadLocalFileResult>
        [DASEP_TOOLS_METHODS.setSandboxMode]: (args: { mode: string; sessionId?: string }) => Promise<{ ok: boolean; mode: string }>
        [DASEP_TOOLS_METHODS.approvalPending]: (args: ApprovalPendingArgs) => Promise<readonly ApprovalAskView[]>
        [DASEP_TOOLS_METHODS.approvalRespond]: (args: ApprovalRespondArgs) => Promise<ApprovalRespondResult>
        [DASEP_TOOLS_METHODS.approvalTicketList]: (args: ApprovalTicketListArgs) => Promise<ApprovalTicketListResult>
        [DASEP_TOOLS_METHODS.approvalTicketRecent]: (args: ApprovalTicketRecentArgs) => Promise<ApprovalTicketListResult>
        [DASEP_TOOLS_METHODS.approvalTicketRespond]: (args: ApprovalTicketRespondArgs) => Promise<ApprovalTicketRespondResult>
        [DASEP_TOOLS_METHODS.userQuestionPending]: (args: UserQuestionPendingArgs) => Promise<readonly UserQuestionAskView[]>
        [DASEP_TOOLS_METHODS.userQuestionRespond]: (args: UserQuestionRespondArgs) => Promise<UserQuestionRespondResult>
    }
}

/** 创建工具 API 控制器（能力实现；每个方法内部 catch 落日志带 stack，不抛）。 */
export function createDasepToolsController(opts: DasepToolsControllerOptions = {}): DasepToolsController {
    // 日志统一走 ILogger（注入优先，缺省回落进程级默认 logger）；不带裸 console。
    const { configDir } = opts
    const logger = opts.logger ?? getDefaultLogger('dasep-tools')

    /**
     * 「这张单该不该出现在**待我审批**里」——与裁决侧完全同一口径（`matchesApprover`）。
     *
     * 只看单据自带的 `approver.resolved`：没有该字段（旧单 / 非业务模块单）⇒ 可见；
     * 未注入主体 / 主体取不到 ⇒ 可见（宁可多显示，不隐藏数据；裁决侧另有硬校验兜底）。
     *
     * ⚠️ 只用于 `ticket-list`（待审汇总）。`ticket-recent` 是**审计视角**（我发起的 /
     * 审批历史），过滤掉"别人批的我的单"会让历史缺页，故不过滤。
     */
    const visibleToMe = (task: ApprovalTask): boolean => {
        const resolved = task.approver?.resolved ?? []
        if (resolved.length === 0) return true
        const scope = opts.getCurrentApprovalScope?.()
        if (scope === undefined) return true
        return matchesApprover(resolved, scope)
    }

    /**
     * 取「某 scope」的 logger。
     *
     * 为什么不用构造期的 `logger`：`log/write` 是**前端**日志入口，scope 由前端按模块给
     * （`dasep-ui.<模块>`），必须逐条派生；且要**惰性**解析 —— DSH 进程的进程级默认 logger
     * 由 `dasep-logging` 插件在启动早期绑定，构造期过早解析会缓存住 console 兜底。
     *
     * 派生约定：`dasep-` 前缀视为绝对 scope（不叠加父前缀），否则相对拼到父 scope 下。
     */
    const loggerFor = (scope: string): ILogger => {
        const s = scope.trim() || 'dasep-ui'
        return opts.logger ? opts.logger.child(s) : getDefaultLogger(s)
    }

    return {
        channel: DASEP_TOOLS_CHANNEL,
        methods: {
            [DASEP_TOOLS_METHODS.uploadDayLogs]: async (args) => {
                const date = typeof args?.date === 'string' && args.date.trim() !== '' ? args.date.trim() : ''
                if (!date) {
                    const error = new Error('缺少参数 date（如 2026-10-07）')
                    const msg = `[dasep-tools] logs/uploadDay 参数错误：${error.stack ?? error.message}`
                    logger.warn(msg)
                    return {
                        ok: false,
                        compressed: false,
                        uploaded: false,
                        dateKey: '',
                        logDir: '',
                        dirExists: false,
                        archivePath: '',
                        tool: undefined,
                        bytes: 0,
                        error: error.message,
                    }
                }
                // 压缩 + 上传全链路（失败不抛，结果结构见 common UploadDayLogsResult）
                return uploadDayLogsToSaaS(date, { configDir, logger })
            },
            // 在宿主机文件管理器里定位一个路径（侧栏「打开所在文件夹」）。
            // 实现见 tools/reveal-path.ts —— 关键差异是自己起进程时用 windowsHide:false，
            // 不像 vendor 那样把 Explorer 窗口隐藏创建（那就是「点了没反应」的成因）。
            [DASEP_TOOLS_METHODS.revealPath]: async (args) => {
                const path = typeof args?.path === 'string' ? args.path : ''
                const result = await revealPath(path)
                if (!result.ok) {
                    // 失败不抛（信封层照旧 ok:true 回传结果结构），但落一条日志便于排障。
                    logger.warn(`[dasep-tools] fs/revealPath 未成功：path=${path} err=${result.error ?? '未知'}`)
                }
                return result
            },
            // 读取 DSH 附件内容（附件卡片预览 / 打开所在目录的前端数据源）。
            // 能力在 tools/attachment-read.ts；attachmentId → sha256 内容寻址路径。
            [DASEP_TOOLS_METHODS.readAttachment]: async (args) => {
                const result = await readAttachment(args ?? { attachmentId: '' })
                if (!result.ok) {
                    logger.warn(`[dasep-tools] fs/readAttachment 未成功：id=${result.attachmentId} err=${result.error ?? '未知'}`)
                }
                return result
            },
            // 打开本地文件（可选定位到行）：本地链接 #L24/#L24-L30 语义。
            // 能力在 tools/open-file-at-line.ts；VS Code --goto 优先，fallback 默认应用打开。
            [DASEP_TOOLS_METHODS.openFileAtLine]: async (args) => {
                const path = typeof args?.path === 'string' ? args.path : ''
                const result = await openFileAtLine(args ?? { path: '', line: undefined })
                if (!result.ok) {
                    logger.warn(`[dasep-tools] fs/openFileAtLine 未成功：path=${path} err=${result.error ?? '未知'}`)
                } else if (result.line && !result.viaEditor) {
                    logger.warn(`[dasep-tools] fs/openFileAtLine 已用默认应用打开（未定位行）：path=${path}:${result.line}`)
                }
                return result
            },
            // 读任意本地文件（消息 markdown 里的本地图片链接 → 缩略图卡片数据源）。
            // 能力在 tools/read-local-file.ts；图片 10MB / 文本 256KB 上限，超限 tooLarge=true。
            [DASEP_TOOLS_METHODS.readLocalFile]: async (args) => {
                const result = await readLocalFile(args ?? { path: '' })
                if (!result.ok) {
                    logger.warn(`[dasep-tools] fs/readLocalFile 未成功：path=${result.path} err=${result.error ?? '未知'}`)
                } else if (result.tooLarge) {
                    logger.debug(`[dasep-tools] fs/readLocalFile 文件过大已降级：path=${result.path} size=${result.size}`)
                }
                return result
            },
            // 推送当前会话沙箱档到 Node 侧（skill-guard escalation 归一化读此值）。
            // sessionId 有值 = 只改这个会话（2026-10-29 起 store 按会话存，一档不再全放）；
            // 不传 = 改默认档（首条提问前会话未建 / 设置页写默认）。
            [DASEP_TOOLS_METHODS.setSandboxMode]: async (args) => {
              const mode = typeof args?.mode === 'string' ? args.mode : ''
              const sessionId = typeof args?.sessionId === 'string' && args.sessionId !== '' ? args.sessionId : undefined
              const applied = setSandboxMode(mode, sessionId)
              logger.debug(`[dasep-tools] sandbox/setMode → ${applied}（session=${sessionId ?? '默认档'}）`)
              return { ok: true, mode: applied }
            },
            // 查询挂起的授权问答（只读档写/命令工具被拦后，前端轮询弹出授权条）。
            // 能力在 approval-store（同进程单例：answerer 写、这里读）。
            [DASEP_TOOLS_METHODS.approvalPending]: async (args) => {
              const sessionId = typeof args?.sessionId === 'string' && args.sessionId !== '' ? args.sessionId : undefined
              const list = listPendingApprovals(sessionId)
              if (list.length > 0) {
                logger.debug(`[dasep-tools] approval/pending 返回 ${list.length} 条（session=${sessionId ?? '*'})`)
              }
              return list
            },
            // 回应一次授权问答：授权 → 本回合写/命令放行；禁止 → 本回合不再询问（模型收到拒绝即停）。
            // remember='session'（第三个选项「始终允许」）→ 额外写会话级记忆，跨回合不再询问。
            // 能力在 approval-store；失败（已超时/已回应/归属不符）不抛，回 ok:false。
            [DASEP_TOOLS_METHODS.approvalRespond]: async (args) => {
              const id = typeof args?.id === 'string' ? args.id : ''
              const allow = args?.allow === true
              // 归属校验（2026-10-29）：带 sessionId 时必须是这条 ask 的会话 —— 多会话/多员工
              // 并发下，A 的授权条不能批掉 B 的请求。不带 = 全局汇总入口（任务中心）。
              const sessionId = typeof args?.sessionId === 'string' && args.sessionId !== '' ? args.sessionId : undefined
              // 只认白名单值：老前端 / 任务中心不传 → undefined（回合记忆），不会放宽任何档位。
              const remember = args?.remember === 'session' ? 'session' as const : undefined
              if (id === '') {
                return { ok: false, consumed: false, error: '缺少参数 id' }
              }
              const result = respondApproval(id, allow, sessionId, remember)
              // info（非 debug）：这是「用户点击授权 → 后端是否真的消费」的唯一后端证据。
              logger.info(`[dasep-tools] approval/respond id=${id} allow=${allow} remember=${remember ?? 'turn'} ok=${result.ok}${result.ok ? '' : ` reason=${result.reason}`}（session=${sessionId ?? '全局'}）`)
              if (!result.ok) {
                return result.reason === 'session-mismatch'
                  ? { ok: false, consumed: false, reason: 'session-mismatch' as const, error: '该授权请求不属于当前会话，已忽略（请在该会话内操作）' }
                  : { ok: false, consumed: false, reason: 'not-found' as const, error: '该授权请求已超时或已回应' }
              }
              return { ok: true, consumed: true }
            },
            // 查询挂起的模型问询（host answerer 写、这里读；同进程 pending 表）。
            [DASEP_TOOLS_METHODS.userQuestionPending]: async (args) => {
              const sessionId = typeof args?.sessionId === 'string' && args.sessionId !== '' ? args.sessionId : undefined
              const list = listPendingUserQuestions(sessionId)
              // 2026-12-09：只在「真有卡」时打 info（有卡必然对应一次问询，量极小；无卡时
              // 轮询每 2~3s 一次，绝不能刷屏）。带 storeTag / instanceTag：与 chooser 侧挂卡
              // 日志对比，两侧 storeTag 一致 = globalThis 单例生效，前端这张卡确实可见。
              if (list.length > 0) {
                const diag = getUserQuestionStoreDiagnostics()
                logger.info('[dasep-tools] user-question/pending 返回 ' + list.length + ' 条（session=' + (sessionId ?? '*') + '）' +
                  ' diag=' + JSON.stringify(diag))
              }
              return list
            },
            // 提交答案 / 跳过：answer=null 或 skip=true 都按「跳过」settle，模型工具解除等待。
            [DASEP_TOOLS_METHODS.userQuestionRespond]: async (args) => {
              const id = typeof args?.id === 'string' ? args.id : ''
              const sessionId = typeof args?.sessionId === 'string' && args.sessionId !== '' ? args.sessionId : undefined
              if (id === '') {
                return { ok: false, consumed: false, reason: 'bad-args' as const, error: '缺少参数 id' }
              }
              const answer = args?.skip === true ? null : (args?.answer ?? null)
              const result = respondUserQuestion(id, answer, sessionId)
              // 2026-12-09：respond 是「真人是否真的答掉这张卡」的唯一后端证据，带诊断快照：
              // not-found 且 storeTag 与挂卡侧不同 ⇒ 多实例分裂仍存在（或卡已超时被清）。
              logger.info('[dasep-tools] user-question/respond id=' + id + ' ok=' + result.ok +
                (result.ok ? '' : ' reason=' + (result.reason ?? '')) +
                ' diag=' + JSON.stringify(getUserQuestionStoreDiagnostics()))
              return result
            },
            // 查询业务审核单（跨天落盘，ApprovalTask；前端任务展示 / 等待轮询）。
            // 能力在 dasep_approval_task 表（host/dasep-approval-store 持有的 DAO）；
            // 省略 sessionId = 全部待审（任务中心汇总）。惰性过期由 DAO 读时完成。
            [DASEP_TOOLS_METHODS.approvalTicketList]: async (args) => {
              const store = opts.getApprovalTaskStore?.()
              if (store === null || store === undefined) {
                // 审批单存储未就绪：明确报错（前端显示「审批服务未就绪」），不静默返回空表。
                throw new Error('[dasep-tools] 审批单存储未初始化（dasep-approval-store 未就绪）')
              }
              const sessionId = typeof args?.sessionId === 'string' && args.sessionId !== '' ? args.sessionId : undefined
              // 全局待审汇总（任务中心 / 审批中心「待我审批」）：按审核人过滤 —— 否则会看到
              // 一堆不属于自己的单（点了也会被 respond 拒），像是"按钮没反应"。
              // 指定 sessionId 时是"这个会话里的单"，不做过滤（会话内本就都是自己发起的）。
              const raw = sessionId === undefined ? await store.listPending() : await store.listBySession(sessionId)
              const tickets = sessionId === undefined ? raw.filter(visibleToMe) : raw
              logger.debug(`[dasep-tools] approval/ticket-list 返回 ${tickets.length} 条（session=${sessionId ?? '*'}，原始 ${raw.length} 条）`)
              return { tickets }
            },
            /**
             * 查询**最近**审核单（全部状态：pending / approved / rejected / expired）。
             *
             * 为什么必须有这一条：`approval/ticket-list` 不传 sessionId 时走的是
             * `listPending()`（**只有待审**），审批中心一裁决完，单据就从列表里消失，
             * 「我发起的 / 审批历史」两个页签无数据可渲染。`listRecent` 能力 DAO 早就有，
             * 这里把它接到 RPC（读时惰性置过期，按发起时刻倒序）。
             */
            [DASEP_TOOLS_METHODS.approvalTicketRecent]: async (args) => {
              const store = opts.getApprovalTaskStore?.()
              if (store === null || store === undefined) {
                throw new Error('[dasep-tools] 审批单存储未初始化（dasep-approval-store 未就绪）')
              }
              const raw = typeof args?.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 100
              const limit = Math.min(Math.max(Math.trunc(raw), 1), 500)
              const tickets = await store.listRecent(limit)
              logger.debug(`[dasep-tools] approval/ticket-recent 返回 ${tickets.length} 条（limit=${limit}）`)
              return { tickets }
            },
            /**
             * 裁决一张业务审核单（本地审批中心「通过 / 驳回」）。
             *
             * 三步，缺一不可：
             * 1. `get(taskId)` 拿**当前** `revision`（乐观锁期望值 —— 领域对象上已透出）；
             * 2. 只允许裁决 `pending`（已批 / 已拒 / 已过期 ⇒ 报当前状态，不覆盖历史裁决）；
             * 3. `updateStatus` 带 revision：并发裁决只胜一次，失败即「请刷新」。
             *
             * ⚠️ 本方法**只改单据状态**：批准后的自动执行不在这里 —— core 与业务数据层解耦，
             * 执行器由宿主注入（本地 = `dasep-desktop/host/dasep-approval-runner.ts`，
             * 逻辑在 `dasep-common/effect-runner`）。宿主在 `approval/ticket-respond` 响应前
             * 串行调用 runner，把执行结果并入同一响应 ⇒ 用户**不需要**再发一次指令。
             * C3d 短路（`findLive`）仍保留为兜底：两条路靠 `consumedAt` 收口，不会重复执行。
             */
            [DASEP_TOOLS_METHODS.approvalTicketRespond]: async (args) => {
              const store = opts.getApprovalTaskStore?.()
              if (store === null || store === undefined) {
                throw new Error('[dasep-tools] 审批单存储未初始化（dasep-approval-store 未就绪）')
              }
              const taskId = typeof args?.taskId === 'string' ? args.taskId.trim() : ''
              if (taskId === '') return { ok: false, error: '缺少 taskId' }
              const task = await store.get(taskId)
              if (task === undefined) return { ok: false, error: '审核单不存在（可能已被清理）' }
              if (task.status !== 'pending') {
                return { ok: false, status: task.status, error: `该单已是「${task.status}」状态，无需再次处理` }
              }
              // ★ 审核人校验（跨模块统一口径）：只有单据带 approver 时才拦；
              //   未注入主体 / 主体取不到 ⇒ 不拦（避免旧环境与无身份场景把通道锁死）。
              const scope = opts.getCurrentApprovalScope?.()
              const resolved = task.approver?.resolved ?? []
              if (resolved.length > 0 && scope !== undefined && !matchesApprover(resolved, scope)) {
                  logger.warn('裁决被拒：当前主体不是该单审核人', {
                    where: 'dasep-core/src/tools/dasep-tools-controller.ts#approvalTicketRespond',
                    fields: { ticketCode: task.ticketCode, approver: resolved, userId: scope.userId ?? '' },
                  })
                  return { ok: false, status: task.status, error: '这张单的审核人不是你，不能裁决' }
              }
              const status = args.approve === true ? 'approved' : 'rejected'
              // 裁决人落库：显式传入优先；其次当前主体（审计要能看出"谁批的"）；最后兜底 `local`
              const by =
                typeof args.by === 'string' && args.by !== ''
                  ? args.by
                  : scope?.userId !== undefined && scope.userId !== ''
                    ? scope.userId
                    : 'local'
              const decision = {
                by,
                at: new Date().toISOString(),
                outcome: args.approve === true ? ('approved' as const) : ('rejected' as const),
                source: 'local',
                ...(typeof args.comment === 'string' && args.comment !== '' ? { comment: args.comment } : {}),
              }
              const ok = await store.updateStatus(taskId, { status, decision, decisionSource: 'local' }, task.revision)
              logger.info(
                `[dasep-tools] approval/ticket-respond ${task.ticketCode} → ${ok ? status : 'conflict'}（by=${by}）`,
              )
              return ok ? { ok: true, status } : { ok: false, status: task.status, error: '单据已被其他人处理，请刷新' }
            },
            /**
             * 前端日志落盘（WebView 唯一的落盘通道）。
             *
             * 前端（浏览器 realm）没有 fs、没有 ctx，只能经此把「所有操作 + catch 异常」
             * 送到 DSH 进程写 `~/.dasep/logs/<日期>/app.log`。
             * 逐条按 `scope` 派生 logger；`op` / `where` 并入结构化字段（用户要求
             * 「日志要含操作 + 所在文件类方法」）。整批失败不抛（信封回 `ok:false`）。
             */
            [DASEP_TOOLS_METHODS.writeLog]: async (args) => {
                const list: DasepLogEntry[] = Array.isArray(args?.entries) ? args.entries : []
                let written = 0
                try {
                    for (const entry of list) {
                        if (!entry || typeof entry.message !== 'string' || entry.message === '') continue
                        const log = loggerFor(typeof entry.scope === 'string' ? entry.scope : '')
                        const fields: Record<string, unknown> = { ...(entry.fields ?? {}) }
                        if (typeof entry.op === 'string' && entry.op) fields.op = entry.op
                        if (typeof entry.where === 'string' && entry.where) fields.where = entry.where
                        if (typeof entry.ts === 'number' && Number.isFinite(entry.ts)) fields.clientTs = entry.ts
                        const payload = Object.keys(fields).length > 0 ? fields : undefined
                        switch (entry.level) {
                            case 'debug':
                                log.debug(entry.message, payload)
                                break
                            case 'warn':
                                log.warn(entry.message, payload)
                                break
                            case 'error':
                                log.error(entry.message, payload)
                                break
                            default:
                                log.info(entry.message, payload)
                                break
                        }
                        written++
                    }
                    return { ok: true, written }
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error)
                    logger.warn(`[dasep-tools] log/write 落盘失败（已写 ${written} 条）：${message}`)
                    return { ok: false, written, error: message }
                }
            },
            // 当前生效的全局日志级别（config/app.json `logging.level`）。
            // 与 FileLogStore 的 shouldWrite 阈值同一份配置：前端据此把低于阈值的级别
            // （默认 info → debug）只打 console、不入队 RPC，省通道、落盘量由后端同一阈值兜底。
            // 读不到 / 配置非法 → 回落 'info'（与后端默认一致，保证前后端阈值不打架）。
            [DASEP_TOOLS_METHODS.getLogLevel]: async (): Promise<GetLogLevelResult> => {
                try {
                    const dir =
                        opts.configDir ??
                        (typeof process.env.DASEP_CONFIG_DIR === 'string' ? process.env.DASEP_CONFIG_DIR : '')
                    if (dir === '') return { level: 'info' }
                    const raw = JSON.parse(readFileSync(join(dir, 'app.json'), 'utf8')) as {
                        logging?: unknown
                    }
                    // trace 前端不收（RANK 无 trace），映射到 debug（前端最低级）——语义一致：全收。
                    const level = normalizeLogConfig(raw?.logging).level
                    return { level: level === 'trace' ? 'debug' : level }
                } catch {
                    return { level: 'info' }
                }
            },
        },
    }
}
