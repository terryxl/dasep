import type { DasepContext } from 'dasep-common'
import { getDefaultLogger } from 'dasep-common'

/**
 * host —— 最小 cordis 兼容 ctx（dev:all / 单机宿主用）。
 *
 * ## 为什么需要它
 *
 * 真实运行（挂进 DSH）时 ctx 由 DSH 的 `@deepseek-ai/cordis` 提供；但本地 dev 阶段
 * 没有 DSH 宿主进程，而 `startDasep(ctx, ...)` / `loadPlugins(ctx, ...)` 需要拿到一个
 * 满足 {@link DasepContext} 结构化契约的对象。dasep 侧自持的 `DasepContext` 本就是
 * 「最小声明、与 cordis 主版本解耦」（见 context.types.ts 顶部注释），这里按同一精神
 * 实现一个最小的运行时：只做插件挂载与事件扇出，足够 dasep 插件跑通
 * （`onStart` / `onStop` 监听 `ready|start`、`dispose|stop` 两套事件名）。
 *
 * ## 与真实 cordis 的边界
 *
 * - 事件：同进程单 emitter（父子 ctx 共享），`emit` 同步顺序调用；
 * - `provide(name, service)` 挂到根 ctx（跨插件可见，telemetry → audit 这类共享需要）；
 * - `plugin(mod, config)`：子 ctx 走原型链共享方法与 listeners，apply 直接执行；
 * - 不做 service registry / effect / middleware —— dasep 插件不依赖这些；
 * - 未来桌面壳接 DSH 时换成真实 cordis Context 传入 `startDasep`，宿主代码不变。
 */
type Handler = (...args: any[]) => any

export class MiniContext implements DasepContext {
    private readonly rootCtx: MiniContext
    private readonly listeners = new Map<string, Set<Handler>>()

    constructor() {
        this.rootCtx = this
    }

    /** 订阅事件，返回注销函数。 */
    on(event: string, handler: Handler): () => void {
        let set = this.listeners.get(event)
        if (set === undefined) {
            set = new Set()
            this.listeners.set(event, set)
        }
        set.add(handler)
        return () => {
            set?.delete(handler)
        }
    }

    /** 发射事件：同步顺序调用监听器；单个监听器抛错不阻断其它（错误由宿主 errorHandler 兜底）。 */
    emit(event: string, ...args: unknown[]): void {
        const set = this.listeners.get(event)
        if (set === undefined || set.size === 0) return
        for (const handler of [...set]) {
            try {
                handler(...args)
            } catch (error) {
                const msg = `[ctx] 事件监听器异常（${event}）: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
                getDefaultLogger('dasep-host').error(msg)
            }
        }
    }

    /** 服务注册：挂到根 ctx，跨插件可见（telemetry → 消费方）。 */
    provide(name: string, service: unknown): void {
        ;(this.rootCtx as unknown as Record<string, unknown>)[name] = service
    }

    /** 挂载插件：子 ctx 经原型链共享方法与 listeners，apply 直接执行（与 loader 包装兼容）。 */
    async plugin(
        mod: { name: string; apply: (child: DasepContext, cfg: unknown) => unknown },
        cfg?: unknown,
    ): Promise<unknown> {
        const child = Object.create(this) as DasepContext
        return mod.apply(child, cfg)
    }

    /** 启动：触发 ready + start（onStart 监听两套名字，守卫只跑一次）。 */
    async start(): Promise<void> {
        this.emit('ready')
        this.emit('start')
    }

    /** 停止：触发 dispose + stop（onStop 监听两套名字，守卫只跑一次）。 */
    async stop(): Promise<void> {
        this.emit('dispose')
        this.emit('stop')
    }
}
