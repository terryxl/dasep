/**
 * 三档权限拦截（业务逻辑，与装配入口 index 分离，见 §3.1.1）。
 *
 * ## 本插件在权限体系里的位置
 *
 * 系统权限是**一条轴**（这台机器能做什么），判定点在 **DSH 进程**的
 * `tools/pre-execute` 瀑布。本文件是这条轴的**策略闸门**：
 *
 *   档位（UI 权限按钮）→ `dasep/sandbox/setMode` RPC → `sandbox-mode-store` 内存镜像
 *     → 本插件每次工具调用前读档 + 读矩阵 → allow / deny / ask
 *       → 围栏（`fs-sandbox` / `pwsh-sandbox`）负责**路径边界**，本层不重复判（防空弹窗）
 *
 * 业务权限（rbac / entitlement / approval / guardrail）是**另一条轴**，见
 * `docs/dasep/permission-model.zh.md` §7；将来与本层在同一个决策出口合流
 * （「N 个决策源 → 1 个决策 → 1 个审批」），本文件的 `decideToolCall` 就是那个出口的雏形。
 *
 * ## 决策来源：`config/permission-matrix.json`（唯一真源）
 *
 * 拦截**不再硬编码工具名**。每次调用都走 `dasep-common` 的判定引擎：
 * `decideToolCall(matrix, { name, args, mode })` → `{ decision, source, ... }`，
 * 决策词表 `allow` / `ask` / `deny` / `hide` / `sandbox`（`tools.<分组>` →
 * `commands.<命令类>` → `paths.protected` 依次 meet 合并，最严者胜）。
 *
 * 矩阵按 **mtime 缓存**读取（`~/.dasep/config/permission-matrix.json`，经 `getConfigRoot()`）：
 * 用户手改矩阵**立即生效**，不用重启 DSH；文件不可用则降级到内置兜底表（只读档仍会拦写/命令），
 * **绝不抛异常**——拦截器抛异常会让工具调用失败、模型反复重试（2026-10-13 线上事故根因）。
 *
 * ## 三档行为（v1，2026-10-13）
 *
 * | 档 | 工具层 | 命令层 | 保护路径 |
 * |---|---|---|---|
 * | 只读 | 写 / 命令 / 代码执行 / 联网抓取 / 委派 / 工作流 / 装插件 → **拒**（`hide`/`deny`，不问） | 白名单外一律拒 | 拒 |
 * | 工作空间写入 | 放行；`web_fetch`、`plugin_manager` → **询问** | 危险 / 联网类 → **询问** | **询问** |
 * | 完全访问 | 放行；`plugin_manager` → 询问 | 放行 | 询问 |
 *
 * ⭐ **`ask` 复用现有授权通道，且作用域是「本回合 + 同格」**：返回 `{ kind: 'ask' }` →
 * DSH `ApprovalService` → `approval/request` 瀑布 → `dasep-approval` answerer 挂
 * `approval-store` pending → 输入框上方那条授权条（`PermissionAskBar`）——与围栏提权审批
 * **同一条通道、同一个弹条**。
 *   - 「同格」= 矩阵判定出的 `source`（`tools.webFetch` / `commands.dangerous` /
 *     `paths.protected`）。用户点「本回合允许」后，**本回合内同格**的后续询问直接放行
 *     （`hasTurnGrant`，见下方「回合级授权记忆」），下一条用户消息（新回合）重新开始问。
 *   - 点「禁止操作」/ 120s 超时 = `rejected`，**不写任何回合记忆**（拒绝只否掉那一次）。
 *   - 沙箱提权那条（vendor `approveEscalation`）**不走**本层的记忆：vendor 明写
 *     "applies only to this call"，前端按 `scope='once'` 显示「仅本次允许」。
 *
 * ⭐ **`hide` 由 `tool-hiding.ts` 真正执行**（`agent.ctx.tools.restrict({ deny })`，在
 * `agent/created` 时按当前档挂限制、切档时重算）：隐藏成功的工具**根本不在模型清单里**，
 * 本文件自然收不到它的 `tools/pre-execute`。这里仍把 `hide` 按 `deny` 处理，是**兜底**——
 * hide 执行失败（名字未注册 / agent 作用域不可用）时退化成「看得见但一调就被拒」，绝不放开。
 *
 * ## ⚠️ 防双弹窗（这条不能删）
 *
 * 若本次调用**自带提权申请**（参数含成对 `sandbox_permissions` + `justification`），
 * 说明它已经会走围栏自己的审批（vendor `approveEscalation`）。此时本层把 `ask` **降级为放行**，
 * 让围栏去问 —— 否则同一次调用会弹两次审批（2026-10-13 事故：`approval/asked` ×2、
 * `decided` ×1、回合永久挂起）。
 *
 * ## v1 未做的事（别当成已做）
 *
 * - **`paths.writeInside/OutsideWorkspace` 不判定**：矩阵 `enforcement.paths = sandbox`，
 *   路径边界归围栏；本层只判 `paths.protected`（保护路径）。
 * - **没有「本回合拒绝记忆」**：用户拒绝只否掉那一次调用；同类操作再次发起仍会询问
 *   （不替模型把一整类操作封死一整个回合）。
 * - **命令分类只是降噪 / 审计**：shell 图灵完备（`pwsh -EncodedCommand`、`bash -c`、变量拼接、
 *   写脚本再跑……），静态白名单必被绕过；真边界是沙箱围栏。
 * - **档位仍是两份事实源**（vendor `ctx.sandboxPolicy` vs `sandbox-mode-store` 镜像），
 *   靠前端同时推，可能不同步（P6）。
 */
import {
    decideToolCall,
    describeVerdict,
    getDefaultLogger,
    getSandboxMode,
    hasTurnGrant,
    loadPermissionMatrix,
    registerPolicyAsk,
    requestsSandboxEscalation,
    type PermissionVerdict,
    type SandboxMode,
    type ToolCallInput,
} from 'dasep-common'
import { checkLoop } from './loop-breaker.ts'

function currentMode(): SandboxMode {
    try {
        return getSandboxMode()
    } catch {
        return 'workspace-write'
    }
}

/** 从 DSH 的 `ToolExecution` 上取出本层需要的三个字段（结构化断言，不 import vendor 类型）。 */
interface ExecFacts {
    name: string
    args: unknown
    /** agent.id = SessionId；缺失时无法做回合记忆（退化成每次都问）。 */
    sessionId?: string
    /** 工具调用 id：与审批请求的 callId 一致，用来把「这是策略询问」告诉 answerer。 */
    callId?: string
}

function execFacts(execRaw: unknown): ExecFacts {
    const exec = (execRaw ?? {}) as { name?: unknown; arguments?: unknown; agent?: unknown; callId?: unknown }
    const agent = exec.agent as { id?: unknown } | undefined
    return {
        name: typeof exec.name === 'string' ? exec.name : '',
        args: exec.arguments ?? {},
        ...(typeof agent?.id === 'string' && agent.id !== '' ? { sessionId: agent.id } : {}),
        ...(typeof exec.callId === 'string' && exec.callId !== '' ? { callId: exec.callId } : {}),
    }
}

/**
 * 订阅工具调用前的权限强制点（DSH 原生 `tools/pre-execute` 瀑布；`ctx.on` 是 cordis
 * effect：scope 销毁自动注销）。
 *
 * 决策按 `config/permission-matrix.json` 走（见文件头）；任何异常都 fail-closed 拒绝本次
 * 写 / 命令类调用，并把原因回给模型，避免「异常 → 工具失败 → 模型重试」的循环。
 */
export function installSkillGuard(ctx: { on: (event: string, listener: (exec: unknown, next: () => Promise<unknown>) => unknown) => unknown }): void {
    ctx.on('tools/pre-execute', (execRaw, next) => {
        const facts = execFacts(execRaw)
        // 名字缺失的调用本层无法判定（DSH 侧对未知工具另有 UNKNOWN_TOOL 处理）→ 不插手。
        if (facts.name === '') return next()

        try {
            // 循环护栏（健壮性兜底，独立于权限）：命中重复/超额即拒绝，把提示回给模型跳出循环。
            const loop = checkLoop(facts.sessionId, facts.name, facts.args)
            if (loop.blocked) {
                getDefaultLogger('dasep-skill-guard').info('循环护栏拦截：拒绝重复/超额工具调用', {
                    where: 'dasep-skill-guard/guards',
                    fields: { name: facts.name, sessionId: facts.sessionId ?? '' },
                })
                return { kind: 'deny', reason: loop.reason }
            }
            const mode = currentMode()
            const input: ToolCallInput = { name: facts.name, args: facts.args, mode }
            const matrix = loadPermissionMatrix() // 永不抛：读不到就降级兜底
            const verdict = decideToolCall(matrix, input)
            return applyVerdict(input, verdict, facts, next)
        } catch (err) {
            // 判定异常 = 权限状态不可信 → fail-closed 拒绝本次调用（模型收到固定拒绝即停）。
            getDefaultLogger('dasep-skill-guard').warn('权限判定失败，已安全拒绝本次操作', {
                where: 'dasep-skill-guard/guards',
                fields: { name: facts.name, error: String(err) },
            })
            return {
                kind: 'deny',
                reason: '权限判定异常，本次操作已被安全拒绝。请勿重试被拒的操作；如持续出现，请让用户检查权限配置（~/.dasep/config/permission-matrix.json）。',
            }
        }
    })
}

/** 把判定结果落到 DSH 决策（allow / deny / ask），并留下可排查的 info 日志。 */
function applyVerdict(
    input: ToolCallInput,
    verdict: PermissionVerdict,
    facts: ExecFacts,
    next: () => Promise<unknown>,
): unknown {
    const log = getDefaultLogger('dasep-skill-guard')

    // ⭐ 防双弹窗：本次调用自带提权参数 → 围栏会自己问，本层让位（不重复 ask）。
    if (verdict.decision === 'ask' && requestsSandboxEscalation(input.args)) {
        log.info('授权让位给沙箱围栏（本次调用自带提权参数，避免二次弹窗）', {
            where: 'dasep-skill-guard/guards',
            fields: { name: input.name, mode: input.mode, source: verdict.source },
        })
        return next()
    }

    const text = describeVerdict(input, verdict)

    if (verdict.decision === 'ask') {
        // ⭐ 回合级授权记忆：本回合内**同一格**（矩阵 source）已获用户批准 → 直接放行。
        if (facts.sessionId !== undefined && hasTurnGrant(facts.sessionId, verdict.source)) {
            log.info('本回合已授权，同格调用直接放行（不重复弹授权条）', {
                where: 'dasep-skill-guard/guards',
                fields: {
                    name: input.name,
                    mode: input.mode,
                    source: verdict.source,
                    sessionId: facts.sessionId,
                    ...verdict.commandClass !== undefined ? { commandClass: verdict.commandClass } : {},
                },
            })
            return next()
        }

        log.info('发起授权询问', {
            where: 'dasep-skill-guard/guards',
            fields: {
                name: input.name,
                mode: input.mode,
                source: verdict.source,
                sessionId: facts.sessionId ?? '',
                callId: facts.callId ?? '',
                ...verdict.commandClass !== undefined ? { commandClass: verdict.commandClass } : {},
                ...verdict.command !== undefined ? { command: verdict.command } : {},
                ...verdict.protectedPath !== undefined ? { protectedPath: verdict.protectedPath } : {},
                reason: text.reason,
            },
        })
        // 登记「这次调用是策略询问（可本回合记忆）而非围栏提权（仅本次）」——answerer 按
        // callId 取回，前端据此显示「本回合允许」。登记失败不影响询问本身。
        if (facts.callId !== undefined && facts.sessionId !== undefined) {
            registerPolicyAsk(facts.callId, facts.sessionId, verdict.source)
        }
        return {
            kind: 'ask',
            reason: text.reason,
            ...text.displayReason !== undefined ? { displayReason: text.displayReason } : {},
        }
    }

    if (verdict.decision === 'deny' || verdict.decision === 'hide') {
        log.info('权限拦截：拒绝本次调用', {
            where: 'dasep-skill-guard/guards',
            fields: {
                name: input.name,
                mode: input.mode,
                source: verdict.source,
                ...verdict.toolGroup !== undefined ? { toolGroup: verdict.toolGroup } : {},
                ...verdict.commandClass !== undefined ? { commandClass: verdict.commandClass } : {},
                // hide 本该让模型看不到这个工具（tool-hiding.ts）。走到这里说明隐藏没生效
                // （名字未注册 / agent 作用域不可用），故按 deny 兜底 —— 日志标出来便于定位。
                ...verdict.decision === 'hide' ? { hideFallback: '工具未被隐藏（hide 未生效），此处按 deny 兜底拒绝' } : {},
            },
        })
        return { kind: 'deny', reason: text.reason }
    }

    // allow / sandbox（sandbox = 交给围栏）→ 委托放行。
    return next()
}
