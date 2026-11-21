/**
 * dasep-approval —— DSH 进程侧的**审批问答 answerer**（cordis 插件，薄层）。它接的是
 * `approval/request` 瀑布上的**所有**审批请求，因此同时服务三条来源：
 *   ① 策略闸门审批（`tools/pre-execute` 返回 `{ kind: 'ask' }`，见 skill-guard 的
 *      `guards.ts`）—— 工作空间写入档的**危险/联网命令**、`web_fetch`、`plugin_manager`、
 *      受保护路径；完全访问档的 `plugin_manager` 与受保护路径。**当前主要来源**；
 *   ② P2 越界写的**沙箱提权**审批（reason = `escalate sandbox to <mode>: <justification>`，
 *      由 vendor `sandbox/src/escalation.ts#approveEscalation` 经 `ctx.approval.request` 发起）；
 *   ③ provider 自带工具的权限请求：`opencode.external_directory`（访问工作区外目录，
 *      2026-11-19 补）与 `opencode:edit/write`（文件编辑，2026-11-21 补）—— 都不经
 *      fs/shell 提权补丁、无 callId 登记，这里按目标路径补稳定 grantKey，让授权条也有
 *      「始终允许」；命中会话记忆时直接放行、不弹条。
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
import { askForApproval, getDefaultLogger, hasGrant, takePolicyAsk } from '@dasep-ai/common'

export const name = 'dasep-approval'

/**
 * 进程级默认 logger（⚠️ 必须惰性取用：apply 顶层解析会缓存住 console 兜底，
 * 且 `ctx.dasepLogger` 从未被 provide，事件回调里访问必然抛 —— 与 skill-guard 同款）。
 */
const log = () => getDefaultLogger('dasep-approval')

/* ── 提权登记桥（2026-11-15 v3）────────────────────────────────────────────────
 * fs/shell 自动提权补丁（scripts/patch-*-auto-escalate.mjs 注入 vendor 的代码）在调
 * approveEscalation 前，把 `callId → grantKey`（键 = `escalation:工具:目录`）登记到桥上；
 * 本插件收到审批请求时取出，让提权 ask 也带 grantKey —— 前端据此显示「始终允许」，
 * 用户批准 + remember='session' 写 approval-store 会话记忆，补丁下次查 hasGrant 免弹。
 *
 * 为什么走 globalThis：补丁代码注入在 vendor 工具包（deepseek-harness）里，无法 import
 * '@dasep-ai/common'（不在其 node_modules 解析路径上）；globalThis 是两边的公共通道。
 * 桥不可用（插件未加载）时补丁按老行为每次弹 —— fail-safe 方向。
 * --------------------------------------------------------------------------- */

/** 提权登记：callId → grantKey（与 policyAsks 同款 TTL 精神：有界，防泄漏）。 */
const escalationAsks = new Map<string, string>()
const ESCALATION_ASK_CAP = 512

function registerEscalationAsk(callId: string, grantKey: string): void {
    if (callId === '' || grantKey === '') return
    if (escalationAsks.size >= ESCALATION_ASK_CAP) escalationAsks.clear()
    escalationAsks.set(callId, grantKey)
}

function takeEscalationAsk(callId: string): string | undefined {
    const key = escalationAsks.get(callId)
    if (key !== undefined) escalationAsks.delete(callId)
    return key
}

/**
 * 权限请求里的目标路径归一化（provider 目录访问与文件编辑共用）。只做：
 * 反斜杠→正斜杠 / 去尾分隔符 / Windows 盘符小写。
 * **目录与文件名部分大小写原样保留** —— 大小写敏感的文件系统上不能把两个不同目标
 * 合并成一次授权（宁可多问一次，不可放大授权范围）。解析不出路径返回 undefined。
 */
function normalizePermissionPath(raw: string): string | undefined {
    let target = raw.trim().replace(/^["'`]|["'`]$/g, '')
    if (target === '') return undefined
    target = target.replace(/\\/g, '/').replace(/\/+$/, '')
    if (/^[A-Za-z]:\//.test(target)) target = target[0]!.toLowerCase() + target.slice(1)
    return target === '' ? undefined : target
}

/**
 * opencode provider 的 `external_directory` 权限（访问工作区外目录）**不走** fs/shell
 * 自动提权补丁 —— 它直接发 `approval/request`，所以 callId 上既没有 policyAsk 登记、
 * 也没有 escalationAsk 登记 → view 没有 grantKey → 前端授权条只剩「禁止/仅本次」两项，
 * 删除文件时那套「始终允许」就消失了（2026-11-19 用户实报）。
 *
 * 这里按**目标目录**补一个稳定的会话级 grantKey：
 *  - 前端 `rememberable = grantKey !== undefined` 命中 → 出现第三项「始终允许」；
 *  - 用户点它 → `respondApproval(..., remember='session')` → approval-store#grantSession；
 *  - 下次同类目录访问进来时，本 listener 问之前先查 `hasGrant`，命中即直接返回
 *    `allowed-once`、不弹条 —— 「当前会话永久授权」才真正生效（不是假按钮）。
 *
 * 严格限定只处理可明确识别的 `external_directory` 请求；其他无登记来源保持两项
 * （fail-safe：绝不凭文案猜格子）。路径归一化走 `normalizePermissionPath`。
 */
function externalDirectoryGrantKey(toolName: string, reason: string): string | undefined {
    if (!/external[_-]?directory/i.test(toolName)) return undefined
    const match = /external[_-]?directory\s*:\s*(.+)$/i.exec(reason)
    if (match === null) return undefined
    const target = normalizePermissionPath(match[1]!)
    return target === undefined ? undefined : `provider:external_directory:${target}`
}

/**
 * opencode provider 的文件编辑权限（`opencode:edit` / `opencode.write` 等，分隔符两种
 * 都出现）同样不走 fs/shell 提权补丁、没有 callId 登记 → 没有 grantKey → 前端只剩两项
 * 「禁止 / 提权·仅本次允许」，且底部误挂「临时完全访问」（2026-11-21 用户实报）。
 *
 * 按**目标文件**补稳定 grantKey（不按目录：编辑是写操作，按目录会放大授权范围）：
 *  - 前端出现第三项「始终允许」（文案按文件，不是笼统的目录）；
 *  - 点它写会话记忆，下次同一文件编辑进来先查 `hasGrant` 命中即免弹；
 *  - 只认能明确解析出单个目标路径的请求；其他无登记来源保持两项（fail-safe）。
 */
function providerFileEditGrantKey(toolName: string, reason: string): string | undefined {
    const opMatch = /^opencode[.:](edit|write|patch|multiedit)\b/i.exec(toolName.trim())
    if (opMatch === null) return undefined
    const op = opMatch[1]!.toLowerCase()
    // reason 形如 'OpenCode wants to run edit: E:\Project\...'；容忍 'wants to edit: ...'。
    const reasonMatch = new RegExp(`wants\\s+to\\s+(?:run\\s+)?${op}\\s*:\\s*(.+)$`, 'i').exec(reason)
    if (reasonMatch === null) return undefined
    const target = normalizePermissionPath(reasonMatch[1]!)
    return target === undefined ? undefined : `provider:file_edit:${op}:${target}`
}

/** 补丁读的会话级提权记忆（approval-store#hasGrant：回合 ∪ 会话）。 */
function bridgeHasGrant(sessionId: string, grantKey: string): boolean {
    return hasGrant(sessionId, grantKey)
}

/** vendor 补丁侧经 globalThis 访问的桥（结构一旦发布即冻结，补丁按可选链消费）。 */
interface DasepEscalationBridge {
    registerAsk(callId: string, grantKey: string): void
    takeAsk(callId: string): string | undefined
    hasGrant(sessionId: string, grantKey: string): boolean
}

/**
 * cordis 装配入口：订阅 `approval/request` 瀑布并应答。
 * `ctx` 是 DSH 注入的 cordis Context（具备 `on` / `effect`），结构化断言仅取用到的面。
 */
export function apply(ctx: unknown): void {
  // 挂提权登记桥（幂等：重复 apply 直接覆盖）。vendor 补丁经 globalThis 可选链消费。
  ;(globalThis as { __dasepEscalation?: DasepEscalationBridge }).__dasepEscalation = {
    registerAsk: registerEscalationAsk,
    takeAsk: takeEscalationAsk,
    hasGrant: bridgeHasGrant,
  }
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
        // 提权类（v3）：补丁在调 approveEscalation 前登记了 callId → grantKey，
        // 取到则随 view 下发 —— 前端出现「始终允许」，批准后写会话记忆供补丁免弹。
        const escalationGrantKey =
            policyAsk === undefined && typeof req?.callId === 'string' ? takeEscalationAsk(req.callId) : undefined
        // opencode provider 的外部目录权限没走补丁（两类登记都取不到）→ 按目标目录补键，
        // 让授权条也有「始终允许」。其他无登记来源仍保持两项，不猜格子。
        const providerDirKey =
            policyAsk === undefined && escalationGrantKey === undefined
                ? externalDirectoryGrantKey(toolName, reason)
                : undefined
        const isExternalDirectoryAsk = providerDirKey !== undefined
        // 文件编辑同理，按目标文件补键（三类 provider 键互斥，先命中谁就用谁）。
        const providerFileKey =
            policyAsk === undefined && escalationGrantKey === undefined && providerDirKey === undefined
                ? providerFileEditGrantKey(toolName, reason)
                : undefined
        const isProviderFileAsk = providerFileKey !== undefined
        const grantKey = policyAsk !== undefined ? policyAsk.grantKey : escalationGrantKey ?? providerDirKey ?? providerFileKey
        // 会话记忆命中：provider 权限之前点过「始终允许」→ 直接放行，不弹授权条。
        // 必须在 askForApproval 之前判，否则「始终允许」只是界面上的假按钮。
        if ((isExternalDirectoryAsk || isProviderFileAsk) && grantKey !== undefined && hasGrant(sessionId, grantKey)) {
            log().info('provider 权限已获会话授权，免弹直接放行', {
              where: 'host/dasep-approval.ts#approval/request',
              fields: { sessionId, toolName, callId: req?.callId ?? '', grantKey, reason },
            })
            return 'allowed-once'
        }
        log().info('收到审批请求', {
          where: 'host/dasep-approval.ts#approval/request',
          fields: {
            sessionId,
            toolName,
            callId: req?.callId ?? '',
            scope,
            grantKey: grantKey ?? '',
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
          // escalation=true 专指「沙箱提权到完全访问」。provider 的 external_directory
          // 与文件编辑都只是常规权限请求，不是提到 danger-full-access —— 标 false 才能
          // 去掉前端那句「⚠️ 临时完全访问，仅本次」的误导提示。
          escalation: policyAsk === undefined && !isExternalDirectoryAsk && !isProviderFileAsk,
          ...(grantKey === undefined ? {} : { grantKey }),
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
