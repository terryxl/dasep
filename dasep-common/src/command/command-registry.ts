/**
 * 命令注册表实现（dasep-common / command）
 *
 * 纯内存、进程内生效，无任何持久化与 UI 依赖。宿主启动时创建并注入
 * `ctx.dasepCommands`；适配层（DSH inputTriggers / 自研 UI）只读注册表。
 */

import type {
    CommandContext, CommandDescriptor, CommandGroupId, CommandResult, DasepCommandService,
} from './command.types.ts'
import { getDefaultLogger } from '../log/default.ts'

/** 注册一条命令前的必填校验（防御调用方 bug：不合法不注册）。 */
function assertDescriptor(desc: CommandDescriptor): void {
    if (typeof desc.name !== 'string' || desc.name.trim() === '') {
        throw new Error('command: name 不能为空')
    }
    if (typeof desc.pluginId !== 'string' || desc.pluginId.trim() === '') {
        throw new Error(`command "/${desc.name}": pluginId 不能为空`)
    }
    if (typeof desc.description !== 'string' || desc.description.trim() === '') {
        throw new Error(`command "/${desc.name}": description 不能为空`)
    }
    if (typeof desc.execute !== 'function') {
        throw new Error(`command "/${desc.name}": execute 必须是函数`)
    }
}

/** 内存注册表：`ctx.dasepCommands` 的默认实现。 */
export class CommandRegistry implements DasepCommandService {
    private readonly commands = new Map<string, CommandDescriptor>()
    private readonly listeners = new Set<() => void>()

    register(desc: CommandDescriptor): () => void {
        assertDescriptor(desc)
        const name = desc.name.trim()
        if (this.commands.has(name)) {
            throw new Error(`command "/${name}" is already registered`)
        }
        this.commands.set(name, desc)
        this.notify()
        return () => {
            if (this.commands.get(name) !== desc) return
            this.commands.delete(name)
            this.notify()
        }
    }

    unregister(name: string): boolean {
        const existed = this.commands.delete(name)
        if (existed) this.notify()
        return existed
    }

    get(name: string): CommandDescriptor | undefined {
        return this.commands.get(name)
    }

    list(group?: CommandGroupId): readonly CommandDescriptor[] {
        const all = [...this.commands.values()]
            .filter(desc => group === undefined || (desc.group ?? 'DASEP') === group)
            .sort((a, b) => a.name.localeCompare(b.name))
        return all
    }

    groups(): readonly CommandGroupId[] {
        const seen = new Set<CommandGroupId>()
        for (const desc of this.commands.values()) seen.add(desc.group ?? 'DASEP')
        return [...seen]
    }

    onChange(listener: () => void): () => void {
        this.listeners.add(listener)
        return () => { this.listeners.delete(listener) }
    }

    async execute(name: string, args: string, ctx: CommandContext): Promise<CommandResult> {
        const desc = this.commands.get(name)
        if (desc === undefined) {
            throw new Error(`command "/${name}" is not registered`)
        }
        try {
            const result = await desc.execute(ctx, args.trim())
            // 命令是否「接管本次输入」统一在这里置位：
            //  - intercept 且成功 → intercepted:true → 适配层据此把命令参数**插入并交给大模型执行**（触发模型）；
            //  - action 或失败 → intercepted 缺省(false) → 纯配置不触发模型（适配层从 mode 判断）。
            return desc.mode === 'intercept' && result.ok
                ? { ...result, intercepted: true }
                : result
        } catch (err) {
            return { ok: false, message: err instanceof Error ? err.message : String(err) }
        }
    }

    private notify(): void {
        for (const fn of [...this.listeners]) {
            try {
                fn()
            } catch (err) {
                // 一个监听者抛错不能拖垮其余监听者；注册表状态已生效。走统一日志（带 stack）。
                getDefaultLogger('dasep-command').error(`registry listener failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
            }
        }
    }
}

/** 创建命令注册表（宿主装配用）。 */
export function createCommandService(): DasepCommandService {
    return new CommandRegistry()
}
