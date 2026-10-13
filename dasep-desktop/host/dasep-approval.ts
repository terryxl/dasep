/**
 * dasep-approval —— 只读档授权问答的 **DSH 进程侧** answerer（cordis 插件，薄层）。
 *
 * ## 它在链路里的位置
 *
 * 模型在只读档调用写/命令类工具 → `dasep-skill-guard` 在 `tools/pre-execute` 返回
 * `{ kind: 'ask' }`（vendor 原生语义）→ DSH `core/tools` 的 `serviceAsk` 调
 * `ctx.approval.request(...)`（ApprovalService，base bundle 已装配、policy 默认 ask）
 * → ApprovalService 以 **瀑布** `approval/request`（agent scope 为 carrier）询问
 * 所有 answerer —— 本插件就是这个 answerer：把请求挂进 dasep-common 的
 * `approval-store`（pending 表）→ 前端经 `/api/dasep/approval/pending` 轮询取到 →
 * 输入框下方弹出授权条 → 用户点「授权/禁止操作」 → `/api/dasep/approval/respond`
 * → settle → 本插件把 outcome 返回瀑布 → `allowed-once`=放行一次 / `rejected`=拒绝。
 *
 * 审计（`approval/asked` + `approval/decided` 落会话日志、policy ask/never 判定、
 * signal abort → cancelled）全部由 ApprovalService 完成，本插件**只转发问答**。
 *
 * ## 为什么与 skill-guard 同进程、挂 cordis.patch.yml
 *
 * `approval/request` 瀑布的 carrier 是 **agent scope**（`scopeTarget(req.agent)`），
 * 与 `tools/pre-execute` 同款（skill-guard 在 DSH 进程才能收到）；且 approval-store
 * 是「同进程单例」（controller 读、这里写）—— 因此必须与 agent 循环同进程。
 * 由 `scripts/dev-all.js` 的 `DASEP_HOST_PLUGINS` 挂进 profile `cordis.patch.yml`
 * （insert 块），改动后跑 `node scripts/dev-all.js --ensure-dsh-env` 重写 patch 即
 * 热重载（dsh-hmr 监听该文件）——与 dasep-skill-guard / dasep-prompt 同款。
 *
 * ## 依赖口径
 *
 * 只 import dasep-common（仓库根 node_modules 软链可达），不 import 任何
 * @deepseek-ai 运行时包；`approval/request` 瀑布的 listener 签名按最小结构化断言
 * 取用，不依赖 vendor 类型。
 */
import { askForApproval } from '../../dasep-common/dist/index.js'

export const name = 'dasep-approval'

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
          reason?: string
          displayReason?: { readonly en: string; readonly [locale: string]: string }
        }
        const sessionId = req?.agent?.id
        if (typeof sessionId !== 'string' || sessionId === '') {
          // 无 agent 的请求无法路由（vendor 侧同判）；不 next（本插件已接管），fail-closed 给拒绝。
          return 'rejected'
        }
        const toolName = typeof req?.toolName === 'string' ? req.toolName : 'tool'
        const reason = typeof req?.reason === 'string' && req.reason !== '' ? req.reason : `工具 ${toolName} 需要授权`
        const displayReason = req?.displayReason
        const outcome = await askForApproval({
          sessionId,
          toolName,
          reason,
          ...(displayReason === undefined ? {} : { displayReason }),
        })
        return outcome
      }, { prepend: true }),
    'dasep-approval: answer approval asks via the dasep pending/respond channel',
  )
}
