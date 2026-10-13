/**
 * skill / 连接器授权拦截（业务逻辑，与装配入口 index 分离，见 §3.1.1）。
 *
 * ## 本插件的唯一职责：把「能不能用」在执行点拦下来
 *
 * 判定本身归 `dasep-rbac`（`ctx.dasepRbac.canUse`）；本插件只负责在 skill / 连接器
 * 每次使用前拦截、不过则拒。授权 ≠ 额度 ≠ 审核 ≠ 护栏，本插件只做授权这一层。
 *
 * ## 接缝：DSH 原生 `tools/pre-execute` 瀑布（已从 dasep 自有钩子迁移）
 *
 *  `ctx.on('tools/pre-execute', (exec, next) => PreToolDecision)`：每次**工具调用之前**。
 *  `next()` 语义：`return next()` 委托放行；返回 `{ kind: 'deny', reason }` 拒绝本次工具调用
 *  （fail-closed）；返回 `{ kind: 'ask', reason, displayReason }` 则由 DSH 原生 approval
 *  通道询问用户（allowed-once 放行一次 / rejected 拒绝）。`exec.name` 为被调工具名。
 *  边界说明见 `dsh-capability.zh.md §4.5b`（本瀑布归 skill-guard，`agent/pre-step` 归 input-gate）。
 *
 * ## 只读档拦截（2026-10 重构 → 2026-10 授权问答）
 *
 * 原 escalation 参数归一化（补/删 `sandbox_permissions` / `justification`）**不再可行**：
 * DSH 在 `createExecution` 里对 `exec.arguments` 先 `snapshotJsonValue` 再 `deepFreeze`
 * （vendor `core/tools/src/index.ts`），且 `tools/pre-execute` 的 `PreToolDecision` 只有
 * allow/deny/cancel/ask，`allow` 不带参数 payload——所以在这个接缝上**无法改写参数**，
 * 也就无法"自动补全 sandbox_permissions"。且 dasep 用 fs-local（sandboxMode=undefined）
 * 替换了 confining 的 fs-sandbox，写工具 schema 不广告 escalation 字段——模型本就不该带。
 *
 * 只读档的行为（v3，授权问答版）：
 *   - **可写(workspace-write) / 完全控制(danger-full-access)**：直接放行（`next()`）。
 *   - **只读(read-only)**：对写/命令类工具返回 `{ kind: 'ask' }`（vendor 原生语义）→
 *     弹输入框下方的授权条：
 *       - 用户**授权** → allowed-once → 本次调用放行，且当前模型回合（turn）内后续
 *         写/命令调用直接放行（`approval-store` 回合授权标记 ≥ 回合开始时刻）；
 *       - 用户**禁止** → rejected → 本次拒绝，且当前回合后续写/命令调用直接拒绝
 *         （不再弹窗、模型收到固定拒绝即停，解决"不断重试/反复输出"）；
 *       - 120s 未操作 → 按「禁止」处理（fail-closed，不挂起模型）。
 *   授权/拒绝的**回合语义**由 `agent/pre-step` 的 `turn` 号维护：新回合第一步前重置
 *   「本回合开始时刻」，旧回合的授权/拒绝标记自然失效。
 *
 * 当前档由 `setSandboxMode()` 注入（宿主/桥按会话投影喂入 `dasep-common` 的
 * `sandbox-mode-store`，见 `useSessionPermission` → `dasep/sandbox/setMode` RPC）；
 * 缺省回退部署档 `workspace-write`（与 preset-dasep.yml sandbox-policy.mode 一致）。
 */
import type { DasepContext } from 'dasep-common'
import {
    getDefaultLogger,
    getSandboxMode,
    getTurnGrantedAt,
    getTurnRejectedAt,
    markTurnRejected,
    type SandboxMode,
} from 'dasep-common'

function currentMode(): SandboxMode {
    try {
        return getSandboxMode()
    } catch {
        return 'workspace-write'
    }
}

/** 会修改用户文件 / 执行命令的工具名——只读档下需要拦下的一组。 */
const MUTATING_TOOLS: ReadonlySet<string> = new Set([
    // 文件写类（tool-fs / str-replace-editor）
    'write',
    'edit',
    'str_replace_editor',
    // 命令执行类（tool-pwsh / tool-bash）
    'pwsh',
    'bash',
])

/** 只读档下的拒绝文案（模型收到后应停下，把选择权交给用户）。 */
const READONLY_DENY_REASON =
    '当前会话为只读模式，禁止修改文件或执行命令。请在输入框下方的权限按钮切换到「工作空间写入」或「完全访问」；本回复中若已询问过授权，请勿再重试被拒的操作。'

/** 只读档授权条的展示文案（前端授权条 + 模型侧可见的询问理由）。 */
const READONLY_ASK_DISPLAY = {
    en: 'The session is read-only. The model wants to modify a file or run a command. Allow it once for this reply, or block it to stop this request.',
    zh: '当前为只读模式，模型请求修改文件或执行命令。授权后本次回复内允许继续，禁止则停止本次请求。',
}

/** 会话级「回合授权状态」：记录最近一次 agent/pre-step 的回合开始时刻。 */
interface TurnState {
    /** 最近一次 pre-step 的回合号（变化 = 新回合）。 */
    turn: number
    /** 该回合开始时刻（epoch ms；授权/拒绝标记只有 ≥ 该时刻才在本回合生效）。 */
    startedAt: number
}

/** 会话级回合状态表（agent.id = SessionId；只读档拦截时惰性创建，会话量小无回收压力）。 */
const turnStateBySession = new Map<string, TurnState>()

/**
 * 订阅工具调用前的授权强制点（DSH 原生 `tools/pre-execute` 瀑布；`ctx.on` 是 cordis
 * effect：scope 销毁自动注销）。
 *
 * 只读档下对写/命令类工具返回 `{ kind: 'ask' }` 走授权问答；已决回合（授权/拒绝）按
 * 标记直接放行/拒绝，不再重复询问；可写/完全控制档直接放行（真实操作）。
 *
 * TODO(授权判定)：实现 fail-closed 判定后，从 `exec.name` 取工具名 → 区分 kind
 * （skill / connector）→ `ctx.dasepRbac.canUse(kind, name)`：
 *   - 单机（未装配 `ctx.dasepRbac`）→ 放行（本地档自配可用）；
 *   - 清单未就绪 / 未授权 → 返回 `{ kind: 'deny', reason }`（fail-closed，模型收到拒绝结果）。
 */
export function installSkillGuard(ctx: DasepContext): void {
    // 回合边界：agent 每步（每次调模型）前触发，payload 带 turn 号。
    // 新回合第一步 → 重置本回合开始时刻；同回合内 pre-execute 用它与授权/拒绝标记比较。
    // ⚠️ 必须 return next() 委托放行：本监听只记录回合状态，绝不阻断/短路 pre-step
    // 瀑布——否则 agent 每步的 PreStepDecision 无人接续、整轮立即终止（2026-10-13 线上事故根因）。
    ctx.on('agent/pre-step', (payload: { agent?: { id?: string }; turn?: number }, next: () => Promise<unknown>) => {
        const sessionId = payload?.agent?.id
        if (typeof sessionId === 'string' && sessionId !== '') {
            const turn = typeof payload?.turn === 'number' ? payload.turn : 0
            const prev = turnStateBySession.get(sessionId)
            if (prev === undefined || prev.turn !== turn) {
                turnStateBySession.set(sessionId, { turn, startedAt: Date.now() })
            }
        }
        return next()
    })

    ctx.on('tools/pre-execute', (exec: { name?: string; agent?: { id?: string } }, next: () => Promise<unknown>) => {
        // 只读档 + 写/命令类工具 → 走授权问答（ask），已决回合直接放行/拒绝。
        try {
            if (exec?.name !== undefined && MUTATING_TOOLS.has(exec.name) && currentMode() === 'read-only') {
                const sessionId = exec?.agent?.id
                // 无 agent 的调用无法路由授权（fail-closed：直接拒绝，不弹窗）。
                if (typeof sessionId !== 'string' || sessionId === '') {
                    return { kind: 'deny', reason: READONLY_DENY_REASON } as never
                }
                const st = turnStateBySession.get(sessionId)
                const startedAt = st?.startedAt ?? 0
                // 本回合已拒绝（用户点「禁止操作」或超时）→ 后续写/命令直接拒绝，不再询问。
                const rejectedAt = getTurnRejectedAt(sessionId)
                if (rejectedAt !== undefined && rejectedAt >= startedAt) {
                    return { kind: 'deny', reason: READONLY_DENY_REASON } as never
                }
                // 本回合已授权（用户点「授权」）→ 本次调用放行，工具真实执行。
                const grantedAt = getTurnGrantedAt(sessionId)
                if (grantedAt !== undefined && grantedAt >= startedAt) {
                    return next()
                }
                // 未决 → ask：DSH approval 通道弹输入框下方的授权条（授权/禁止操作）。
                // ⚠️ 用进程级默认 logger（getDefaultLogger）而非 ctx.dasepLogger：
                // dasepLogger 从未被 provide，事件回调（runtime 激活）里访问它必然抛
                // `cannot get property "dasepLogger" without inject` → 拦截器异常 →
                // 工具调用失败 → 模型收到错误反复重试（2026-10-13 线上事故根因）。
                getDefaultLogger('dasep-skill-guard').info('只读档发起授权询问', {
                    where: 'dasep-skill-guard/guards',
                    fields: { name: exec.name, mode: currentMode(), sessionId },
                })
                return {
                    kind: 'ask',
                    reason: READONLY_DENY_REASON,
                    displayReason: READONLY_ASK_DISPLAY,
                } as never
            }
        } catch (err) {
            // 判档失败 = 权限状态不可信 → fail-closed 拒绝本次写/命令（模型收到固定拒绝即停），
            // 并记本回合拒绝（后续同类调用直接拒绝、不再弹窗）——杜绝「报错后不断重试/反复输出」。
            try {
                const sid = exec?.agent?.id
                if (typeof sid === 'string' && sid !== '') markTurnRejected(sid)
            } catch { /* 标记失败不阻断拒绝本身 */ }
            getDefaultLogger('dasep-skill-guard').warn('工具权限判定失败，已安全拒绝本次操作', {
                where: 'dasep-skill-guard/guards',
                fields: { name: exec?.name ?? '', error: String(err) },
            })
            return {
                kind: 'deny',
                reason: '权限判定异常，本次操作已被安全拒绝。请勿重试被拒的操作；如持续出现，请切换到「工作空间写入」或「完全访问」档。',
            } as never
        }
        return next()
    })
}
