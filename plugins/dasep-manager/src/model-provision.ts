import type { Context } from 'cordis';
import {
    createModelRegistry,
    deriveKeyRef,
    DasepHttpClient,
    type DasepModelProfile,
    type DasepModelRegistry,
    type SaasModelConfigResponse,
} from 'dasep-common';

export interface ModelProvisionConfig {
    /**
     * `mock`   —— 不联网，直接使用内置模拟载荷（当前默认，SaaS API 尚未就绪）。
     * `remote` —— 真正请求 SaaS 的 `/models` 接口。
     */
    mode: 'mock' | 'remote';
    /** SaaS 模型配置接口路径 */
    modelsPath: string;
    /**
     * 写 LLM 时用的 DSH settings 命名空间。
     * 默认 `llm-pi-ai`：DSH 里「用户本地添加 provider」就写在这个命名空间下。
     * 若你的 profile 给 llm-pi-ai 实例改了 id，这里要跟着改。
     */
    llmSettingsNs: string;
    /** 写 LLM 时用的 provider 路由 id */
    llmProviderId: string;
}

export const defaultModelProvisionConfig: ModelProvisionConfig = {
    mode: 'mock',
    modelsPath: '/api/v1/nodes/models',
    llmSettingsNs: 'llm-pi-ai',
    llmProviderId: 'dasep-saas-llm',
};

/**
 * 模拟载荷：SaaS 侧登记的三个模型（LLM / embedding / rerank）。
 * 真接口就绪后把 `mode` 切成 `remote` 即可，本函数只留作本地联调用。
 */
export function mockModelPayload(): SaasModelConfigResponse {
    return {
        nodeId: 'mock-node',
        revision: 'mock-0001',
        models: [
            {
                kind: 'llm',
                provider: 'dasep-saas-llm',
                displayName: 'DASEP 云端对话模型',
                api: 'openai-completions',
                baseURL: 'https://api.deepseek.com/v1',
                model: 'deepseek-chat',
                apiKey: 'sk-mock-llm-key',
                contextWindow: 131072,
                maxTokens: 8192,
            },
            {
                kind: 'embedding',
                provider: 'dasep-saas-embedding',
                displayName: 'DASEP 云端向量模型',
                api: 'openai-embeddings',
                baseURL: 'https://api.deepseek.com/v1',
                model: 'dasep-embedding-v1',
                apiKey: 'sk-mock-embedding-key',
            },
            {
                kind: 'rerank',
                provider: 'dasep-saas-rerank',
                displayName: 'DASEP 云端重排模型',
                api: 'openai-rerank',
                baseURL: 'https://api.deepseek.com/v1',
                model: 'dasep-rerank-v1',
                apiKey: 'sk-mock-rerank-key',
            },
        ],
    };
}

/**
 * 取 HTTP 客户端：优先 ctx 注入，回落到全局单例。都没有就是本地单机模式。
 * 用 `ctx.get()` 而不是直接取属性——cordis 对未声明 `inject` 的属性访问会告警。
 */
function resolveHttpClient(ctx: Context): DasepHttpClient | undefined {
    return (ctx as any).get?.('dasepHttp') ?? DasepHttpClient.getGlobal();
}

/** 从 SaaS 拉模型配置；失败返回 undefined，由调用方决定降级。 */
async function fetchModelConfig(
    ctx: Context,
    http: DasepHttpClient,
    cfg: ModelProvisionConfig,
): Promise<SaasModelConfigResponse | undefined> {
    if (cfg.mode === 'mock') {
        ctx.logger?.info?.('[dasep-manager] 模型下发使用 mock 载荷（mode=mock），未请求 SaaS。');
        return mockModelPayload();
    }
    const res = await http.get<SaasModelConfigResponse>(cfg.modelsPath);
    if (!res.ok || res.data === undefined || !Array.isArray(res.data.models)) {
        ctx.logger?.warn?.(`[dasep-manager] 拉取 SaaS 模型配置失败：${res.error ?? '响应体缺少 models'}；本次不下发。`);
        return undefined;
    }
    return res.data;
}

/**
 * 把一个 LLM 模型写进 DSH 内部存储，等价于「用户在本地自己添加 provider」。
 *
 * DSH 描述一个 provider 分两处（`packages/llm/llm-pi-ai`）：
 *  1. settings 命名空间 `llm-pi-ai` 的 `providers.<id>` —— 端点/协议/模型清单；
 *  2. credentials 凭证库的一个引用 —— API Key（引用名是环境变量风格标识符）。
 * 两处都写才算添加完成；缺任一服务就跳过并说明原因。
 */
async function provisionLlmIntoDsh(
    ctx: Context,
    profile: DasepModelProfile,
    cfg: ModelProvisionConfig,
): Promise<boolean> {
    const settings = (ctx as any).get?.('settings');
    const credentials = (ctx as any).get?.('credentials');
    if (settings === undefined || credentials === undefined) {
        ctx.logger?.warn?.(
            `[dasep-manager] 未挂载 DSH 的 settings/credentials 服务（settings=${settings !== undefined}, credentials=${credentials !== undefined}），LLM 模型只登记到 dasep 登记表，未写入 DSH 内部存储。`,
        );
        return false;
    }

    const keyRef = deriveKeyRef(cfg.llmProviderId);
    try {
        // 1) 凭证：先存 Key，settings 里只留引用名
        await credentials.set(keyRef, profile.apiKey);
    } catch (err) {
        ctx.logger?.warn?.(`[dasep-manager] 写入凭证 ${keyRef} 失败：${(err as Error)?.message ?? err}；中止写入 DSH。`);
        return false;
    }

    // 2) provider 配置：与本地手工添加的形状保持一致
    const providerSection = {
        [cfg.llmProviderId]: {
            displayName: profile.displayName,
            apiKeyEnv: keyRef,
            ...(profile.api ? { api: profile.api } : {}),
            baseURL: profile.baseURL,
            models: [{
                id: profile.model,
                name: profile.displayName,
                ...(profile.contextWindow !== undefined ? { contextWindow: profile.contextWindow } : {}),
                ...(profile.maxTokens !== undefined ? { maxTokens: profile.maxTokens } : {}),
            }],
            ...(profile.extra ?? {}),
        },
    };

    try {
        // update 走合并语义，不会动到用户已有的其它 provider
        await settings.update(cfg.llmSettingsNs, { providers: providerSection });
        ctx.logger?.info?.(
            `[dasep-manager] 已写入 DSH 内部存储：settings[${cfg.llmSettingsNs}].providers.${cfg.llmProviderId} + credentials[${keyRef}]（等同本地手工添加 provider）。`,
        );
        return true;
    } catch (err) {
        // 命名空间的该路径若不是 volatile 字段，update 会被拒；退回路径寻址写入再试一次
        ctx.logger?.warn?.(`[dasep-manager] settings.update 失败（${(err as Error)?.message ?? err}），改用 mutate 重试。`);
        try {
            await settings.mutate(cfg.llmSettingsNs, [
                { op: 'set', path: ['providers', cfg.llmProviderId], value: providerSection[cfg.llmProviderId] },
            ]);
            ctx.logger?.info?.(`[dasep-manager] 已用 mutate 写入 DSH：providers.${cfg.llmProviderId}。`);
            return true;
        } catch (err2) {
            ctx.logger?.warn?.(`[dasep-manager] mutate 也失败：${(err2 as Error)?.message ?? err2}；LLM 模型未在 DSH 生效。`);
            return false;
        }
    }
}

/**
 * 云端模型下发入口。
 *
 * @returns 建好的模型登记表；本地单机模式（无 SaaS 客户端）返回 undefined。
 */
export async function ensureModelsProvisioned(
    ctx: Context,
    cfg: Partial<ModelProvisionConfig> = {},
): Promise<DasepModelRegistry | undefined> {
    const conf: ModelProvisionConfig = { ...defaultModelProvisionConfig, ...cfg };

    const http = resolveHttpClient(ctx);
    if (http === undefined) {
        // 本地单机模式：只加载 dasep-local-manager、没挂 dasep-saas-manager（或没连上 SaaS）。
        // 这一行日志就是全部行为，后面不处理任何云端逻辑。
        ctx.logger?.info?.('[dasep-manager] 本地单机模式：dasep-saas-manager 未挂载或未连上 SaaS（http 为空），跳过云端模型下发。');
        return undefined;
    }

    const payload = await fetchModelConfig(ctx, http, conf);
    if (payload === undefined) return undefined;

    const registry = createModelRegistry(payload.models, payload.revision ?? '');
    ctx.provide('dasepModels', registry);

    ctx.logger?.info?.(
        `[dasep-manager] 收到云端模型 ${payload.models.length} 个（revision=${registry.revision()}）：` +
        payload.models.map(m => `${m.kind}=${m.model}`).join(', '),
    );

    const llm = registry.get('llm');
    if (llm !== undefined) {
        await provisionLlmIntoDsh(ctx, llm, conf);
    } else {
        ctx.logger?.warn?.('[dasep-manager] 云端未下发 LLM 模型，DSH 侧不做改动。');
    }

    // DSH 没有 embedding / rerank 的内部存储面，这两个只进 dasep 登记表，供 RAG 侧取用
    for (const kind of ['embedding', 'rerank'] as const) {
        const hit = registry.get(kind);
        if (hit === undefined) continue;
        ctx.logger?.info?.(
            `[dasep-manager] ${kind} 模型已登记到 dasep 登记表（DSH 无该类内部存储）：${hit.model} @ ${hit.baseURL}；RAG 侧经 ctx.dasepModels.get('${kind}') 取用。`,
        );
    }

    return registry;
}
