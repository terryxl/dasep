/**
 * 命令触发适配（dasep-input-gate / sections · 职责②：命令拦截/分发）。
 *
 * 从聊天输入识别 `/ @ #` 前缀 → 查 `ctx.dasepCommands` → 分发执行 → 按命令 `mode`
 * 决定是否触发模型：
 *   - `action`：纯配置 / 快捷执行，**不触发模型**（如 `/preference <文本>` 把文本写进
 *     PREFERENCE.md，命令完成即结束）→ `triggerModel=false`；
 *   - `intercept`：命令 + 用户问题 → **插入并执行大模型** → `triggerModel=true`。
 *
 * 本模块是**纯逻辑 / 契约层**（可单测），与 UI 解耦：聊天窗口菜单 / 输入触发是适配层
 * （DSH `inputTriggers` 或未来自研 UI），消费 `ctx.dasepCommands` 展示与分发；本模块只
 * 提供解析 + 分发的确定性逻辑，不感知具体 UI（见 [command.zh.md §3]）。
 *
 * 未命中前缀 / 命令未注册 → `matched=false`、`triggerModel=true`：原样交给模型，不拦截。
 */

import type { DasepContext } from 'dasep-common'
import { getDefaultLogger, UI_CHANNELS } from 'dasep-common'

/** 输入解析结果：命中的命令前缀 + 命令名 + 参数。未命中返回 null。 */
export interface ParsedCommand {
    /** 触发前缀（`/` `@` `#`） */
    prefix: string
    /** 命令名（不含前缀） */
    name: string
    /** 命令名之后的参数文本（已 trim；无参数为空串） */
    args: string
}

/** 命令分发结果：供适配层决定「展示命令结果」还是「把控制权交给模型」。 */
export interface CommandDispatchResult {
    /** 是否命中了一条已注册命令 */
    matched: boolean
    /** 命中的命令名（matched 时） */
    name?: string
    /** 命令参数（matched 时） */
    args?: string
    /** 命令执行结果（matched 且有命令执行服务时） */
    result?: { ok: boolean; message: string; data?: unknown }
    /**
     * 是否把本次输入交给大模型：
     * `true` = 正常走模型（非命令 / 命令未注册 / `intercept` 命令需插入并执行模型）；
     * `false` = 命令已完成（`action` 纯配置），不触发模型。
     */
    triggerModel: boolean
}

/**
 * 解析聊天输入的命令前缀。`/ @ #` 后跟非空白命令名，剩余为参数。
 * 未命中（无前缀 / 前缀后无命令名）返回 null。
 */
export function parseCommandInput(text: string): ParsedCommand | null {
    if (!text) return null
    const trimmed = text.trim()
    const m = /^([/@#])([^\s/@#]+)(?:\s+([\s\S]*))?$/.exec(trimmed)
    if (!m) return null
    const [, prefix, name, args] = m
    return { prefix, name, args: (args ?? '').trim() }
}

/**
 * 分发执行一条命令：查 `ctx.dasepCommands` → 执行 → 按 `mode` 决定 `triggerModel`。
 * 未装配命令服务 → 记 warn，原样走模型（不拦截、不崩）。
 */
export async function dispatchCommand(
    ctx: DasepContext,
    sessionId: string | undefined,
    text: string,
): Promise<CommandDispatchResult> {
    const parsed = parseCommandInput(text)
    if (!parsed) return { matched: false, triggerModel: true }

    const svc = ctx.dasepCommands
    if (!svc) {
        ctx.dasepLogger?.warn('未装配 ctx.dasepCommands，跳过命令分发，输入原样交给模型')
        return { matched: false, triggerModel: true }
    }

    const desc = svc.get(parsed.name)
    if (!desc) return { matched: false, triggerModel: true } // 非已注册命令，原样走模型

    const res = await svc.execute(parsed.name, parsed.args, { ctx, sessionId })
    // 默认 intercept（放行触发模型）：仅显式注册为 action 的命令才短路不触发——
    // 确保非 action 命令（含未来新增 mode）一律放行；未注册 / DSH 内置命令本就 matched:false → 放行。
    const triggerModel = desc.mode !== 'action'
    return {
        matched: true,
        name: parsed.name,
        args: parsed.args,
        result: { ok: res.ok, message: res.message, data: res.data },
        triggerModel,
    }
}

/**
 * 输入触发适配 · `agent/pre-step` 瀑布装配（职责②的引擎层拦截）。
 *
 * 挂在 DSH 原生 `agent/pre-step`（每个模型 step 进入模型之前，`next()` 语义：不调
 * `next()` 即短路整条链）。从 `payload.messages` 取用户输入 → `dispatchCommand`：
 *   - 命中 **action** 命令 → 执行后短路，**返回 `{ kind: 'reject' }`（不触发模型）**；
 *     配置文本经 `CommandResult.message` 返回，展示由 UI 统一通道渲染（DSH 命令 flow node /
 *     自研 UI 消息气泡）。注：`PreStepDecision` 只有 `reject` / `enter`，不带回复文本——
 *     "像模型回复一样显示"这一层属展示通道，非 agent/pre-step 职责（见 README）；
 *   - 命中 **intercept** 命令 → 已执行（命令参数随用户输入走），`return next()` 放行模型；
 *   - **默认 intercept（放行）**：未注册命令 / DSH 内置命令（`/ @ #` 中非 dasep 注册的，
 *     如 `/help`）→ `return next()` 放行，确保 DSH 内置命令逻辑照常触发大模型调用；
 *   - 未装配命令服务 → `return next()` 放行。
 *
 * `ctx.on` 是 cordis effect：返回的 disposer 即注销函数。
 */
export function installCommandGate(ctx: DasepContext): () => void {
    return ctx.on('agent/pre-step', async (
        payload: unknown,
        next: () => Promise<{ kind: 'reject' | 'enter' }>,
    ) => {
        const text = extractUserInput(payload)
        if (text === '') return next()
        const r = await dispatchCommand(ctx, undefined, text)
        if (r.matched && !r.triggerModel) {
            // 命中 dasep 显式注册的 action 命令 → 短路，不触发模型。文本经 CommandResult 返回，
            // **UI 上抛（发侧）**：经 `ctx.dasepUi.push` 发到 UI 通道（kind=`command.<name>`，
            // channel=chat，UI 渲染成系统/命令消息气泡，与模型回复同窗口但来源不同）。展示由
            // UI 统一通道负责，非 agent/pre-step 伪造 assistant 消息。默认 intercept：未注册 /
            // DSH 内置命令走下方 next() 放行，确保 DSH 内置命令（如 /help）照常触发大模型调用。
            ctx.dasepUi?.push({
                kind: `command.${r.name ?? ''}`,
                channel: UI_CHANNELS.chat,
                level: r.result?.ok ? 'success' : 'error',
                message: r.result?.message,
                data: r.result?.data,
            })
            // ⚠️ 事件回调（runtime 激活）里不能访问 ctx.dasepLogger（从未 provide，访问即抛
            // `cannot get property "dasepLogger" without inject`）→ 用进程级默认 logger。
            getDefaultLogger('dasep-input-gate').info(`命令 /${r.name ?? ''} 已执行（短路，不触发模型）：${r.result?.message ?? ''}`, {
                where: 'dasep-input-gate/commands',
                fields: { name: r.name ?? '' },
            })
            return { kind: 'reject' }
        }
        return next()
    })
}

/** 从 `agent/pre-step` 载荷的 `messages` 提取最后一条用户消息的文本内容。 */
export function extractUserInput(payload: unknown): string {
    const messages = (payload as { messages?: unknown } | undefined)?.messages
    if (!Array.isArray(messages) || messages.length === 0) return ''
    const last = messages[messages.length - 1] as
        | { content?: Array<{ type?: string; text?: string }> }
        | undefined
    const blocks = last?.content
    if (!Array.isArray(blocks)) return ''
    return blocks
        .filter(b => b?.type === 'text' && typeof b.text === 'string')
        .map(b => b.text as string)
        .join('')
        .trim()
}
