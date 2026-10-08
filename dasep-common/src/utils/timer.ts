import type { DasepContext, DasepTaskErrorInfo, TimerDisposer } from '../types/context.types.ts';
import { onStop } from './lifecycle.ts';

/**
 * 周期任务的统一入口。
 *
 * ## 为什么不直接写 setInterval
 *
 * 1. **泄漏**：裸 `setInterval` 在插件卸载、context 销毁时不会自动清除，会留一个
 *    永远跑的定时器。DSH 的定时器（`@deepseek-ai/vendor-timer`）全部经
 *    `ctx.effect()` 包装，随 context 一起销毁。
 * 2. **两条运行路径**：dasep 既可能挂在 DSH 上（DSH 提供定时器），也可能本地单机
 *    运行 / 单测（没有定时器）。直接 `ctx.interval()` 会在后者崩掉。
 *
 * 因此统一走这里：**有 DSH 定时器就用它（自动清理），没有就退回自带清理的实现**，
 * 两条路径都保证 context 销毁后定时器不再跑。
 */

/**
 * 统一执行周期/延迟任务。
 *
 * ## 异常语义（本模块最重要的约定）
 *
 * 定时器回调是**脱离宿主调用栈**的，宿主包住 `apply()` 的 try/catch 抓不到这里的错。
 * 若放任异常逃逸，它会成为 uncaughtException → Node **终止整个进程**，
 * 也就是「一个后台任务崩掉、agent 进程陪葬」。所以这里：
 *
 *  1. **捕获**同步抛错与异步 reject，保证异常绝不逃逸进定时器回调（不拖垮进程）；
 *  2. **上抛给宿主** —— 经 `ctx.reportError` 交给宿主处置（计数 / 熔断 / 落审计 /
 *     决定是否退出）。**判定严重性是宿主的职责，不是定时器的**；
 *  3. 宿主未注入 `reportError` 时（单测 / 库模式）退化为 `logger.error`，不静默丢错；
 *  4. 周期继续 —— 一次失败不中断后续周期（否则一个瞬时网络抖动会永久停掉扫描）。
 *
 * 调用方想自定义错误处理，就在 `fn` 内部自己 try。
 */
function runGuarded(
    ctx: DasepContext,
    kind: DasepTaskErrorInfo['kind'],
    delayMs: number,
    fn: () => void | Promise<void>,
): () => void {
    return () => {
        try {
            const r = fn()
            if (r && typeof (r as Promise<void>).catch === 'function') {
                void (r as Promise<void>).catch(err => reportTaskError(ctx, kind, delayMs, err))
            }
        } catch (err) {
            reportTaskError(ctx, kind, delayMs, err)
        }
    }
}

/**
 * 异常上抛宿主 + 兜底留痕。
 *
 * 两道都做，因为它们职责不同、都不能省：
 *  - `ctx.reportError` 是**控制面**通道，宿主据此计数、熔断、决定退出；
 *  - `logger.error` 是**取证面**，宿主 reporter 可能只计数不落盘，崩溃现场就没了。
 */
function reportTaskError(
    ctx: DasepContext,
    kind: DasepTaskErrorInfo['kind'],
    delayMs: number,
    cause: unknown,
): void {
    // 1) 上抛给宿主。宿主实现自身抛错也不能连锁 —— 连它一起兜住。
    try {
        ctx.reportError?.({ kind, delayMs, cause })
    } catch {
        // 宿主 reporter 失败：继续走日志，绝不逃逸
    }
    // 2) 取证兜底。reason 而非 stack：stack 会被宿主 reporter 收去，重复打两遍只是噪音。
    try {
        const reason = cause instanceof Error ? cause.message : String(cause)
        ctx.dasepLogger?.error(`[dasep timer] ${kind} 任务异常（${delayMs}ms）: ${reason}`)
    } catch {
        // 连日志都不可用时静默吞掉：此处绝不能让异常逃逸
    }
}

/**
 * 每 `delayMs` 毫秒执行一次 `fn`。
 *
 * @param ctx 插件 context，用于取定时器与注册清理
 * @param delayMs 周期（毫秒）。小于 1 视为 1，避免 0 造成忙等
 * @param fn 周期任务。异常被捕获并上报，不中断后续周期
 * @returns 注销函数。重复调用安全；通常无需手动调用，context 销毁会自动清理
 */
export function everyInterval(
    ctx: DasepContext,
    delayMs: number,
    fn: () => void | Promise<void>,
): TimerDisposer {
    const delay = Math.max(1, Math.floor(delayMs));
    const tick = runGuarded(ctx, 'interval', delay, fn);

    // 优先用 DSH 定时器服务：它经 ctx.effect 包装，随 context 自动清理。
    // 只认 `ctx.dasepTimer` 服务本体（DSH 官方注册名 timer，契约统一 dasep 前缀），
    // 不碰 ctx 上平铺的 mixin（见 context.types.ts 的理由）。
    if (typeof ctx.dasepTimer?.interval === 'function') {
        return ctx.dasepTimer.interval(tick, delay);
    }

    // 退回自带实现：自己清定时器，并挂到 context 销毁上。
    const handle = setInterval(tick, delay);

    let disposed = false;
    const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        clearInterval(handle);
    };

    onStop(ctx, dispose);
    return dispose;
}

/**
 * 延迟 `delayMs` 毫秒后执行一次 `fn`。
 *
 * 语义与 `setTimeout` 一致，区别同样在于自动清理：context 在触发前销毁则**不再执行**
 * （不会留下「卸载后又跑一次」的尾巴）。
 *
 * @returns 注销函数。重复调用安全
 */
export function onceAfter(
    ctx: DasepContext,
    delayMs: number,
    fn: () => void | Promise<void>,
): TimerDisposer {
    const delay = Math.max(0, Math.floor(delayMs));
    const fire = runGuarded(ctx, 'timeout', delay, fn);

    if (typeof ctx.dasepTimer?.timeout === 'function') {
        return ctx.dasepTimer.timeout(fire, delay);
    }

    const handle = setTimeout(fire, delay);

    let disposed = false;
    const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        clearTimeout(handle);
    };

    onStop(ctx, dispose);
    return dispose;
}

/**
 * 节流：返回包装后的函数，`delayMs` 内重复调用只执行一次（首次立即执行）。
 * 适合「文件变动 → 触发处理」这类高频事件。
 *
 * ## 首沿也走宿主通道
 *
 * 节流天然有两个沿：首沿在**调用方栈**里执行、尾沿在**定时器**里执行。
 * 本实现两个沿都经 {@link runGuarded}，即首沿的异常也**上抛宿主而非抛给调用方**。
 * 这是刻意的：节流函数被当作后台/防抖处理器使用，让它的失败语义在两个沿之间
 * 保持一致（尾沿绝不能逃逸，首沿也不应逃逸），否则同一次失败会因落在哪个沿
 * 而走两条完全不同的错误路径。调用方若要自己 try，请直接调 `fn`。
 *
 * @returns 带 `.dispose()` 的包装函数；`.dispose()` 丢弃尾随的待执行调用
 */
export function throttled<F extends (...args: any[]) => void>(
    ctx: DasepContext,
    fn: F,
    delayMs: number,
): F & { dispose: TimerDisposer } {
    const delay = Math.max(1, Math.floor(delayMs));
    const run = runGuarded(ctx, 'throttled', delay, () => fn());

    if (typeof ctx.dasepTimer?.throttle === 'function') {
        // 显式实例化泛型：throttle<F> 返回 WithDispose<F>，由 TS 从实参反推会得到
        // WithDispose<() => void>，无法证明它满足调用方要求的 F & {dispose}。
        // run 本身就是 () => void，cast 到 F 在运行期是恒等变换。
        return ctx.dasepTimer.throttle<F>(run as F, delay);
    }

    let lastCall = -Infinity;
    let trailing: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;

    const wrapped = ((...args: any[]) => {
        const now = Date.now();
        const remaining = delay - (now - lastCall);
        if (remaining <= 0) {
            lastCall = now;
            run();
        } else if (trailing === undefined) {
            trailing = setTimeout(() => {
                trailing = undefined;
                if (disposed) return;
                lastCall = Date.now();
                run();
            }, remaining);
        }
    }) as F & { dispose: TimerDisposer };

    wrapped.dispose = (): void => {
        disposed = true;
        if (trailing !== undefined) {
            clearTimeout(trailing);
            trailing = undefined;
        }
    };

    onStop(ctx, wrapped.dispose);
    return wrapped;
}
