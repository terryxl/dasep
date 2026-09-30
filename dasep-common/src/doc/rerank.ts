/**
 * rerank 客户端（dasep-common / doc —— RAG 精排入口，`dasep-rag-bridge` 消费）
 *
 * 放契约层而非插件内：与 `embedding.ts` 同理由（多插件共用、插件间不互相 import）。
 *
 * 可配 rerank 源（本机优先，同 embedding 口径）：
 *  - `external`：app.json 顶层 `rerank.external`（本地外置 OpenAI 兼容 rerank 接口，单机可选）；
 *  - `cloud`：`ctx.dasepModels` registry 的企业 rerank 模型（登录后拉取，明文 key 在内存）。
 *
 * 两者都走兼容 `POST {baseUrl}/rerank`（cohere / jina 等厂商的 documents 形态）。
 * 请求发往模型供应商地址，**不是我们的 SaaS API**，故不做 MAC 加密（见 request-mac.ts）。
 * 未配任何 rerank 源 → `resolveRerankClient` 返回 `undefined`，调用方显式降级（不静默）。
 */

import type { DasepContext } from '../types/context.types.ts'

/** rerank 客户端契约。返回与 `documents` 顺序对齐的 relevance score（0–1，越大越相关）。 */
export interface RerankClient {
    rerank(query: string, documents: readonly string[], topN?: number): Promise<number[]>
}

/** rerank 响应单条结果（results/data 两形态共用的宽松类型）。 */
interface RerankItem {
    index?: number
    relevance_score?: number
    score?: number
    relevance?: number
}

/** OpenAI 兼容 rerank HTTP 客户端（`POST {baseUrl}/rerank`，documents 形态）。 */
export class HttpRerankClient implements RerankClient {
    private readonly baseUrl: string
    private readonly apiKey?: string
    private readonly model?: string

    constructor(baseUrl: string, apiKey?: string, model?: string) {
        this.baseUrl = baseUrl
        this.apiKey = apiKey
        this.model = model
    }

    async rerank(query: string, documents: readonly string[], topN?: number): Promise<number[]> {
        if (documents.length === 0) return []
        const url = `${this.baseUrl.replace(/\/+$/, '')}/rerank`
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (this.apiKey) headers['authorization'] = `Bearer ${this.apiKey}`
        const body: Record<string, unknown> = { model: this.model, query, documents: [...documents] }
        if (topN !== undefined) body['top_n'] = topN

        const res = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
        })
        if (!res.ok) {
            throw new Error(`rerank 请求失败（${res.status}）：${(await res.text()).slice(0, 300)}`)
        }
        const json = (await res.json()) as {
            results?: RerankItem[]
            data?: RerankItem[]
        }
        // 宽容解析：results（cohere/jina 形态）或 data（OpenAI 兼容形态）
        const items = Array.isArray(json?.results) ? json.results : (json?.data ?? [])
        if (!Array.isArray(items)) throw new Error('rerank 响应缺少 results/data')

        const scores = new Array<number>(documents.length).fill(0)
        for (let i = 0; i < items.length; i++) {
            const it = items[i]
            const idx = it?.index ?? i
            if (idx < 0 || idx >= documents.length) continue
            scores[idx] = it?.relevance_score ?? it?.score ?? it?.relevance ?? 0
        }
        return scores
    }
}

/**
 * 解析当前可用 rerank 客户端。
 *
 * 本机优先：`rerank.external` 配了用外置接口；否则 `ctx.dasepModels` 的企业 rerank。
 * 两者都不可用 → `undefined`（调用方显式降级，不静默）。
 */
export async function resolveRerankClient(ctx: DasepContext): Promise<RerankClient | undefined> {
    const ext = await readExternalRerank(ctx)
    if (ext) return new HttpRerankClient(ext.baseUrl, ext.apiKey, ext.model)
    const rr = ctx.dasepModels?.defaultFor('rerank')
    if (rr?.baseURL) return new HttpRerankClient(rr.baseURL, rr.apiKey, rr.model)
    return undefined
}

/** 从 app.json 读 `rerank.external`（本机优先源）。 */
async function readExternalRerank(
    ctx: DasepContext,
): Promise<{ baseUrl: string; apiKey?: string; model?: string } | undefined> {
    if (!ctx.dasepConfig) return undefined
    const ext = await ctx.dasepConfig.get<{ baseUrl?: string; apiKey?: string; model?: string }>('rerank.external')
    if (ext?.baseUrl) return { baseUrl: ext.baseUrl, apiKey: ext.apiKey, model: ext.model }
    return undefined
}
