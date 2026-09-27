import type {} from 'cordis';

/**
 * dasep 自定义钩子名（由 dasep 运行时/桥 发射，DSH 上游不自带这些名字）。
 * 与插件 package.json 的 `dsh.hooks` 清单一一对应。
 */
export type DshHookName =
    | 'before_prompt'
    | 'after_prompt'
    | 'before_invoke_skill'
    | 'after_invoke_skill'
    | 'before_invoke_connector'
    | 'after_invoke_connector'
    | 'on_error';

/**
 * dasep 钩子事件载荷。type 决定钩子种类；其余字段按钩子不同而异。
 */
export interface DshHookPayload {
    type: DshHookName;
    /** 事件发生时间戳(ms) */
    ts: number;
    /** 会话/请求标识，可选 */
    sessionId?: string;
    /** 钩子相关上下文（prompt 文本、skill 名、connector 名、错误信息等） */
    [key: string]: unknown;
}

/** dasep 全部订阅钩子（与 DshHookName 同步，供桥/插件枚举用） */
export const DSH_HOOKS: readonly DshHookName[] = [
    'before_prompt',
    'after_prompt',
    'before_invoke_skill',
    'after_invoke_skill',
    'before_invoke_connector',
    'after_invoke_connector',
    'on_error',
] as const;

declare module 'cordis' {
    export interface Events {
        "approval/asked": (payload: { id: string }) => void;
        "start": () => Promise<void>;
        "stop": () => Promise<void>;
        /**
         * dsh 统一事件（原始报文传输层）。
         * 桥/运行时可只发这一个事件，再由 hook-router 扇出为下面各独立钩子事件。
         * @param payload dsh原始报文
         */
        "dsh": (payload: Record<string, unknown>) => void;
        // —— 以下为分钩子独立事件：插件可 `ctx.on('before_prompt', ...)` 分别监听，不再统一走 dsh ——
        "before_prompt": (payload: DshHookPayload) => void;
        "after_prompt": (payload: DshHookPayload) => void;
        "before_invoke_skill": (payload: DshHookPayload) => void;
        "after_invoke_skill": (payload: DshHookPayload) => void;
        "before_invoke_connector": (payload: DshHookPayload) => void;
        "after_invoke_connector": (payload: DshHookPayload) => void;
        "on_error": (payload: DshHookPayload) => void;

        // —— DSH 内核真实 cordis 事件（订阅侧，供 hook-router 映射用）——
        // 来源：deepseek-harness packages/core/scope/src/scoped-events.generated.ts + session/known-event-types.ts
        // 注意：这些是 DSH 原生事件名，dasep 不发明；hook-router 把它们翻译成上面的 dasep 钩子。
        // 载荷为 any（DSH 类型不在 dasep 依赖里），仅标注关键字段。
        "agent/pre-step": (payload: { agent?: unknown; messages?: unknown[]; turn: number; step: number; signal?: unknown }, next?: () => Promise<unknown>) => void | Promise<unknown>;
        "turn/end": (payload: { agent?: unknown; turn: number }) => void;
        "tools/pre-execute": (exec: { name: string; arguments?: unknown; agent?: unknown }, next?: () => Promise<unknown>) => void | Promise<unknown>;
        "tools/result": (exec: { name: string; arguments?: unknown; agent?: unknown }, result: unknown) => void;
        "agent/error": (payload: { agent?: unknown; turn: number; step: number; error: unknown }) => void;
        "agent/request-error": (payload: { agent?: unknown; turn: number; step: number; provider: string; failure: unknown; retryPolicy?: unknown; signal?: unknown }, next?: () => Promise<unknown>) => void | Promise<unknown>;
    }
}

  