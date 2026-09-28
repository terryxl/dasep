/**
 * 模型凭证模型。
 *
 * 云端 SaaS 为每个工作节点登记三套模型：LLM / Embedding / Rerank。
 * 三者的落点不同，这是理解本文件的钥匙：
 *  - LLM       → DSH 内部存储。DSH 用 `llm-pi-ai` 的 settings 命名空间 + credentials
 *                凭证库来描述一个 provider，用户在本地「添加模型」写的就是这两处，
 *                所以 dasep 也写这两处，效果与手工添加等价。
 *  - Embedding → DSH 没有对应内部存储（DSH 源码里搜不到 rerank/embedding 的模型配置面），
 *  - Rerank      属于 dasep RAG 侧的能力，由 dasep 自己的模型登记表持有。
 */

/** 云端登记的模型种类。 */
export type DasepModelKind = 'llm' | 'embedding' | 'rerank';

/** 三种模型，顺序即 SaaS 下发的约定顺序。 */
export const DASEP_MODEL_KINDS: readonly DasepModelKind[] = ['llm', 'embedding', 'rerank'] as const;

/** 一个模型凭证（SaaS 下发给工作节点的最小可用描述）。 */
export interface DasepModelProfile {
    /** 模型种类 */
    kind: DasepModelKind;
    /** 路由 id：LLM 即 DSH `llm-pi-ai` providers 下的键 */
    provider: string;
    /** 配置面展示名 */
    displayName: string;
    /** wire 协议，如 openai-completions / openai-embeddings */
    api?: string;
    /** 端点地址 */
    baseURL: string;
    /** 模型 id */
    model: string;
    /** 明文 API Key（下发后立即写入凭证库，不进配置文件） */
    apiKey: string;
    contextWindow?: number;
    maxTokens?: number;
    /** 厂商扩展字段（compat 等），原样透传给适配器 */
    extra?: Record<string, unknown>;
}

/** SaaS 模型配置接口的响应体。 */
export interface SaasModelConfigResponse {
    nodeId?: string;
    /** SaaS 侧配置版本号，用于判断是否需要重新下发 */
    revision?: string;
    models: DasepModelProfile[];
}

/**
 * 工作节点侧可用模型登记表。
 * LLM 之外种类的唯一落点（DSH 无 embedding/rerank 内部存储）。
 */
export interface DasepModelRegistry {
    list(): readonly DasepModelProfile[];
    get(kind: DasepModelKind): DasepModelProfile | undefined;
    has(kind: DasepModelKind): boolean;
    /** 该登记表来源的 SaaS 配置版本；mock 或本地模式下为空串 */
    revision(): string;
}

/** 按种类建表，重名以先出现者为准。 */
export function createModelRegistry(
    models: readonly DasepModelProfile[],
    revision = '',
): DasepModelRegistry {
    const byKind = new Map<DasepModelKind, DasepModelProfile>();
    for (const kind of DASEP_MODEL_KINDS) {
        const hit = models.find(m => m.kind === kind);
        if (hit !== undefined) byKind.set(kind, hit);
    }
    return {
        list: () => models,
        get: (kind: DasepModelKind) => byKind.get(kind),
        has: (kind: DasepModelKind) => byKind.has(kind),
        revision: () => revision,
    };
}

/**
 * 由 provider 路由 id 推导凭证引用名，与 DSH 的 `deriveKeyRef` 同规则
 * （`packages/client/ui-settings-models/src/client/store.ts`）。
 * DSH 的凭证引用必须是 shell 标识符：`^[A-Za-z_][A-Za-z0-9_]*$`。
 */
export function deriveKeyRef(provider: string): string {
    return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;
}
