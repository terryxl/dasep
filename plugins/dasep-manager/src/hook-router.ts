/**
 * dasep hook-router —— DSH 原生事件 → dasep 独立钩子 的映射/扇出层。
 *
 * 为什么需要它：
 *   DeepSeek harness（DSH）内核自己有一套 cordis 事件（tools/pre-execute、
 *   tools/result、agent/pre-step、agent/error …），但**没有** dasep 发明的
 *   before_prompt / before_invoke_skill / before_invoke_connector 这些名字。
 *   hook-router 订阅 DSH 原生事件，翻译成 dasep 的 7 个独立钩子并发到同一个
 *   ctx，下游插件（telemetry-monitor、guardrail、audit …）即可用
 *   `ctx.on('before_invoke_connector', …)` 分钩子订阅。
 *
 * 真实事件名证据（deepseek-harness 源码）：
 *   - packages/core/scope/src/scoped-events.generated.ts（cordis 事件面）
 *   - packages/core/session/src/known-event-types.ts（会话事件词表）
 *   - packages/extensions/tool-cordis/src/api-catalog.ts（各事件 listener 签名）
 *
 * 关于 hook/invoked / hook/result：
 *   这两个是 DSH 的「Claude-Code 钩子协议」自有日志事件（跑 PreToolUse/Stop
 *   这类外部钩子命令时追加到 session），与 dasep 的 skill/connector 调用无关，
 *   **不要用它们驱动 dasep 钩子**。
 *
 * 重要：本模块只做「观察 + 翻译 + 重发」，对 DSH 的 waterfall 事件
 * （tools/pre-execute / agent/pre-step / agent/request-error）一律转发 next()，
 * 绝不阻断/改写业务管线。
 */

export type ToolKind = 'skill' | 'connector' | 'other';

export interface HookRouterOptions {
    /**
     * 工具名 → 类型分类器。默认按前缀判断：
     *   connector* / dasep-connector* → connector
     *   skill*     / dasep-skill*     → skill
     *   其余 → other（不扇出到 skill/connector 钩子）
     */
    classifyTool?: (toolName: string) => ToolKind;
    /** 是否打印映射日志（最小联通版默认 true） */
    verbose?: boolean;
}

const defaultClassify = (toolName: string): ToolKind => {
    const n = toolName.toLowerCase();
    if (/^connector[\/-]/.test(n) || n.includes('dasep-connector')) return 'connector';
    if (/^skill[\/-]/.test(n) || n.includes('dasep-skill')) return 'skill';
    return 'other';
};

const agentId = (a: unknown): unknown => (a && typeof a === 'object' ? (a as Record<string, unknown>).id ?? a : a);

/**
 * 在给定 cordis Context 上安装 hook-router。
 * @param ctx  与 DSH 同源的 cordis Context（in-process 时即 DSH 运行时 ctx；
 *             out-of-process 时由桥把 DSH 事件转发进此 ctx）。
 * @returns 卸载函数（逐个 off 订阅）
 */
export function installHookRouter(ctx: any, opts: HookRouterOptions = {}): () => void {
    const classify = opts.classifyTool ?? defaultClassify;
    const verbose = opts.verbose ?? true;
    const log = (...args: unknown[]) => {
        if (!verbose) return;
        if (ctx?.logger?.info) ctx.logger.info('[hook-router]', ...args);
        else console.log('[hook-router]', ...args);
    };

    const offs: Array<() => void> = [];
    // cordis listener 形态：payload + 可选 next（waterfall 事件才有 next）。
    // 用 any 放宽以兼容「有 next / 无 next / 多参(result)」三种 handler 签名。
    type DshListener = (...args: any[]) => any;
    const sub = (name: string, fn: DshListener) => {
        (ctx as any).on(name, fn);
        offs.push(() => (ctx as any).off?.(name, fn));
    };

    // —— prompt 生命周期 ——
    // before_prompt ← agent/pre-step（一个 step 开始前，prompt 尚未提交）
    sub('agent/pre-step', (p: any, next?: () => Promise<unknown>) => {
        (ctx as any).emit('before_prompt', {
            type: 'before_prompt',
            ts: Date.now(),
            turn: p?.turn,
            step: p?.step,
            agent: agentId(p?.agent),
        });
        log('agent/pre-step → before_prompt', '(turn=' + p?.turn + ', step=' + p?.step + ')');
        return next?.();
    });

    // after_prompt ← turn/end（best-effort：DSH 是否 emit 取决于版本，
    // 若未 emit，after_prompt 不会触发，需要在真实 DSH 里用 step/end 边界确认）
    sub('turn/end', (p: any) => {
        (ctx as any).emit('after_prompt', {
            type: 'after_prompt',
            ts: Date.now(),
            turn: p?.turn,
            agent: agentId(p?.agent),
        });
        log('turn/end → after_prompt', '(turn=' + p?.turn + ')');
    });

    // —— 工具（skill / connector 本质都是 DSH tool）——
    const handleToolPre = (exec: any, next?: () => Promise<unknown>) => {
        const kind = classify(exec?.name ?? '');
        if (kind === 'connector') {
            (ctx as any).emit('before_invoke_connector', {
                type: 'before_invoke_connector',
                ts: Date.now(),
                tool: exec?.name,
                args: exec?.arguments,
                agent: agentId(exec?.agent),
            });
            log('tools/pre-execute(' + exec?.name + ') → before_invoke_connector');
        } else if (kind === 'skill') {
            (ctx as any).emit('before_invoke_skill', {
                type: 'before_invoke_skill',
                ts: Date.now(),
                tool: exec?.name,
                args: exec?.arguments,
                agent: agentId(exec?.agent),
            });
            log('tools/pre-execute(' + exec?.name + ') → before_invoke_skill');
        } else {
            log('tools/pre-execute(' + exec?.name + ') → (未分类工具，跳过)');
        }
        return next?.();
    };
    const handleToolResult = (exec: any, result: unknown) => {
        const kind = classify(exec?.name ?? '');
        if (kind === 'connector') {
            (ctx as any).emit('after_invoke_connector', {
                type: 'after_invoke_connector',
                ts: Date.now(),
                tool: exec?.name,
                args: exec?.arguments,
                agent: agentId(exec?.agent),
                ok: !(result as any)?.error,
            });
            log('tools/result(' + exec?.name + ') → after_invoke_connector');
        } else if (kind === 'skill') {
            (ctx as any).emit('after_invoke_skill', {
                type: 'after_invoke_skill',
                ts: Date.now(),
                tool: exec?.name,
                args: exec?.arguments,
                agent: agentId(exec?.agent),
                ok: !(result as any)?.error,
            });
            log('tools/result(' + exec?.name + ') → after_invoke_skill');
        } else {
            log('tools/result(' + exec?.name + ') → (未分类工具，跳过)');
        }
    };
    sub('tools/pre-execute', handleToolPre);
    sub('tools/result', handleToolResult);

    // —— 错误 ——
    sub('agent/error', (p: any) => {
        (ctx as any).emit('on_error', {
            type: 'on_error',
            ts: Date.now(),
            source: 'agent/error',
            turn: p?.turn,
            step: p?.step,
            agent: agentId(p?.agent),
            error: String(p?.error),
        });
        log('agent/error → on_error', '(' + String(p?.error)?.slice(0, 80) + ')');
    });
    sub('agent/request-error', (p: any, next?: () => Promise<unknown>) => {
        (ctx as any).emit('on_error', {
            type: 'on_error',
            ts: Date.now(),
            source: 'agent/request-error',
            turn: p?.turn,
            step: p?.step,
            agent: agentId(p?.agent),
            provider: p?.provider,
        });
        log('agent/request-error → on_error', '(provider=' + p?.provider + ')');
        return next?.();
    });

    log('installed. subscribed DSH native events → fans out to dasep hooks.');
    return () => {
        for (const off of offs) off();
        log('uninstalled.');
    };
}
