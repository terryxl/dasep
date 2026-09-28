import type {} from 'cordis';
import type { DasepHttpClient } from '../http/dasep-client.ts';
import type { ILogger } from '../log/log.types.ts';
import type { DasepModelRegistry } from './model.types.ts';
import type { DshCredentialService, DshSettingsService } from './dsh-host.types.ts';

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

        /**
         * SaaS 客户端上线通知。由 `dasep-remote-client` 在注入 `ctx.dasepHttp` 后发射，
         * 供比它更早挂载的插件（如 dasep-manager）补跑云端逻辑，免除插件顺序要求。
         * @param client 已就绪的 SaaS HTTP 客户端
         */
        "dasep/saas-online": (client: DasepHttpClient) => void;
    }

    /**
     * dasep 注入的 cordis 服务。
     * 全部可选——本地单机模式下它们都不存在，调用方必须先判空再决定跳过。
     */
    export interface Context {
        /**
         * SaaS 控制面 HTTP 客户端（全局单例）。
         * 只有 `dasep-remote-client` 挂载并连通后才存在；
         * 本地单机模式（只加载 `dasep-local-manager`，不加载 saas 插件）下为 undefined。
         */
        dasepHttp?: DasepHttpClient;
        /** 工作节点当前可用模型登记表（LLM / embedding / rerank） */
        dasepModels?: DasepModelRegistry;
        /** DSH 原生设置服务——写入它就等于「用户在本地自己添加 provider」 */
        settings?: DshSettingsService;
        /** DSH 原生凭证服务——API Key 存这里，不进配置文件 */
        credentials?: DshCredentialService;
        /**
         * 注入的日志器（LOG.zh.md §3）。
         *
         * 由宿主创建、**scope 已固定为本插件的 pluginId**（如 `dasep-audit`），
         * 所以 `app.json` 的 `logging.overrides` 用插件 id 当键就能命中（§5.2）。
         * 插件要写子模块日志用 `ctx.dasepLogger.child('worker')`，
         * scope 变 `dasep-audit.worker`，仍会被 `dasep-audit` 的 override 覆盖。
         *
         * 插件**禁止**自己 new 文件句柄或直连 `dasep-storage`。
         * 宿主未注入时（单测、库模式）为 undefined，调用前先判空或走 `console`。
         */
        dasepLogger?: ILogger;
    }
}

  