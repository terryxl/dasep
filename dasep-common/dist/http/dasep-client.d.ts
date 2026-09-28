/**
 * SaaS 控制面 HTTP 客户端（工作节点侧）。
 *
 * 由 `dasep-remote-client` 创建**全局单例**并注入 cordis 上下文（`ctx.dasepHttp`）；
 * 其它业务插件通过 `DasepHttpClient.getGlobal()` 或 `ctx.dasepHttp` 取用。
 *
 * 本地单机模式（只加载 `dasep-local-manager`）下没人创建它，
 * `getGlobal()` 返回 `undefined`，调用方据此走「跳过」分支。
 */
export interface DasepClientOption {
    baseUrl: string;
    serviceToken: string;
    requestTimeout: number;
}
export interface DasepRequestOptions {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    body?: unknown;
    headers?: Record<string, string>;
    /** 覆盖实例默认超时（ms） */
    timeoutMs?: number;
    signal?: AbortSignal;
}
/** 统一返回体：网络层失败也不抛，交给调用方判空。 */
export interface DasepRequestResult<T> {
    ok: boolean;
    status: number;
    data?: T;
    error?: string;
}
export declare class DasepHttpClient {
    readonly baseUrl: string;
    readonly serviceToken: string;
    readonly requestTimeout: number;
    constructor(opt: DasepClientOption);
    /** 拼完整 URL。path 允许带或不带前导斜杠。 */
    private urlOf;
    /** 发一次请求。GET 不带 body。 */
    request<T = unknown>(path: string, opt?: DasepRequestOptions): Promise<DasepRequestResult<T>>;
    get<T = unknown>(path: string, opt?: Omit<DasepRequestOptions, 'method' | 'body'>): Promise<DasepRequestResult<T>>;
    post<T = unknown>(path: string, body?: unknown, opt?: Omit<DasepRequestOptions, 'method' | 'body'>): Promise<DasepRequestResult<T>>;
    /** 探活：连得上且返回 2xx 即视为在线。 */
    health(): Promise<boolean>;
    private static _globalInstance;
    /** 设置全局实例，由 dasep-remote-client 调用；传 undefined 即撤销。 */
    static setGlobal(inst: DasepHttpClient | undefined): void;
    /** 业务插件获取全局 http 客户端；本地单机模式下为 undefined。 */
    static getGlobal(): DasepHttpClient | undefined;
}
//# sourceMappingURL=dasep-client.d.ts.map