/**
 * LLM 路由档案 → DSH settings 的投影（非机密，落盘可重启）。
 *
 * 与 credentials.ts 的分工（三类模型落点不同，见 docs/dasep/DSH-CAPABILITY.zh.md §2.3/§2.3.1）：
 *  - **LLM**：这里把路由档案（provider / baseURL / models / api / displayName / apiKeyEnv）
 *    投影进 DSH settings，桌面 UI 由此能列出并选择模型；`apiKeyEnv` 只填标记串
 *    （`cloudKeyMarker(modelId)`），真 Key 由 {@link MemoryFirstCredentialProvider} 调用时注入。
 *  - **Embedding / Rerank**：DSH 全仓无此二类模型类型，**不进 settings**，权威副本只驻内存
 *    registry（`ctx.dasepModels`）。
 *
 * 铁律：投影里**没有真 Key**；写进 settings 的 `apiKeyEnv` 只是「这条是云端统管」的判据 +
 * 合法的凭据引用名。真 Key 零落盘（L-6）。
 */

import {
    type DasepModelProfile,
    type DasepModelRegistry,
    type DshLlmRouteProjection,
    type DshSettingsService,
    cloudKeyMarker,
} from 'dasep-common'

/** 单条 LLM 条目 → DSH settings 的路由投影。 */
export function projectLlm(profile: DasepModelProfile): DshLlmRouteProjection {
    return {
        provider: profile.provider,
        displayName: profile.displayName,
        api: profile.api,
        baseURL: profile.baseURL,
        models: [{ id: profile.model }],
        apiKeyEnv: cloudKeyMarker(profile.modelId),
    }
}

/** 把登记表里全部 LLM 条目投影成 DSH settings 路由（不含密钥）。 */
export function projectLlmRoutes(registry: DasepModelRegistry): DshLlmRouteProjection[] {
    return registry.listByKind('llm').map(projectLlm)
}

/**
 * 把 LLM 投影写进 DSH settings（非机密、落盘、进程重启后模型列表仍在）。
 *
 * ⚠️ 目标 `namespace` 与 `{ providers }` 的载荷形状按 DSH `llm-pi-ai` 的 settings
 * 结构对齐；其精确路径是 DSH 内部细节（`LlmConfigurableProvider.settingsNs/settingsPath`），
 * 装配时以宿主 / 桥实际使用的命名空间为准——本函数只保证「把投影整批写进指定 namespace」。
 */
export async function writeLlmProjection(
    settings: DshSettingsService,
    projections: readonly DshLlmRouteProjection[],
    namespace: string,
): Promise<void> {
    await settings.update(namespace, { providers: projections })
}
