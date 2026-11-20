/**
 * dasep-prompt —— 在 DSH 侧把默认注入的「Current runtime context」（sandbox / approval
 * 等动态快照）**替换成 DASEP 品牌的一段「DASEP Runtime Permissions」**（cordis 插件，不改 vendor）。
 *
 * 背景：DSH 每次装配系统提示时，把文件沙箱策略（workspace-write）、审批策略
 * （Approval policy: ask）等子系统各自贡献的段拼成一段 `Current runtime context...`
 * 注入给 agent（见 vendor `core/system-prompt` 的 `renderContextSnapshot`）。这段是运行时
 * **动态**生成的，不能作为预设文本固定；但 `system-prompt/assemble` 水瀑允许在装配后
 * 改写 `assembly.contexts` —— 本插件就在这里把它整体换成我们的段。
 *
 * 文本**只有一份**（read-only / workspace-write / danger-full-access 三档共用同一段），
 * 其中的**动态位**在生成时替换（见 {@link buildRuntimeContextText}）：
 *  - **档位名**：取自 `dasep-common` 的 `getSandboxMode()`（由 sandbox-mode-store 内存值驱动；
 *    渲染进程切档经 `dasep/sandbox/setMode` RPC 写入 Node 侧 store）。以前这里写死
 *    `workspace-write`，用户切到只读后文案仍说「可直接增删改文件」⇒ 与真实档位脱钩
 *    （2026-10 只读拦截失效排查），故必须动态取。
 *  - **工作区路径**：2026-11-12 起改为**自有侧插值**真实路径（取自 `agent.session.header.cwd`）。
 *    ⚠️ 新版 vendor 已**删除**内置提示变量 `cwd`（`core/agent-loop` 只注册 `provider` / `model`），
 *    而 `core/system-prompt/lib/index.js:173-175` 的插值是严格校验：未注册变量会在**调模型之前**
 *    让整次装配抛错 —— 2026-11-12 上午「所有提问失败且消息不落盘」即由此而来。官方迁移说明见
 *    `vendor/core/system-prompt/README.zh.md:74,80`。工作目录另由 `session/working-directory` 服务
 *    以 `working-directory:current`（`interpolate:false`）这个 context 提供，本插件会显式保留它
 *    （见 {@link apply}）。
 *    ⇒ 本段**禁止再出现任何变量引用**，写新提示词同理；也不要改 vendor。
 *
 * 文本**不落到 config.yml**：运行时配置文件会被 dev-all / dasep-config 反复读写，不该承载这段
 * 默认；要调整就改这里的生成函数。`RUNTIME_CONTEXT_ENABLED=false` 可恢复 DSH 默认快照。
 *
 * 与 dasep-skill-guard 的 `tools/pre-execute` 拦截保持一致：只读档下写 / 命令类工具会被
 * `{ kind: 'deny' }` **一步硬拦**（不弹授权），模型收到拒绝结果后不应自行重试。
 *
 * ⚠️ 第 5 条（agent 通信）必须**双向**写全：本段是进程级替换、**子代理会话也读得到**，而子代理的
 * 官方用法正是 `send_message({agent_id: <父级>})` 回传结果（见 vendor 子代理系统提示）——只写
 * 「只能发给自己 spawn 的子级」会让子代理该发不发。起因（2026-10-14）：根会话只收到「你好」，
 * 模型却调 `send_message` `agent_id: "user"` → `subagent "user" is unavailable` 并重试一次
 * （弱模型把「回复用户」误判成「给子代理发消息」）；vendor 为 KB cache 前缀稳定**刻意**让工具
 * 目录恒定，把「什么时候不该用」的判断推给了模型，故在提示词里兜一层。
 */

import {
  agentOfAssembleContext,
  CHAT_ONLY_NOTICE,
  resolveTurnCapability,
  sessionIdOf,
  TASK_MODE_RESTORED_NOTICE,
} from './dasep-capability.ts'
import { getSandboxMode, loadPermissionMatrix, type SandboxMode } from '@dasep-ai/common'

export const name = 'dasep-prompt'

/** cordis `inject` 依赖名（vendor 官方注册名，不可改）：拿到 systemPrompt 服务即够用。 */
export const inject = ['systemPrompt']

/** 一次装配里替换进去的自定义 runtime-context 段的稳定名字。 */
const CONTEXT_NAME = 'dasep:runtime-context'

/** 运行时上下文段是否启用（关闭则恢复 DSH 默认的 sandbox/approval 快照）。 */
const RUNTIME_CONTEXT_ENABLED = true

/**
 * 每会话「上一次在提示词里宣告的模式」（进程内，不落盘）。
 *
 * 解决「来回切模式后模型复读旧口径」（2026-10-17 22:13 实测）：仅聊天轮的
 * {@link CHAT_ONLY_NOTICE} 会随答复进入会话历史；切回任务模式后历史里那句话还在，
 * 弱模型会照着它继续说「当前处于仅聊天模式」——尽管本轮提示词与工具都已恢复。
 * 这里记住上次宣告的模式：检测到 chat → task 的切换，就在本轮 contexts 前面**加插一条
 * 「旧说明作废」**（{@link TASK_MODE_RESTORED_NOTICE}），只插切换后第一轮。
 *
 * 反方向（task → chat）不需要：CHAT_ONLY_NOTICE 本身就是完整、自洽的说明。
 * 上限保护：Map 只进不出会随会话数无界增长，超过 {@link ADVERTISED_MAP_MAX} 直接清空
 * （清空的代价只是多插一次修正说明，无正确性影响）。
 */
const ADVERTISED_MAP_MAX = 64
const lastAdvertisedMode = new Map<string, 'chat' | 'task'>()

/**
 * 从装配上下文取当前会话工作空间（建会话时传入，与 vendor working-directory 服务的初始态同源）。
 * 新版 `AssembleContext` 只暴露 `scope` / `signal`，且 cwd 已不再是提示变量，只能从 agent 实例读；
 * 两个可能的挂载点都试一遍，拿不到就返回空串让文案回落到中性描述。
 * 不用 `process.cwd()`（那是 DSH 进程目录，不是会话工作空间）。
 */
function workspaceDirOf(context: unknown): string {
  const c = (context ?? {}) as {
    scope?: { session?: { header?: { cwd?: unknown } } }
    agent?: { session?: { header?: { cwd?: unknown } } }
  }
  for (const a of [c.scope, c.agent]) {
    const v = a?.session?.header?.cwd
    if (typeof v === 'string' && v !== '') return v
  }
  return ''
}

/**
 * 生成「DASEP Runtime Permissions」段。三档共用同一段，只有两处动态位：
 *  - 当前档位（`getSandboxMode()`），本函数内插值；
 *  - 工作区路径：由调用方传入 `workspaceDir`（`agent.session.header.cwd`），**本函数内插值**；
 *    不再依赖任何 DSH 提示变量，取不到时回落成中性描述，绝不写死路径。
 *
 * ⚠️ **提权口径（2026-11-12 改动，替代 2026-10-16 版本）**：
 *
 * 10-16 那版把「需要更高权限」的动作整段推给用户侧 —— 规则 2 写 `never escalate
 * privileges yourself`、规则 3 写 `STOP and ask the user to switch permission mode`。
 * 副作用是：**工作区外删除根本不发起调用**，模型直接回「当前权限为 workspace-write，
 * 我无法代为执行或自行提权」。审批链路（围栏 `approveEscalation` → `approval/request`
 * → 前端审批条）因此从没机会触发，与数字员工的既有口径（那边 11 月已改成「照常发起，
 * 越界由系统弹审批」）也不一致 —— 同一句「删 E:\xxx\111.txt」员工侧弹条、主程序不弹。
 *
 * 现在与员工侧对齐，但又保留 10-16 的护栏（当年失控是模型对**工作区内** edit 也照抄
 * 模板带 `danger-full-access`）：
 *   - 读、以及工作区/临时目录内的写删：**永不**带 `sandbox_permissions`（带了只会白弹一条）；
 *   - 越界写删：**不预判、不自行否决**，正常发起；围栏拒绝后，仅当工具结果明确提示
 *     「带提权参数重试同一次」时，才对**同一次调用**重试一次，且必须带 `justification`；
 *   - 那次重试就是「系统发起的审批」，由真人点「仅本次允许」，一次授权只对一次调用有效。
 * 文案用英文（与既有格式一致）。
 */
/**
 * 生成「DASEP Runtime Permissions」段。读放行是**三档共同前提**，必须每个分支都
 * 显式声明（2026-10-25 实测：模型把规则 1 的「create/edit/delete ONLY within
 * workspace」误读成「读也受限」，对工作区外文件自我否决——即使规则 1 已写
 * "Read access everywhere"）。故：
 *  - 三个分支统一以「读任意路径直接读、无需审批、无需切档」开头；
 *  - 规则 3 只允许「写（create/edit/delete）越界」触发停止，读永不触发。
 */
function buildRuntimeContextText(sessionId?: string, workspaceDir = ''): string {
  // 档位按会话读（2026-10-29：store 已 per-session）；无 sessionId → 默认档。
  const mode: SandboxMode = getSandboxMode(sessionId)

  /**
   * 第 1 条按档位给**写/删边界**（2026-10-19）。
   *
   * 旧文案三档共用一句 "create/edit/delete files ONLY within workspace <cwd>" —— 于是即使
   * 用户切到完全控制（矩阵里 writeOutsideWorkspace = allow、且 danger 档绕过围栏），提示词
   * 仍告诉模型「只能在工作区内删」⇒ 模型对着工作区外的路径自我否决，表现为「切档也没用」。
   *
   * 文案**由矩阵的 `paths.writeOutsideWorkspace` 驱动**，不再 `if (mode === ...)` 硬编码：
   *   allow → 任意路径；deny → 只读；其它（sandbox / 缺省）→ 工作区 + 临时目录。
   * 这样「改矩阵 → 提示词跟着变」，不会出现配置与口径漂移。
   *
   * 另一半真因：fs 工具集**没有 delete 工具**，删文件只能走 shell（rm / Remove-Item），
   * 这一点必须在提示词里点明，否则模型只会回「系统没提供删除工具」（它确实看不到）。
   */
  const outsideWrite = (() => {
    try {
      const v = loadPermissionMatrix().policy?.[mode]?.paths?.writeOutsideWorkspace
      return typeof v === 'string' ? v : ''
    } catch {
      // 加载器本身永不抛；这里只是双保险 → 回落「按档位推断」的文案。
      return ''
    }
  })()
  // 2026-11-12：新版 vendor 不再注册 cwd 提示变量 → 这里自己插值真实路径；取不到时给中性描述，
  // 且 vendor 的 working-directory:current context 会另外提供权威目录文本（见 apply() 的保留逻辑）。
  const workspacePhrase = workspaceDir !== '' ? `workspace ${workspaceDir}` : 'the session working directory'
  const boundaryLine =
    outsideWrite === 'allow'
      ? '1. Reading at ANY path is allowed. Create/edit/delete files at ANY path — deletion goes through shell (rm / Remove-Item, fs has no delete action). No approval, no escalation; do not tell the user to switch mode.'
      : outsideWrite === 'deny'
        ? '1. Reading at ANY path is allowed. No create/edit/delete anywhere — read-only session. Do not attempt or plan writes; if the task needs one, tell the user to switch permission mode.'
        : `1. Reading at ANY path is allowed — no approval, no mode switch. Create/edit/delete ONLY within ${workspacePhrase} and system temp (no fs delete action — use shell rm / Remove-Item). Writes/deletes inside this boundary need NO approval.`

  return [
    'DASEP Runtime Permissions',
    `Current permission: ${mode}`,
    boundaryLine,
    '2. Never add sandbox_permissions / justification for reads, nor for create/edit/delete inside the workspace/temp boundary — those are already allowed and asking for escalation there only pops a pointless prompt.',
    '3. An out-of-boundary write/delete is NOT a reason to refuse on your own: issue the call normally and let the runtime decide (the sandbox fence may reject it). If a tool result explicitly tells you to retry the SAME call with an escalation parameter, do exactly that once — `sandbox_permissions` set to the narrowest wider mode the tool schema offers (`danger-full-access` when the session is `workspace-write`) plus a one-line `justification` naming the exact path and reason. That retry is the system-initiated approval prompt the user answers (one approval covers one call). If the user rejects it, stop and explain what was blocked. Never preemptively tell the user to switch permission mode, and never escalate reads or anything inside the workspace/temp boundary.',
    '4. Per-call approval needed for: destructive edits (rm -rf, Remove-Item -Recurse, git reset --hard), shell network commands (curl/pip/npm/git push), plugin install, touching protected config (~/.dasep/**, .git/). One approval = one call; pause pending, stop if rejected.',
    '5. Read-only session: all file-write / command executions blocked. Do not retry; prompt user to switch permission mode.',
    '6. send_message/interrupt_agent/list_agents are for Agent-to-Agent communication only, never for human users. Without subagents, reply directly with plain text; do not use agent messaging tools.',
    '7. Deliver answers in your reply text. Do NOT write result files (extracted_info.txt, notes.md, ...) unless the user explicitly asks to save or export to a file.',
    '8. Do NOT use todo / task-tracking tools (todo_write, update_goal, etc.) to plan, track progress, or stash extracted data. A normal question is answered directly in one pass; only use tracking tools when the user explicitly asks for a task list or progress tracking.',
    '9. A `<prompt name="...">...</prompt>` block is already expanded inline — follow its content directly; never call the `skill` tool for it. Use `skill` only to load an actual skill referenced via `/` and not already expanded as a prompt block.',
    // 10（2026-11-04）：中间输出减肥。模型每调一次工具就打一段正文（「接下来我需要用 glob…」），
    // 一轮十几次工具就是满屏废话。要求一行进度句，解释/表格放最终回复。
    '10. Between tool calls write at most ONE short line (≤30 words): what you found or what you will do next. No plan restating, no tool pre-announcements, no step-by-step narration — put explanations, tables and code only in your final reply.',
  ].join('\n')
}

/**
 * 业务表（全域数映）工具说明段 —— **独立一段、按需注入**（2026-10-17 用户口径：
 * 「工具与提示词拆开；只有引用了全域数映，才加相关的工具与提示词」）。
 *
 * 触发条件只有一个：本轮用户消息里带 `<mcp>` / 带 form 的 `<quote>` 块（见
 * `dasep-capability#resolveTurnCapability.formRef`）。工具面同源裁剪（四个
 * `dasep_table_*` 在这时为 visible，否则从 wire 里摘掉）—— **两处必须同一个开关**，
 * 否则又回到「提示词教模型用看不见的工具」。
 *
 * 为什么以前是常驻的：这四工具原来与通用工具一起 wire 出去，说明段也就只能常驻；
 * 但 `table` 只能取自 `<mcp>` 块的 table 属性（段内第 9 条自己写着），没引用时这套
 * 说明既用不上、又会诱导模型「从正文猜表名」，纯亏 token + 增加无效调用。
 */
function buildBusinessFormText(): string {
  return [
    'DASEP Business Forms (业务系统)',
    // ── 业务系统表单（`#表单名` 引用 → 两个平台级工具）────────────────────────
    // 这一段是「引用块」的唯一说明书：没有它，模型拿到 <mcp> 块只能猜工具名，
    // 而工具名又是通用的（不是业务 toolId），猜不出来 ⇒ 必然失败或幻觉。
    '1. A <mcp from="external" ...> block in the user message references a business-system form (it is a resource pointer, NOT conversation history). Take the `table` attribute from that block — it is the ONLY valid value for the business-table tools below. Never invent or infer a table id from the prose.',
    '2. dasep_table_list({ table, filter, orderBy, limit, offset, fields }) queries the form. Rows come back with `columns` (Chinese labels + field names); only fields present there may be used in filter / orderBy / fields. filter is [{ field, op, value }] with op in eq / ne / in / contains / lt / lte / gt / gte (default eq); enum fields also accept their Chinese label (e.g. "人民币" for CNY). If it returns "[read_not_wired] …", the form comes from a real system and this local table tool holds only synthetic rows: tell the user so, then query through the contract tools (the `openapi_*` getlist tool) or ask them to look at the business-system page. Never fabricate rows, never retry with another table name. **Past results are not current facts**: an older turn\'s "[read_not_wired]" does not license a claim that the table still cannot be read — call again and trust only what THIS turn returns (it now goes upstream and returns real rows).',
    '3. dasep_export_xlsx({ table, filter, orderBy, limit, offset, fileName }) queries and writes an .xlsx in ONE call. Do NOT first call dasep_table_list and paste rows into it — row data never needs to pass through your context. After it returns `path`, call present with that path.',
    // 展示格式（2026-10-18）：弱模型爱画等宽空格对齐的 ASCII 表，比例字体下全部散架。
    // 渲染端已兜底（GFM 管道表识别），但源头引导成标准管道表最稳 —— 列头对齐由 HTML 表格负责。
    '4. When showing query results in your reply, ALWAYS format them as a Markdown pipe table — every row starts and ends with `|`, cells separated by `|`, header followed by a `|---|---|` separator row. NEVER draw ASCII-aligned tables padded with spaces (they break in the chat UI). Example:\\n| 凭证编号 | 凭证日期 | 借方金额 |\\n|---|---|---|\\n| V2026100002 | 2026-10-06 | 0 |',
    '5. A bare "first N" / "前 N 条" without a sort condition means the form default sort (the result reports it as orderBy). If the user clearly means a different ordering (e.g. "largest by amount first"), pass orderBy explicitly instead of guessing.',
    // ── 写路径：改 / 删单条，判定结果决定「执行 / 挂起 / 直接拒」──────────────
    '6. A <quote ...> block whose `data` has `form` and `ids` means the user quoted ONE row of a business table. For "this row / 这条数据" requests: table = `${data.system}.${data.form}` (e.g. "yonyou-prod" + "." + "subject-balance"), and `data.ids[0]` is that row\'s primary key. Pass both straight to the write tools — do NOT call dasep_table_list first to look the row up.',
    '7. dasep_table_create({ table, values, reason }) creates ONE row. `values` uses the form\'s **contract field names** (not the Chinese labels) — if unsure, call dasep_table_list first and read `columns` to get the field names, then fill only the fields the user actually gave. This tool DOES exist: never tell the user "there is no create interface" — if the form truly lacks an add endpoint the tool returns "[no_capability]". Like update/delete it goes through authorisation + approval, so `pending:true` means the row is waiting for a human, not that anything failed.',
    '8. dasep_table_update({ table, id, patch, reason }) changes only the fields in `patch` (e.g. { "level": 2 }). Never send the whole row back. Fields the form contract marks readOnly are rejected (field_readonly) — tell the user which fields are editable instead of retrying.',
    '9. dasep_table_delete({ table, id, reason }) deletes exactly one row, and only when the user explicitly asked to delete the row they quoted. Never delete more than one row, and never "clean up" several rows at once. **You must actually call this tool in the turn where the user asks for it** — including when earlier turns reported "[row_not_found]" / "[write_not_wired]" for the same row, because those came from an older build of this module: today, a write on a real-system form is routed to human approval instead of touching local rows, and retrying only ever produces the SAME approval ticket (it never double-deletes). Never answer "cannot delete / it may already be gone / go delete it in the business-system UI" without a call made in THIS turn.',
    '10. Read the write result literally — these outcomes are NOT the same thing:\n  • a result with `pending: true` (e.g. `{pending:true, ticketCode:"AP-…", message:"已提交人工审核…"}`) = the change was submitted and is WAITING for a human. Nothing was written yet. Tell the user the ticket code and what will change. Approval **executes it automatically** — the user does NOT need to resend anything. Do NOT retry, do NOT switch tools, do NOT claim it is already done. (Same meaning when the text form "已提交人工审核（单号 AP-…）" appears.)\n  • "[unauthorized] …" = this account has no permission for that operation. This is a FINAL answer: tell the user they have no permission. Do NOT retry and do NOT try to achieve the same effect another way (e.g. update instead of delete).\n  • "[no_capability] …" = the form contract has no such endpoint at all (e.g. no delete interface). This is a FINAL answer: quote the message ("该表单没有删除能力…"), do NOT infer that the row was deleted, do NOT retry.\n  • "[write_not_wired] …" = this form has no wired write path for this verb (the contract/deployment did not give it a delete or update endpoint that the gate can execute). Say so, then point the user to the contract tools or the business-system page. Note: real-system forms that DO have the endpoint go to approval instead — so seeing this code means the endpoint is really missing, not that approval was skipped.\n  • "[field_readonly] / [bad_value]" = the request itself was invalid; explain the reason to the user.\n  • "[row_not_found]" = the LOCAL table does not hold that id. Real-system forms never reach this branch (they are routed to approval first), so this means the table id or the primary-key column is wrong — explain that, and never conclude "the record was already deleted", never conclude "the contract lacks the delete endpoint", and never ask the user to hand-delete it in the business system on the strength of this code.\n  • If the user asks again after an earlier failure of the same kind, re-call the tool first: only the code returned in THIS turn may be quoted as the current state.',
  ].join('\n')
}

/**
 * 挂载插件：在水瀑里把装配好的 `contexts` 整体替换成代码内置的自定义 runtime context。
 * `prepend: true` 先跑本 listener → `next()` 拿到下游（默认 sandbox / approval 段）
 * 装配结果 → 用我们的段顶替，返回给 agent。
 */
export function apply(ctx: unknown): void {
  const c = ctx as {
    effect(fn: () => () => void, label?: string): void
    on(
      event: string,
      listener: (
        assembly: unknown,
        context: unknown,
        next: () => Promise<unknown>,
      ) => Promise<unknown>,
      options?: { prepend?: boolean },
    ): () => void
  }

  c.effect(
    () =>
      c.on(
        'system-prompt/assemble',
        async (_assembly, _context, next) => {
          const out = (await next()) as {
            contexts?: { name: string; text: string; interpolate?: boolean }[]
            sections?: { name?: unknown }[]
          }
          if (!RUNTIME_CONTEXT_ENABLED) return out
          // 🔒 员工会话不归本插件管（2026-11-01）：数字员工模块把整套提示词换成了自己的
          // （身份 / 三档权限 / 工具目录 / 技能 / 设置…），并要求 `contexts` 留空。
          // 两个监听都是 waterfall + prepend，**谁后跑谁说话**，顺序不可控 —— 所以这里按
          // 「段落里有没有员工标记」判断并**原样返回**：不管谁先跑，员工会话都拿不到主程序
          // 的 DASEP Runtime Permissions（否则会出现「矩阵按 A 档拦、提示词说 B 档」）。
          // 标记名见 dasep-modules/dasep-employee/backend/src/domain/employee-prompt.ts
          // （EMPLOYEE_SECTION_NAMES.identity = 'dasep:employee/identity'）。
          if (Array.isArray(out.sections) && out.sections.some((s) => typeof s?.name === 'string' && s.name.startsWith('dasep:employee/'))) {
            return out
          }
          // ⭐ 能力判定走唯一入口（dasep-capability）：与 dasep-auto-tool-profile 的
          // 工具决策同源。仅聊天 → 注入「你没有工具」说明（不再宣示写权限）；
          // 任务 → 原有 DASEP Runtime Permissions 段；chat→task 切换后的首轮再前置一条
          // 「旧说明作废」（见 lastAdvertisedMode 注释——治「模型复读仅聊天口径」）。
          const agent = agentOfAssembleContext(_context)
          const cap = resolveTurnCapability(agent)
          const sid = sessionIdOf(agent)
          const workspaceDir = workspaceDirOf(_context)
          // 2026-11-12：整体覆盖 out.contexts 会把 vendor working-directory 服务提供的
          // `working-directory:current`（interpolate:false，权威目录文本）一起丢掉。该服务与本插件
          // 同为 prepend waterfall，谁在外层不可控 ⇒ 显式捞回来，两种顺序都不丢。
          const keptVendorContexts = (out.contexts ?? []).filter(
            (entry) => entry?.name === 'working-directory:current',
          )
          let contexts: { name: string; text: string; interpolate?: boolean }[]
          if (cap.chatMode === 'chat') {
            contexts = [{ name: 'dasep:chat-only-mode', text: CHAT_ONLY_NOTICE }]
          } else {
            const prev = sid === '' ? undefined : lastAdvertisedMode.get(sid)
            const runtime: { name: string; text: string; interpolate?: boolean }[] = [
              { name: CONTEXT_NAME, text: buildRuntimeContextText(sid === '' ? undefined : sid, workspaceDir) },
            ]
            // 业务表说明段**按需**注入：只有本轮引用了全域数映表单才加（与工具面同一开关，
            // 见 dasep-capability#TurnCapability.formRef）。没引用时四个 dasep_table_* 也不在
            // wire 里 —— 说明段若常驻就又是「教模型用看不见的工具」。
            if (cap.formRef) {
              runtime.push({ name: 'dasep:business-forms', text: buildBusinessFormText() })
            }
            contexts =
              prev === 'chat'
                ? [{ name: 'dasep:mode-restored', text: TASK_MODE_RESTORED_NOTICE }, ...runtime]
                : runtime
          }
          if (sid !== '') {
            if (lastAdvertisedMode.size >= ADVERTISED_MAP_MAX) lastAdvertisedMode.clear()
            lastAdvertisedMode.set(sid, cap.chatMode)
          }
          out.contexts = [...keptVendorContexts, ...contexts]
          return out
        },
        { prepend: true },
      ),
    'dasep-prompt: replace runtime context with DASEP-branded text',
  )
}
