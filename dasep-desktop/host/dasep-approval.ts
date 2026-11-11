/**
 * dasep-approval —— DSH 进程侧的**审批问答 answerer**（cordis 插件，薄层）。它接的是
 * `approval/request` 瀑布上的**所有**审批请求，因此同时服务两条来源：
 *   ① 策略闸门审批（`tools/pre-execute` 返回 `{ kind: 'ask' }`，见 skill-guard 的
 *      `guards.ts`）—— 工作空间写入档的**危险/联网命令**、`web_fetch`、`plugin_manager`、
 *      受保护路径；完全访问档的 `plugin_manager` 与受保护路径。**当前主要来源**；
 *   ② P2 越界写的**沙箱提权**审批（reason = `escalate sandbox to <mode>: <justification>`，
 *      由 vendor `sandbox/src/escalation.ts#approveEscalation` 经 `ctx.approval.request` 发起）。
 *
 * ## 它在链路里的位置
 *
 * 模型工具调用 → 闸门/围栏判定为需审批 → `ctx.approval.request(...)`（ApprovalService，
 * base bundle 已装配、policy 默认 ask）→ ApprovalService 以 **瀑布** `approval/request`
 * （agent scope 为 carrier）询问所有 answerer —— 本插件就是这个 answerer：把请求挂进
 * dasep-common 的 `approval-store`（pending 表）→ 前端经 `/api/dasep/approval/pending`
 * 轮询取到 → 输入框上方编号卡授权条 → 用户点「禁止操作 / 始终允许 / 本回合允许」 →
 * `/api/dasep/approval/respond` → settle → 本插件把 outcome 返回瀑布 →
 * `allowed-once`=放行 / `rejected`=拒绝。
 *
 * ## 两条来源的**作用域不同**（本插件负责分辨）
 *
 * vendor 的 `PreToolDecision.ask` 只有 `reason` / `displayReason` 两个自由字段，**没地方放作用域**；
 * 且 `ApprovalService.decide` 会把非词表返回值归一成 `unavailable`（`allowed-once` 是唯一授权值），
 * 所以作用域**不能靠返回值传**。做法：skill-guard 在返回 `{kind:'ask'}` 前用**同一个 callId**
 * 往 `approval-store` 登记一次「这是策略询问 + 矩阵格子」（`registerPolicyAsk`）；本插件收到
 * 请求时 `takePolicyAsk(req.callId)`：
 *   - 取到 ⇒ `scope='turn'`（授权后**本回合内同格**不再询问，记在 `approval-store`）；
 *   - 取不到 ⇒ `scope='once'`（沙箱提权，vendor 明写 "applies only to this call"）。
 * 这条判断**不看文案前缀**，vendor 改措辞也不会失效；认不出来时一律按 `'once'`（fail-safe：
 * 绝不对提权许诺「本回合不再问」）。
 *
 * ⚠️ 历史坑（2026-10-13 P0 已从结构上消掉）：**同一次工具调用曾出现两次 `approval/request`**
 * —— skill-guard 的只读档拦截（reason = 只读模式文案）叠加工具 execute 内部的沙箱提权
 * （见 vendor `shell/tool-pwsh` 的 `approvePwshEscalation`）。只读档改硬拦后不再有第一次 ask；
 * 且 skill-guard 在「本次调用自带提权参数」时会把 ask 让位给围栏（`guards.ts` 防双弹窗），
 * 故同一次调用**只会有一次审批**。两条 info 日志都带 `reason` 便于区分。
 *
 * 审计（`approval/asked` + `approval/decided` 落会话日志、policy ask/never 判定、
 * signal abort → cancelled）全部由 ApprovalService 完成，本插件**只转发问答**。
 *
 * ## 为什么与 skill-guard 同进程、挂 cordis.patch.yml
 *
 * `approval/request` 瀑布的 carrier 是 **agent scope**（`scopeTarget(req.agent)`），
 * 与 `tools/pre-execute` 同款（skill-guard 在 DSH 进程才能收到）；且 `approval-store`
 * 是「同进程单例」（controller 读、skill-guard 登记回合格子、这里写 pending）——
 * 因此必须与 agent 循环同进程。由 `scripts/dev-all.js` 的 `DASEP_HOST_PLUGINS` 挂进
 * profile `cordis.patch.yml`（insert 块），改动后跑 `node scripts/dev-all.js --ensure-dsh-env`
 * 重写 patch 即热重载（dsh-hmr 监听该文件）——与 dasep-skill-guard / dasep-prompt 同款。
 *
 * ## 依赖口径
 *
 * 只 import dasep-common，**以包名引用**（`dasep-desktop` 的直接依赖；其 `exports`
 * 指向 `dist/*.js`，Node 在 `file://` 加载下经 `node_modules` 软链解析 —— 已实测可行），
 * 不写 `../../dasep-common/dist/index.js` 这类相对产物路径。不 import 任何
 * @deepseek-ai 运行时包；`approval/request` 瀑布的 listener 签名按最小结构化断言
 * 取用，不依赖 vendor 类型。
 *
 * ## 日志口径（info）
 *
 * 授权链路此前只有 skill-guard 的「发起授权询问」一条 info；从 ask 进入 answerer、
 * 到用户回应后 settle 返回 outcome 的全过程不可见。这里补两条 info（收到请求 /
 * 已决，均带 `scope`），与前端 `dasep-ui.permission-ask`、后端 `dasep-tools` 的日志串成
 * 完整链条：「发起询问 → 收到请求 → 弹出授权条 → 用户点击 → 回应落库 → 已决 outcome」。
 */
import { askForApproval, getDefaultLogger, takePolicyAsk } from '@dasep-ai/common'

export const name = 'dasep-approval'

/**
 * 进程级默认 logger（⚠️ 必须惰性取用：apply 顶层解析会缓存住 console 兜底，
 * 且 `ctx.dasepLogger` 从未被 provide，事件回调里访问必然抛 —— 与 skill-guard 同款）。
 */
const log = () => getDefaultLogger('dasep-approval')

/**
 * cordis 装配入口：订阅 `approval/request` 瀑布并应答。
 * `ctx` 是 DSH 注入的 cordis Context（具备 `on` / `effect`），结构化断言仅取用到的面。
 */
export function apply(ctx: unknown): void {
  const c = ctx as {
    effect(fn: () => () => void, label?: string): void
    on(
      event: string,
      listener: (request: unknown, next: () => Promise<unknown>) => Promise<unknown>,
      options?: { prepend?: boolean },
    ): () => void
  }

  c.effect(
    () =>
      c.on('approval/request', async (request) => {
        const req = request as {
          agent?: { id?: string }
          toolName?: string
          callId?: string
          reason?: string
          displayReason?: { readonly en: string; readonly [locale: string]: string }
        }
        const sessionId = req?.agent?.id
        if (typeof sessionId !== 'string' || sessionId === '') {
          // 无 agent 的请求无法路由（vendor 侧同判）；不 next（本插件已接管），fail-closed 给拒绝。
          log().warn('审批请求缺少 agent，无法路由（fail-closed 拒绝）', {
            where: 'host/dasep-approval.ts#approval/request',
            fields: { toolName: req?.toolName ?? '', reason: req?.reason ?? '' },
          })
          return 'rejected'
        }
        const toolName = typeof req?.toolName === 'string' ? req.toolName : 'tool'
        const reason = typeof req?.reason === 'string' && req.reason !== '' ? req.reason : `工具 ${toolName} 需要授权`
        const displayReason = req?.displayReason
        // 取回 skill-guard 的登记：有 ⇒ 策略询问（本回合内同格可记忆）；无 ⇒ 沙箱提权（仅本次）。
        const policyAsk = typeof req?.callId === 'string' ? takePolicyAsk(req.callId) : undefined
        const scope = policyAsk === undefined ? 'once' : 'turn'
        log().info('收到审批请求', {
          where: 'host/dasep-approval.ts#approval/request',
          fields: {
            sessionId,
            toolName,
            callId: req?.callId ?? '',
            scope,
            grantKey: policyAsk?.grantKey ?? '',
            reason,
          },
        })
        const outcome = await askForApproval({
          sessionId,
          toolName,
          reason,
          // ⚠️ 关键透传（B0）：callId 让前端/任务中心能把授权条精确锚定到对应 ToolCard。
          ...(typeof req?.callId === 'string' ? { callId: req.callId } : {}),
          ...(displayReason === undefined ? {} : { displayReason }),
          scope,
          // escalation=true 即「沙箱提权到完全访问」：takePolicyAsk 取不到（非策略询问）。
          escalation: policyAsk === undefined,
          ...(policyAsk === undefined ? {} : { grantKey: policyAsk.grantKey }),
        })
        // outcome 即最终裁决：allowed-once=用户允许 / rejected=禁止或 120s 超时。
        // 若这条一直不出现，说明前端从未回应（或进程在超时前退出）。
        log().info('审批已决', {
          where: 'host/dasep-approval.ts#approval/request',
          fields: { sessionId, toolName, scope, outcome, reason },
        })
        return outcome
      }, { prepend: true }),
    'dasep-approval: answer approval asks via the dasep pending/respond channel',
  )
}
