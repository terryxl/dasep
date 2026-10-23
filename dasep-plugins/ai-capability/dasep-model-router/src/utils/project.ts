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
 *
 * ## 写入语义：对「云端那一支」做整组替换 + 回收，**不动用户自配**
 *
 * 云端下发的模型是**权威副本**，每次拉取都整组替换（绝不逐条合并——合并会让下线的模型
 * 留在配置里，见下）。但两个命名空间里**同时**存在**用户自配**的条目（配置面写入）：
 *  - LLM：用户自配的 route 的 `apiKeyEnv` 是 `<ROUTE>_API_KEY`（无云端标记）；
 *  - Embedding / Rerank：用户自配条目 `source: 'local'`。
 * 因此写入必须是「对账」，而不是「整段覆盖」：
 *  - 云端提供的条目 → **set**（覆盖旧值）；
 *  - 现有但云端本次**没下发**的云端条目 → **unset**（回收，否则会一直挂在配置面）；
 *  - 用户自配条目 → **一律保留**（绝不误删）。
 *
 * 这条对账逻辑**必须有读面**才成立（要知道「现有云端条目有哪些」）。`dasepSettings.describe()`
 * 提供该读面；缺失时降级为「整批 update」（不回收下线项，但也不动本地项）。
 */

import {
    type DasepModelProfile,
    type DasepModelRegistry,
    type DasepSettingsPathOp,
    type DshDasepModelEntry,
    type DshLlmProviderProfile,
    type DshLlmProvidersProjection,
    type DshSettingsService,
    cloudKeyMarker,
    isCloudManagedRef,
} from '@dasep-ai/common'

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

/** 普通对象判定（数组 / null / 类实例不算）。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 读命名空间的**用户层**（`settings.describe()` 的 `user` 字段）。
 *
 * 返回 `undefined` 表示「读不到」（bridge 未提供 `describe` / 该命名空间未挂载 / 抛错）——
 * 调用方据此降级为整批 `update`，不得把「读不到」当成「没有内容」而整段覆盖。
 */
function readUserSection(settings: DshSettingsService, ns: string): Record<string, unknown> | undefined {
    if (typeof settings.describe !== 'function') return undefined
    try {
        const view = settings.describe({ redactSecrets: true }).find((row) => row.ns === ns)
        const section = view?.user ?? view?.value
        return isPlainObject(section) ? section : undefined
    } catch {
        return undefined
    }
}

/**
 * 把 LLM 投影写进 DSH settings（非机密、落盘、进程重启后模型列表仍在）。
 *
 * `providers` 必须是 **dict**（见文件头铁律）。写入是**对账**而非整段覆盖：
 *  - 云端提供的 route → `set`（覆盖）；
 *  - 现有云端 route 但本次未下发 → `unset`（回收，避免下线的模型一直挂在配置面）；
 *  - 用户自配 route（`apiKeyEnv` 无云端标记）→ **保留**。
 *
 * 现有云端 route 的来源，优先读存储（`describe`）；读不到时退用调用方给的
 * `previousCloudRoutes`（上一份登记表的 route），仍能回收，只是拿不到「用户手改的云端项」。
 *
 * @param settings - DSH settings 服务（`ctx.dasepSettings`）。
 * @param projections - 本次云端下发的 route → 档案。
 * @param namespace - 目标命名空间（缺省 `llm-pi-ai`）。
 * @param previousCloudRoutes - 上一份登记表的 LLM route（读面缺失时的回收依据）。
 */
export async function writeLlmProjection(
    settings: DshSettingsService,
    projections: DshLlmProvidersProjection,
    namespace: string = DEFAULT_LLM_NS,
    previousCloudRoutes: readonly string[] = [],
): Promise<void> {
    const current = readUserSection(settings, namespace)
    const currentProviders = isPlainObject(current?.['providers'])
        ? (current['providers'] as Record<string, DshLlmProviderProfile>)
        : undefined

    const ops: DasepSettingsPathOp[] = []
    // 待回收的现有云端 route：能读到就用「存储里带云端标记的」；读不到用上一份登记表的 route。
    const existingCloudRoutes = currentProviders !== undefined
        ? Object.entries(currentProviders)
            .filter(([, profile]) => isCloudManagedRef(profile?.apiKeyEnv))
            .map(([route]) => route)
        : previousCloudRoutes
    for (const route of existingCloudRoutes) {
        if (!(route in projections)) ops.push({ op: 'unset', path: ['providers', route] })
    }
    for (const [route, profile] of Object.entries(projections)) {
        ops.push({ op: 'set', path: ['providers', route], value: profile })
    }
    if (ops.length === 0) return

    if (typeof settings.mutate === 'function') {
        await settings.mutate(namespace, ops)
        return
    }
    // 连 mutate 都没有（极简替身）：退整批 update —— 不回收下线项，但也不动本地 route。
    await settings.update(namespace, { providers: projections })
}

/**
 * 把 Embedding / Rerank 投影写进 `dasep-models`。
 *
 * `models` 是**数组**，DSH 的 `update` 对数组是**整段替换**——直接写云端投影会把用户自配的
 * 本地条目一起冲掉。因此必须**对账**：保留现有 `source !== 'cloud'` 的本地条目，云端条目整组
 * 替换为最新投影（下线的云端条目自然被回收）。
 *
 * 读不到现有值时降级为整批 `update`（现状：仅云端数组，本地条目会丢——待 service-bridge
 * 提供读面后修复）。
 *
 * @param settings - DSH settings 服务。
 * @param entries - 本次云端下发的 Embedding / Rerank 条目。
 * @param namespace - 目标命名空间（缺省 `dasep-models`）。
 */
export async function writeDasepModels(
    settings: DshSettingsService,
    entries: readonly DshDasepModelEntry[],
    namespace: string = DEFAULT_DASEP_MODELS_NS,
): Promise<void> {
    const current = readUserSection(settings, namespace)
    const currentModels = Array.isArray(current?.['models'])
        ? (current['models'] as DshDasepModelEntry[])
        : undefined

    if (currentModels !== undefined && typeof settings.mutate === 'function') {
        // 用户自配（source !== 'cloud'）原样保留在数组前部；云端条目整组追加在后。
        const localEntries = currentModels.filter((entry) => entry?.source !== 'cloud')
        await settings.mutate(namespace, [
            { op: 'set', path: ['models'], value: [...localEntries, ...entries] },
        ])
        return
    }

    await settings.update(namespace, { models: entries })
}
