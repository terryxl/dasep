import { installHookRouter } from './hook-router.ts';

export const name = 'dasep-manager';

/**
 * dasep 系统底座。当前最小实现：
 *  - 暴露 dasepFacade 门面（TODO）
 *  - 在启动时安装 hook-router，把 DSH 原生事件扇出为 dasep 独立钩子，
 *    供 telemetry / guardrail / audit 等插件分钩子订阅。
 */
export function apply(ctx: any, cfg: any = {}) {
    // 其它职责（插件生命周期、配置下发、checkEntitlement）后续在此扩展。
    ctx.on('start', async () => {
        // hook-router 监听 DSH 原生事件。注意：要真正收到 DSH 事件，
        // 本插件必须与 DSH 运行时处于同一个 cordis Context（in-process 加载），
        // 或由桥把 DSH 事件转发进本 ctx（out-of-process）。
        installHookRouter(ctx, { verbose: true });
        ctx.logger?.info?.(name + ' started, hook-router active.');
    });

    ctx.on('stop', async () => {
        ctx.logger?.info?.(name + ' stopping.');
    });
}

// 便于测试/hook-router 复用
export { installHookRouter };
