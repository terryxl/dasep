/**
 * dasep 命令体系 —— 与 UI 完全解耦的纯契约层（dasep-common / command）。
 *
 * 一条命令 = 一份纯数据描述（名称 / 组 / 插件 / 展示 / 模式）+ 一个执行方法。
 * 注册表（{@link DasepCommandService}）在 common 内存维护，宿主启动时装配并挂到
 * `ctx.dasepCommands`；UI（DSH `inputTriggers` 或未来自研 UI）只作为**适配层**消费
 * 注册表做菜单、提示与拦截，命令本身不感知 UI。
 *
 * 命令定义写在代码里（`config.ts`，纯代码配置），**不进 app.json**——命令是
 * 程序能力不是用户配置。
 */

import type { DasepContext } from '../types/context.types.ts'

/** 命令组。`DASEP` 为 dasep 内置组（适配层置顶展示），后续命令默认落本组。 */
export type CommandGroupId = 'DASEP' | (string & {})

/**
 * 命令模式（决定命令发出后**是否触发模型**，与模型内部无关）：
 * - `action`：**纯配置 / 快捷执行**，**不触发模型**。命令把参数落到本机，执行结果即本次的完成，
 *   不进入模型对话。
 * - `intercept`：**命令 + 用户问题 → 插入并执行大模型**。拦截普通输入流程，把命令解析
 *   出的参数 / 上下文交给大模型执行，执行结果即最终输出。
 */
export type CommandMode = 'intercept' | 'action'

/** 命令执行上下文：宿主 ctx（经它访问 `dasepPreference` 等注入服务）+ 会话标识。 */
export interface CommandContext {
    /** dasep 宿主根 ctx。命令经 ctx 上的注入服务完成工作，不直接 import 实现包。 */
    readonly ctx: DasepContext
    /** 触发本次执行的会话 id（聊天窗口场景）；快捷设置场景可为空。 */
    readonly sessionId?: string
}

/** 统一执行结果：成功 / 失败信息 + 可选结构化数据 + 拦截标志。 */
export interface CommandResult {
    /** 是否成功。 */
    readonly ok: boolean
    /** 给用户看的摘要（成功摘要 / 失败原因）。 */
    readonly message: string
    /** 可选结构化数据（如追加成功的偏好行）。 */
    readonly data?: unknown
    /**
     * 是否已「接管本次输入」：由执行器按 `mode === 'intercept'` 统一置位。
     * 适配层据此决定是否把输入交给模型——`intercept` 命令**插入并执行大模型**（参数喂模型）；
     * `action` 命令恒缺省 / false（纯配置不触发模型，适配层从 `mode` 直接判断）。
     */
    readonly intercepted?: boolean
}

/** 一条命令的完整定义：纯数据 + 执行器。 */
export interface CommandDescriptor {
    /** 唯一命令名（不含斜杠），如 `preference`。重复注册抛错。 */
    readonly name: string
    /** 所属组；缺省 `DASEP`。 */
    readonly group?: CommandGroupId
    /** 注册来源插件 id（如 `dasep-model-router`），供溯源与后续权限 / 日志用。 */
    readonly pluginId: string
    /**
     * 展示组名（`/` 菜单分节标题）。模块命令由装配器（dasep-module-backend）从该模块
     * `plugin.manifest.yml` 的顶层 `name` **动态读取**并回填（按 pluginId === 模块 id 匹配），
     * 模块代码无需自己写；未回填的模块命令由前端兜底显示「来自自定义模块」。
     */
    readonly moduleName?: string
    /** 展示标题；缺省用 name。 */
    readonly label?: string
    /** 一句话描述（命令表登记 / 菜单展示）。 */
    readonly description: string
    /** 参数占位提示，如 `<文本>`（聊天窗口里渲染为 `/preference <文本>`）。 */
    readonly placeholder?: string
    /** 菜单 hint（可选，供适配层展示）。 */
    readonly hint?: string
    /** 模式：`intercept` 拦截模型调用；`action` 纯快捷设置。默认 `action`。 */
    readonly mode?: CommandMode
    /**
     * 执行方法：由执行器统一调用（抛出的异常会被包成 `ok:false` 的 CommandResult）。
     * @param ctx - 执行上下文。
     * @param args - 命令名之后的原始参数文本（已 trim），无参数为空串。
     */
    execute(ctx: CommandContext, args: string): CommandResult | Promise<CommandResult>
}

/** dasep 命令注册表服务（宿主装配，注入 `ctx.dasepCommands`）。内存态，进程内生效。 */
export interface DasepCommandService {
    /**
     * 注册一条命令。`name` 重复抛错（调用方 bug）；返回 disposer（注销并通知）。
     * @param desc - 命令定义。
     */
    register(desc: CommandDescriptor): () => void
    /** 按名注销；不存在返回 false。 */
    unregister(name: string): boolean
    /** 按名取命令；不存在返回 undefined。 */
    get(name: string): CommandDescriptor | undefined
    /** 列出命令（按 name 稳定排序）；可按组过滤。 */
    list(group?: CommandGroupId): readonly CommandDescriptor[]
    /** 已注册的命令组（按首次出现顺序）。 */
    groups(): readonly CommandGroupId[]
    /** 注册表变更通知（注册 / 注销）；返回取消订阅函数。 */
    onChange(listener: () => void): () => void
    /**
     * 执行一条命令：解析描述 → 调 `execute`（异常包成 `ok:false`）→
     * 对 `mode === 'intercept'` 且成功的命令置 `intercepted: true`。
     * 命令未注册抛错（调用方 bug，不吞，由上层按需兜底）。
     */
    execute(name: string, args: string, ctx: CommandContext): Promise<CommandResult>
}
