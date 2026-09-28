import type { Context } from "cordis";
import { DSH_HOOKS, onStart, onStop } from "dasep-common";

export const name = "dasep-telemetry-monitor";

export function apply(ctx: Context, _cfg: any) {
    const counts: Record<string, number> = {};
    for (const h of DSH_HOOKS) counts[h] = 0;

    ctx.on("start", async () => {
        ctx.logger.info(
            `[telemetry] mounted. 分别监听 ${DSH_HOOKS.length} 个钩子: ${DSH_HOOKS.join(", ")}`,
        );
    });

    // —— 分钩子订阅：每个钩子一个独立监听，不再统一走 dsh 的 switch ——
    // 注：若上游只发统一 `dsh` 事件，由 dasep 桥（hook-router，未来置于 dasep-manager）
    // 负责扇出为同名独立事件；本插件只做纯订阅，不重复 emit，避免双发。
    for (const hook of DSH_HOOKS) {
        (ctx as any).on(hook, (payload: Record<string, unknown>) => {
            counts[hook] = (counts[hook] ?? 0) + 1;
            const ts = payload?.ts ?? Date.now();
            const extra = { ...payload };
            delete (extra as any).type;
            ctx.logger.info(
                `[telemetry] hook=${hook} #${counts[hook]} ts=${ts} ${JSON.stringify(extra)}`,
            );
        });
    }

    onStop(ctx, async () => {
        ctx.logger.info(
            `[telemetry] unmounted. totalEvents=${Object.values(counts).reduce((a, b) => a + b, 0)} byType=${JSON.stringify(counts)}`,
        );
    });
}
