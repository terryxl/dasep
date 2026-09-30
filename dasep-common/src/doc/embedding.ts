/**
 * embedding 客户端（dasep-common / doc —— 摄取与检索共用的向量化入口）
 *
 * 放契约层而非插件内：`dasep-knowledge-ingest`（入库向量化）与 `dasep-rag-bridge`
 * （query 向量化做语义召回）都依赖它，插件之间不能互相 import（只依赖 dasep-common）。
 *
 * 可配 embedding 源（本机优先，见 docs/dasep/RAG-INGEST.zh.md §2/§10）：
 *  - `external`：app.json 顶层 `embedding.external`（本地外置 OpenAI 兼容接口，单机 RAG 靠它）；
 *  - `cloud`：`ctx.dasepModels` registry 的企业 embedding 模型（登录后拉取，明文 key 在内存）。
 *
 * 两者都走 OpenAI 兼容 `POST {baseUrl}/embeddings`。请求发往模型供应商地址，**不是我们的
 * SaaS API**，故不做 MAC 加密（加密只用于 dasep 云端接口，见 request-mac.ts）。
 */

import type { DasepContext } from '../types/context.types.ts'

/** embedding 客户端契约（摄取/检索共用）。 */
export interface EmbeddingClient {
    embed(texts: readonly string[]): Promise<Float32Array[]>
}

/** OpenAI 兼容 embedding HTTP 客户端。 */
export class HttpEmbeddingClient implements EmbeddingClient {
    private readonly baseUrl: string
    private readonly apiKey?: string
    private readonly model?: string

    constructor(baseUrl: string, apiKey?: string, model?: string) {
        this.baseUrl = baseUrl
        this.apiKey = apiKey
        this.model = model
    }

    async embed(texts: readonly string[]): Promise<Float32Array[]> {
        if (texts.length === 0) return []
        const url = `${this.baseUrl.replace(/\/+$/, '')}/embeddings`
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (this.apiKey) headers['authorization'] = `Bearer ${this.apiKey}`
        const res = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify({ model: this.model, input: [...texts] }),
        })
        if (!res.ok) {
            throw new Error(`embedding 请求失败（${res.status}）：${(await res.text()).slice(0, 300)}`)
        }
        const json = (await res.json()) as { data?: { embedding?: number[] | Float32Array }[] }
        const data = json?.data
        if (!Array.isArray(data)) throw new Error('embedding 响应缺少 data')
        return data.map((d) => new Float32Array(d.embedding ?? []))
    }
}

/**
 * 解析当前可用 embedding 客户端。
 *
 * 本机优先：`embedding.external` 配了用外置接口；否则 `ctx.dasepModels` 的企业 embedding。
 * 两者都不可用 → `undefined`（调用方显式降级，不静默）。
 */
export async function resolveEmbeddingClient(ctx: DasepContext): Promise<EmbeddingClient | undefined> {
    const ext = await readExternalEmbedding(ctx)
    if (ext) return new HttpEmbeddingClient(ext.baseUrl, ext.apiKey, ext.model)
    const emb = ctx.dasepModels?.defaultFor('embedding')
    if (emb?.baseURL) return new HttpEmbeddingClient(emb.baseURL, emb.apiKey, emb.model)
    return undefined
}

/** 从 app.json 读 `embedding.external`（本机优先源）。 */
async function readExternalEmbedding(
    ctx: DasepContext,
): Promise<{ baseUrl: string; apiKey?: string; model?: string } | undefined> {
    if (!ctx.dasepConfig) return undefined
    const ext = await ctx.dasepConfig.get<{ baseUrl?: string; apiKey?: string; model?: string }>(
        'embedding.external',
    )
    if (ext?.baseUrl) return { baseUrl: ext.baseUrl, apiKey: ext.apiKey, model: ext.model }
    return undefined
}
