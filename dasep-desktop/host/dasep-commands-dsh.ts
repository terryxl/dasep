/**
 * dasep-commands-dsh —— DSH 进程命令注册表装配（平台通用能力）。
 *
 * 背景：host/bootstrap.ts 把 `ctx.dasepCommands`（命令注册表 + 内置命令）装配在
 * **dasep-host 进程**；而 DSH 进程（agent 侧）的 ctx 没有该服务。消费方都在 DSH：
 *  - dasep-input-gate 的 / 命令分发（agent/pre-step waterfall，读 ctx.dasepCommands）；
 *  - 模块 backend 的命令注册（video-hub 三个 slash 命令经 module-backend 透传的
 *    ctx.dasepCommands 注册）。
 * 本插件在 DSH 装配同款注册表（createCommandService + BUILTIN_COMMANDS，与 bootstrap 一致），
 * 使 / 命令在运行环境真正可用。幂等：ctx 已有 dasepCommands 则不重复装配。
 *
 * 挂载点：dasep-frontend.patch.yml（DSH overlay），顺序置于 dasep-module-backend 之前，
 * 保证模块 apply 时命令服务已就绪。失败容忍：记日志，不阻断 DSH 启动。
 */
import { createCommandService, BUILTIN_COMMANDS, type DasepCommandService, getDefaultLogger } from '@dasep-ai/common'

const NAME = 'dasep-commands-dsh'
/** cordis 插件 id，须与 dasep-frontend.patch.yml 中该项 id 一致。 */
export const name = NAME
const log = () => getDefaultLogger(NAME)

/** 插件 apply 收到的 cordis 上下文（只声明用到的面）。 */
interface PluginContext {
  get?: (name: string, strict?: boolean) => unknown
}

export function apply(ctx?: PluginContext): void {
  if (ctx === undefined) return
  const self = ctx as unknown as {
    get?: (name: string, strict?: boolean) => unknown
    provide?: (name: string, value: unknown) => unknown
  }
  // 幂等：cordis ctx.get 读取已装配的服务（get 不走属性代理，不会抛 without inject）。
  if (typeof self.get === 'function') {
    try {
      const existing = self.get.call(ctx, 'dasepCommands')
      if (existing !== undefined && existing !== null) return
    } catch {
      /* 未注册服务 get 可能抛错，继续装配 */
    }
  }
  const provide = self.provide
  if (typeof provide !== 'function') {
    log().warn(NAME + ': ctx.provide 不可用，命令服务未装配（不影响 DSH 其他能力）')
    return
  }
  try {
    const commands = createCommandService()
    for (const desc of BUILTIN_COMMANDS) commands.register(desc)
    provide.call(ctx, 'dasepCommands', commands)
    log().info(NAME + ': DSH 命令注册表已装配（内置 ' + BUILTIN_COMMANDS.length + ' 条命令）')
  } catch (error) {
    log().warn(NAME + ': 命令注册表装配失败，命令分发不可用（不影响 DSH 其他能力）', {
      where: 'dasep-desktop/host/dasep-commands-dsh.ts#apply',
      error: String(error),
    })
  }
}
