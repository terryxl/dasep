/**
 * dasep-billion-context — 每轮对话 token 压缩装配器。
 *
 * 把社区插件 billion-context（@ranxianglei/billion-context，MIT）的 DSH 原生模块
 * 装配到 DSH **根上下文**：
 * - `billion-context/dsh`（bili-native）：自拉起本地 ACP 压缩代理，拦截每一轮模型请求
 *   （消息 + 工具结果），压缩后转发上游（宣称省约 5× token），并注册
 *   compress / decompress / search_context / acp_status 四个工具；
 * - `billion-context/dsh-compaction-gate`（bili-compaction-gate）：禁用 DSH 原生
 *   compaction-basic / command-compact；bili 失效时自动回落原生压缩，不阻塞会话。
 *
 * 为什么挂根上下文而不是本插件子 ctx：
 * bili 的 tools / commands / webServer 路由都注册在传入 ctx 上，DSH 的 agent 与命令系统
 * 从根 ctx 向上读取；挂在子 ctx 上会注册到不可见的作用域。cordis 的 `ctx.root` 返回
 * 根上下文（vendor cordis context.d.ts），这里用结构化断言取出，不改变 DasepContext 契约。
 *
 * 开关语义：
 * - 一级开关：dasep.patch.yml 中本插件条目是否被注释（注释 = 完全不加载）；
 * - 二级开关：config.enabled（false 时不装配，保持 dasep 现有压缩行为）。
 */

import type { DasepContext } from '@dasep-ai/common'

export interface BillionContextConfig {
    /** 二级开关（一级是 dasep.patch.yml 是否加载本插件）。false 时不装配 bili。 */
    enabled?: boolean
    /** bili 代理模式：spawn = 自拉起本地代理（默认）；attach = 复用既有代理。 */
    mode?: 'spawn' | 'attach'
    /** attach 模式下的既有代理地址（如 http://127.0.0.1:8331）。 */
    proxy_origin?: string
}

/** 装配面需要的最小 ctx 形态（结构化断言，与 host/loader.ts 同风格，不改变契约）。 */
interface CordisLike {
    root?: unknown
}

declare global {
    // eslint-disable-next-line no-var
    var __DASEP_BILI_MOUNTED__: boolean | undefined
}

export const name = 'dasep-billion-context'

/** cordis 插件模块形态（bili 两模块均导出 name/apply）。 */
interface CordisPluginModule {
    name?: string
    apply: (ctx: unknown, config?: unknown) => unknown
}

export async function apply(ctx: DasepContext, raw: BillionContextConfig = {}) {
    const config: BillionContextConfig = { enabled: true, mode: 'spawn', proxy_origin: '', ...raw }
    if (config.enabled === false) {
        ctx.dasepLogger?.info('[billion-context] config.enabled=false，跳过装配（维持 dasep 现有压缩）')
        return
    }
    if (globalThis.__DASEP_BILI_MOUNTED__) {
        ctx.dasepLogger?.info('[billion-context] 本次进程已装配过，跳过重复挂载')
        return
    }

    const cordis = ctx as unknown as CordisLike
    const rootCtx = cordis.root ?? ctx

    // attach 模式透传代理地址给 bili-native（其 planNativeDsh 读取环境变量）
    if (config.mode === 'attach' && config.proxy_origin) {
        process.env.BILLION_CONTEXT_PROXY = config.proxy_origin
    }

    try {
        const [nativeMod, gateMod] = await Promise.all([
            import('billion-context/dsh') as Promise<CordisPluginModule>,
            import('billion-context/dsh-compaction-gate') as Promise<CordisPluginModule>,
        ])
        if (typeof nativeMod?.apply !== 'function' || typeof gateMod?.apply !== 'function') {
            ctx.dasepLogger?.warn('[billion-context] 模块缺少 apply 导出，跳过装配')
            return
        }
        // 直接调用 apply 而非 ctx.plugin：bili 需要在根 ctx 上注册 tools/commands/webServer，
        // ctx.plugin 会再包一层子 ctx，导致注册面对 agent / 命令系统不可见。
        await Promise.resolve(nativeMod.apply(rootCtx, {}))
        await Promise.resolve(gateMod.apply(rootCtx, {}))
        globalThis.__DASEP_BILI_MOUNTED__ = true
        ctx.dasepLogger?.info(
            `[billion-context] ACP 每轮压缩已装配到根上下文（bili-native + bili-compaction-gate，mode=${config.mode}）`,
        )
    } catch (error) {
        // billion-context 未安装 / 版本不兼容等：不抛错（loader 不中断其余插件），留日志供排障
        ctx.dasepLogger?.error(
            `[billion-context] 装配失败，已保持 dasep 现有压缩：${error instanceof Error ? error.message : String(error)}`,
        )
    }
}
