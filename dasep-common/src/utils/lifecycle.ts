import type { Context } from 'cordis';

/**
 * 生命周期兼容助手。
 *
 * 背景（实测 cordis 3.18.1）：真实 cordis 只发 `ready` / `dispose`，
 * **不发** `start` / `stop`。而 dasep 早期插件和 telemetry 一直写 `ctx.on('start')`，
 * 挂进真 cordis（也就是 DSH）后这些回调一次都不会跑。
 *
 * 这里同时监听两套名字，用一次性守卫保证只跑一遍：
 *  - 真 cordis / DSH：`ready` / `dispose`
 *  - dasep 自有约定（桥或本地运行时可能只发这个）：`start` / `stop`
 */

export type LifecycleFn = () => unknown | Promise<unknown>;

/** 注册「启动」回调；两套事件名谁先到算谁，只执行一次。 */
export function onStart(ctx: Context, fn: LifecycleFn): void {
    let done = false;
    const run = (): unknown => {
        if (done) return undefined;
        done = true;
        return fn();
    };
    ctx.on('ready', run as any);
    ctx.on('start', run as any);
}

/** 注册「停止」回调；两套事件名谁先到算谁，只执行一次。 */
export function onStop(ctx: Context, fn: LifecycleFn): void {
    let done = false;
    const run = (): unknown => {
        if (done) return undefined;
        done = true;
        return fn();
    };
    ctx.on('dispose', run as any);
    ctx.on('stop', run as any);
}
