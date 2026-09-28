/** 注册「启动」回调；两套事件名谁先到算谁，只执行一次。 */
export function onStart(ctx, fn) {
    let done = false;
    const run = () => {
        if (done)
            return undefined;
        done = true;
        return fn();
    };
    ctx.on('ready', run);
    ctx.on('start', run);
}
/** 注册「停止」回调；两套事件名谁先到算谁，只执行一次。 */
export function onStop(ctx, fn) {
    let done = false;
    const run = () => {
        if (done)
            return undefined;
        done = true;
        return fn();
    };
    ctx.on('dispose', run);
    ctx.on('stop', run);
}
//# sourceMappingURL=lifecycle.js.map