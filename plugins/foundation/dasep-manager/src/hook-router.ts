import type { DasepContext, DshHookName, DshHookPayload } from 'dasep-common'
import { DASE_EVENTS } from 'dasep-common'

/**
 * hook-router —— dasep 钩子的发射端（PLUGIN.zh.md §4 第 1 项 ③、README.md 功能清单第 3 条）。
 *
 * ## 职责：订阅 DSH 内核原生事件 → 翻译 → 扇出 dasep 钩子
 *
 * dasep 的 7 个钩子（`DshHookName`）由**这里的 hook-router 发射**，DSH 上游不自带这些名字
 * （DSH 源码一律不动）。本模块订阅 DSH 内核原生事件（`agent/pre-step`、`turn/end`、
 * `tools/pre-execute`、`tools/result`、`agent/error`、`agent/request-error`），把每个事件
 * 翻译成对应的 dasep 钩子载荷，再经 `ctx.emit` 扇出——订阅方（skill-guard 等）早已
 * `ctx.on('before_invoke_skill', fn)` 挂在同一个 cordis emitter 上，天然命中。
 *
 * ## 翻译表（`translateNative`，纯函数，可单测）
 *
 * | DSH 原生事件 | dasep 钩子 | 载荷要点 |
 * |---|---|---|
 * | `agent/pre-step` | `before_prompt` | messages / turn / step |
 * | `turn/end` | `after_prompt` | turn |
 * | `tools/pre-execute` | `before_invoke_skill` / `before_invoke_connector` | name / arguments / kind |
 * | `tools/result` | `after_invoke_skill` / `after_invoke_connector` | name / result / kind |
 * | `agent/error` | `on_error` | error / turn / step |
 * | `agent/request-error` | `on_error` | provider / failure / turn / step |
 *
 * `tools/*` 按载荷的 `kind` 分流到 skill / connector 钩子：`kind === 'connector'` 走
 * connector，其余（含无 kind）默认视为 skill。DSH 原生工具事件本身不区分 skill / connector，
 * 一期默认 skill；未来连接器桥接入时在载荷里带 `kind: 'connector'` 即可分流。
 *
 * ## 单机 / 无 DSH 事件源
 *
 * 真实运行里 DSH 内核发 `agent/*` 等事件，hook-router 的 `mount()` 用 `ctx.on` 订阅后扇出。
 * 单测 / 库模式没有真实事件源，直接用 `route(nativeEvent, payload)` 喂事件即可验证扇出；
 * `mount()` 与否只影响是否接 DSH 订阅，不影响翻译逻辑。
 */

/** 翻译结果：一个 DSH 原生事件 → 一条 dasep 钩子 + 载荷。 */
export interface HookRoute {
    hook: DshHookName
    payload: DshHookPayload
}

/** 从 DSH 原生工具事件载荷提取工具名（兼容 name / skill / connector 键）。 */
function toolName(raw: Record<string, unknown>): string | undefined {
    const v = raw.name ?? raw.skill ?? raw.connector
    return typeof v === 'string' && v.length > 0 ? v : undefined
}

function toolHook(kind: unknown): DshHookName {
    return kind === 'connector' ? 'before_invoke_connector' : 'before_invoke_skill'
}
function toolHookAfter(kind: unknown): DshHookName {
    return kind === 'connector' ? 'after_invoke_connector' : 'after_invoke_skill'
}

/**
 * 纯翻译：DSH 内核原生事件 → 一条 dasep 钩子。翻译不了的返回 null（hook-router 跳过，
 * 不广播给 dasep 钩子——框架/桥事件如 `dasep/saas-online`、`dsh` 不在此表内）。
 */
export function translateNative(
    nativeEvent: string,
    raw: Record<string, unknown>,
): HookRoute | null {
    const ts = Date.now()
    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : undefined
    const base = { ts, sessionId }

    switch (nativeEvent) {
        case DASE_EVENTS.AGENT_PRE_STEP:
            return {
                hook: 'before_prompt',
                payload: { ...base, type: 'before_prompt', messages: raw.messages, turn: raw.turn, step: raw.step },
            }
        case DASE_EVENTS.TURN_END:
            return { hook: 'after_prompt', payload: { ...base, type: 'after_prompt', turn: raw.turn } }
        case DASE_EVENTS.TOOLS_PRE_EXECUTE:
            return {
                hook: toolHook(raw.kind),
                payload: { ...base, type: toolHook(raw.kind), name: toolName(raw) ?? String(raw.name ?? ''), arguments: raw.arguments, kind: raw.kind },
            }
        case DASE_EVENTS.TOOLS_RESULT:
            return {
                hook: toolHookAfter(raw.kind),
                payload: { ...base, type: toolHookAfter(raw.kind), name: toolName(raw) ?? String(raw.name ?? ''), result: raw.result, kind: raw.kind },
            }
        case DASE_EVENTS.AGENT_ERROR:
            return { hook: 'on_error', payload: { ...base, type: 'on_error', error: raw.error, turn: raw.turn, step: raw.step } }
        case DASE_EVENTS.AGENT_REQUEST_ERROR:
            return { hook: 'on_error', payload: { ...base, type: 'on_error', provider: raw.provider, failure: raw.failure, turn: raw.turn, step: raw.step } }
        default:
            return null
    }
}

export interface HookRouter {
    /**
     * 订阅 DSH 内核原生事件并接线扇出；返回注销函数（onStop 时调用，C-6 / R1）。
     * 每个订阅到的原生事件都会翻译后 `ctx.emit` 扇出为 dasep 钩子。
     */
    mount(): () => void
    /** 直接喂一个 DSH 原生事件（测试 / 无真实 DSH 事件源时注入用），与 mount 共用同一翻译逻辑。 */
    route(nativeEvent: string, payload: Record<string, unknown>): void
}

export function createHookRouter(ctx: DasepContext): HookRouter {
    const route: HookRouter['route'] = (nativeEvent, payload) => {
        const t = translateNative(nativeEvent, payload)
        if (!t) return
        // 扇出到订阅方。真实运行 ctx.emit 即 cordis emit（与 ctx.on 同一 emitter）。
        if (typeof ctx.emit === 'function') ctx.emit(t.hook, t.payload)
    }

    const mount = (): (() => void) => {
        const sources = [
            DASE_EVENTS.AGENT_PRE_STEP,
            DASE_EVENTS.TURN_END,
            DASE_EVENTS.TOOLS_PRE_EXECUTE,
            DASE_EVENTS.TOOLS_RESULT,
            DASE_EVENTS.AGENT_ERROR,
            DASE_EVENTS.AGENT_REQUEST_ERROR,
        ]
        const disposers = sources.map((ev) => ctx.on(ev, (raw: Record<string, unknown>) => route(ev, raw ?? {})))
        return () => disposers.forEach((d) => d())
    }

    return { mount, route }
}
