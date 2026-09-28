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
/** 三种模型，顺序即 SaaS 下发的约定顺序。 */
export const DASEP_MODEL_KINDS = ['llm', 'embedding', 'rerank'];
/** 按种类建表，重名以先出现者为准。 */
export function createModelRegistry(models, revision = '') {
    const byKind = new Map();
    for (const kind of DASEP_MODEL_KINDS) {
        const hit = models.find(m => m.kind === kind);
        if (hit !== undefined)
            byKind.set(kind, hit);
    }
    return {
        list: () => models,
        get: (kind) => byKind.get(kind),
        has: (kind) => byKind.has(kind),
        revision: () => revision,
    };
}
/**
 * 由 provider 路由 id 推导凭证引用名，与 DSH 的 `deriveKeyRef` 同规则
 * （`packages/client/ui-settings-models/src/client/store.ts`）。
 * DSH 的凭证引用必须是 shell 标识符：`^[A-Za-z_][A-Za-z0-9_]*$`。
 */
export function deriveKeyRef(provider) {
    return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;
}
//# sourceMappingURL=model.types.js.map