/**
 * 三类模型 → DSH settings 的投影（**不含密钥**，落盘可重启）。
 *
 * 与 credentials.ts 的分工（三类模型落点不同，见 docs/dasep/dsh-capability.zh.md §2.3/§2.3.1）：
 *  - **LLM**：投影进 `llm-pi-ai.providers`（DSH 原生），桌面 UI 由此能列出并选择模型；
 *    `apiKeyEnv` 只填标记串（`cloudKeyMarker(modelId)`），真 Key 由
 *    {@link MemoryFirstCredentialProvider} 调用时注入。
 *  - **Embedding / Rerank**：投影进 `dasep-models.models`（dasep 自建命名空间，
 *    `dasep-desktop/host/dasep-models.ts`），带 `source: 'cloud'` 供配置面区分云端/本地。
 *
 * ⚠️ **形状铁律**：`llm-pi-ai` 的 `providers` 是 `z.dict(profile)` —— **route 是 dict 的 key**，
 * 不是值里的字段。写成数组会被 `resolveProviders` 直接抛错
 * （vendor `llm-pi-ai/src/config.ts:414`）。所以这里是 `Record<route, profile>`。
 *
 * 铁律：投影里**没有真 Key**；写进 settings 的 `apiKeyEnv` 只是「这条是云端统管」的判据 +
 * 合法的凭据引用名。真 Key 零落盘（L-6）。
 */

import {
    type DasepModelProfile,
    type DasepModelRegistry,
    type DshDasepModelEntry,
    type DshLlmProviderProfile,
    type DshLlmProvidersProjection,
    type DshSettingsService,
    cloudKeyMarker,
} from 'dasep-common'

/** 默认命名空间常量（与 `dasep-desktop/host/dasep-models.ts` 的插件 id 一致）。 */
export const DEFAULT_LLM_NS = 'llm-pi-ai'
export const DEFAULT_DASEP_MODELS_NS = 'dasep-models'

/** 单条 LLM 条目 → `llm-pi-ai.providers` 的档案值（route 由调用方当 key）。 */
export function projectLlm(profile: DasepModelProfile): DshLlmProviderProfile {
    return {
        displayName: profile.displayName || profile.provider,
        // 不在 DSH 自带 catalog 里的 route 必须显式给 api，否则 assertServiceable 拒收；
        // 云端下发里没有就不写（让 catalog 自带协议生效）。
        ...(profile.api ? { api: profile.api } : {}),
        baseURL: profile.baseURL,
        models: [{ id: profile.model }],
        apiKeyEnv: cloudKeyMarker(profile.modelId),
    }
}

/**
 * 把登记表里全部 LLM 条目投影成 `llm-pi-ai.providers` 的 **dict**（route → 档案）。
 * 同一 route 出现多条时**后者覆盖前者**（与「按 revision 整包替换」一致）。
 */
export function projectLlmRoutes(registry: DasepModelRegistry): DshLlmProvidersProjection {
    const out: Record<string, DshLlmProviderProfile> = {}
    for (const profile of registry.listByKind('llm')) out[profile.provider] = projectLlm(profile)
    return out
}

/**
 * 把登记表里 Embedding / Rerank 条目投影成 `dasep-models.models` 的条目数组。
 * 云端下发的都标 `source: 'cloud'`（本地自配的条目由设置页自己写，不经过这里）。
 */
export function projectDasepModels(registry: DasepModelRegistry): DshDasepModelEntry[] {
    const out: DshDasepModelEntry[] = []
    for (const kind of ['embedding', 'rerank'] as const) {
        for (const profile of registry.listByKind(kind)) {
            const dimensions = profile.extra?.['dimensions']
            out.push({
                kind,
                source: 'cloud',
                name: profile.displayName || profile.model,
                provider: profile.provider,
                model: profile.model,
                baseURL: profile.baseURL,
                apiKeyEnv: cloudKeyMarker(profile.modelId),
                ...(typeof dimensions === 'number' ? { dimensions } : {}),
            })
        }
    }
    return out
}

/**
 * 把 LLM 投影写进 DSH settings（非机密、落盘、进程重启后模型列表仍在）。
 *
 * `providers` 必须是 **dict**（见文件头铁律）。整批替换：云端下发即权威副本，
 * 不做逐条合并（合并会让下线的模型留在配置里）。
 */
export async function writeLlmProjection(
    settings: DshSettingsService,
    projections: DshLlmProvidersProjection,
    namespace: string = DEFAULT_LLM_NS,
): Promise<void> {
    await settings.update(namespace, { providers: projections })
}

/** 把 Embedding / Rerank 投影写进 `dasep-models`（同样是整批替换 `models` 数组）。 */
export async function writeDasepModels(
    settings: DshSettingsService,
    entries: readonly DshDasepModelEntry[],
    namespace: string = DEFAULT_DASEP_MODELS_NS,
): Promise<void> {
    await settings.update(namespace, { models: entries })
}
