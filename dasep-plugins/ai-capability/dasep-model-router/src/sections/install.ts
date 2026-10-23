/**
 * 把内存优先的 `ctx.dasepCredentials` 提供者挂进 DSH（方案①：包住 credentials-local），
 * 并暴露**主动拉取**的模型配置刷新入口。
 *
 * 装配只在三条接缝齐备时进行，否则静默降级并告警（§3.2 R4：可选服务判空）：
 *  - `ctx.dasepCredentials` —— 委托源（DSH 官方 `credentials` 经 service-bridge 桥接；
 *    本地单机无 DSH 为 undefined）；
 *  - `ctx.dasepSecrets` —— 内存机密存储（明文 Key 落点）；宿主注入；
 *  - `ctx.provide` —— cordis 服务注册能力；宿主 / 桥注入。
 *
 * 装配后把 {@link MemoryFirstCredentialProvider} 注册为 **DSH 官方 `credentials` 服务**
 * （DSH 的 llm / connection / webhook 官方代码消费该名，vendor 契约不可改名；
 * 我们自己的消费统一走 `ctx.dasepCredentials`）。
 * **不做推送订阅**：模型配置更新由桌面版**主动拉取**（每次重启、登录后调接口取最新
 * 配置），经 {@link refreshModelConfig} 把新登记表应用到内存层与 DSH settings。
 * DSH 源码零改动——只利用其预留的注入面。
 *
 * 记录半（credential record）由委托原样透传，挂成 `credentials` 服务后不影响其它
 * 插件对记录的读写。
 */

import {
    type DasepContext,
    type DasepModelConfigSdk,
    type DasepModelProfile,
    type DasepModelRegistry,
    type ModelConfigRefreshResult,
    createModelRegistry,
    decryptSecretFromBase64,
    tenantModelAad,
} from '@dasep-ai/common'
import { MemoryFirstCredentialProvider } from '../service/credentials.ts'
import {
    DEFAULT_DASEP_MODELS_NS,
    DEFAULT_LLM_NS,
    projectDasepModels,
    projectLlmRoutes,
    writeDasepModels,
    writeLlmProjection,
} from '../utils/project.ts'

export interface InstallModelCredentialsResult {
    /** 已装配的 provider（供宿主 / 桥进一步包装成 cordis Service 时复用）。 */
    provider: MemoryFirstCredentialProvider
    /** 用新登记表重同步内存层（主动拉取后调用）。 */
    sync: (registry: DasepModelRegistry) => void
    /** 卸载：注销监听、清空内存明文。 */
    dispose: () => void
}

/** 已装配结果按 ctx 记录，供 {@link refreshModelConfig} / {@link applyModelConfig} 复用。 */
const installed = new WeakMap<DasepContext, InstallModelCredentialsResult>()

/** 已装配的桥是否存在（桌面版刷新前可用它判断要不要先装配）。 */
export function hasModelCredentials(ctx: DasepContext): boolean {
    return installed.has(ctx)
}

/**
 * 装配内存凭据桥。返回 `undefined` 表示接缝不全、本次未装配（本地单机 / 未挂 DSH）。
 */
export function installModelCredentials(
    ctx: DasepContext,
    opts: {
        /** 委托源；缺省取 `ctx.dasepCredentials`（DSH 官方 credentials 经 service-bridge 桥接）。 */
        delegate?: DshCredentialServiceLike
        /** 内存机密存储；缺省取 `ctx.dasepSecrets`。 */
        memory?: import('@dasep-ai/common').IMemorySecretStore
        /** 初始登记表；缺省取 `ctx.dasepModels`。 */
        registry?: DasepModelRegistry
    } = {},
): InstallModelCredentialsResult | undefined {
    const delegate = opts.delegate ?? ctx.dasepCredentials
    const memory = opts.memory ?? ctx.dasepSecrets
    if (!delegate || !memory || !ctx.provide) {
        ctx.dasepLogger?.warn(
            '[dasep-model-router] 内存凭据桥未装配：缺少 credentials / 内存机密 / 服务注册接缝（本地单机或未挂 DSH）',
        )
        return undefined
    }

    const provider = new MemoryFirstCredentialProvider(delegate, memory)
    const registry = opts.registry ?? ctx.dasepModels
    if (registry) provider.syncFromRegistry(registry)

    // 面向 DSH 输出：挂成**官方注册名 `credentials`**（DSH 的 llm / connection / webhook
    // 官方代码消费 `ctx.credentials`，此名是 vendor 契约、不可改名；我们自己的消费走 dasepCredentials）
    ctx.provide('credentials', provider)

    const result: InstallModelCredentialsResult = {
        provider,
        sync: (next) => provider.syncFromRegistry(next),
        dispose: () => {
            provider.dispose()
            installed.delete(ctx)
        },
    }
    installed.set(ctx, result)
    return result
}

/**
 * 把一份新登记表应用到内存层与 DSH settings（**主动拉取的落点**）。
 * 桌面版 / 宿主拿到最新模型配置（解密后装配成登记表）后调用本函数：
 *  - 重同步 `ctx.dasepCredentials` 内存层（三类模型的云端统管 Key 真值都进内存层）；
 *  - 把 LLM 路由投影写进 `llm-pi-ai.providers`（**dict**，非机密、落盘可重启）；
 *  - 把 Embedding / Rerank 投影写进 `dasep-models.models`（带 `source: 'cloud'`）。
 *
 * **写入是「对账」不是「整段覆盖」**（见 utils/project.ts 文件头）：云端提供的条目整组替换、
 * 云端本次没下发的云端条目回收、用户自配条目保留。回收的现有云端 route 来源：优先读存储
 * （`settings.describe`），读不到时退用**上一份登记表**的 route（`ctx.dasepModels`，此刻尚未被
 * 新表替换）——所以每次拉取即便云端从 3 类缩到 2 类，也能把下线的那类清掉。
 *
 * 幂等由 {@link refreshModelConfig} 在外层按 revision 判定（本函数不做）。
 *
 * ⚠️ 两个命名空间缺一不可：只写 `llm-pi-ai` 会让企业 embedding / rerank 完全不出现在配置面
 * （「企业模型」tab 读的就是这两处）。
 */
export async function applyModelConfig(
    ctx: DasepContext,
    registry: DasepModelRegistry,
    llmSettingsNamespace = DEFAULT_LLM_NS,
    dasepModelsNamespace = DEFAULT_DASEP_MODELS_NS,
): Promise<void> {
    const bridge = installed.get(ctx)
    if (bridge) bridge.sync(registry)
    if (ctx.dasepSettings) {
        // 上一份登记表的 LLM route：读面（describe）缺失时的回收依据（写表前先取，勿在新表落位后取）。
        const previousLlmRoutes = ctx.dasepModels?.listByKind('llm').map((p) => p.provider) ?? []
        await writeLlmProjection(ctx.dasepSettings, projectLlmRoutes(registry), llmSettingsNamespace, previousLlmRoutes)
        await writeDasepModels(ctx.dasepSettings, projectDasepModels(registry), dasepModelsNamespace)
    }
}

/**
 * 主动拉取最新模型配置并应用（**桌面版入口**：每次重启、登录后调用）。
 *
 * `fetchRegistry` 可选：未传时若 `ctx.dasepModelSdk` 存在（remote-client 注入的云端
 * SDK），自动用 `fetchRegistryFromSdk` 走「取 DEK → 取 bundle → 解密 → 装配」；
 * 都没有则本次不刷新（本地单机走自配 Key），返回 `undefined`。
 *
 * **幂等**：与 `ctx.dasepModels`（当前已应用的登记表）比较 `revision + tenantId`，
 * 版本未变则整包跳过（不重写投影、不重复同步），返回 `applied:false`；版本变化才
 * 应用并把新登记表设为 `ctx.dasepModels`（embedding / rerank 云端源即读它，登录后
 * 必须落位，否则企业 embedding / rerank 取不到）。
 *
 * **失败语义**：取 DEK 抛错会原样上抛（CRYPTO §6：显式报错并阻断，绝不静默回落），
 * 由调用方（`initSession`）捕捉并按 {@link ModelSyncErrorKind} 分类登记；bundle 为空
 * 视为「未取到」，返回 `ok:false` 不抛错。
 */
export async function refreshModelConfig(
    ctx: DasepContext,
    opts: {
        /** 主动调用接口并装配出最新登记表；缺省用 `ctx.dasepModelSdk`。返回 undefined 表示本次未取到。 */
        fetchRegistry?: () => Promise<DasepModelRegistry | undefined>
        /** LLM 路由投影的 DSH settings 命名空间（缺省 `llm-pi-ai`）。 */
        llmSettingsNamespace?: string
        /** Embedding / Rerank 投影的 DSH settings 命名空间（缺省 `dasep-models`）。 */
        dasepModelsNamespace?: string
    } = {},
): Promise<ModelConfigRefreshResult | undefined> {
    const fetch = opts.fetchRegistry ?? (ctx.dasepModelSdk
        ? () => fetchRegistryFromSdk(ctx.dasepModelSdk!)
        : undefined)
    if (!fetch) return undefined

    const registry = await fetch()
    if (!registry) {
        // 拉取成功但返回空包（云端暂无模型配置 / 版本管理未启用），不视为错误
        return { ok: false, applied: false, syncedAt: Date.now() }
    }

    const prev = ctx.dasepModels
    if (
        prev &&
        prev.tenantId() === registry.tenantId() &&
        prev.revision() === registry.revision() &&
        registry.revision() !== ''
    ) {
        // 幂等：版本未变，整包丢弃（CHECKLIST I 节）
        ctx.dasepLogger?.debug(
            `模型配置 revision 未变（${registry.revision()}），整包跳过（幂等），不重写投影`,
        )
        return {
            ok: true,
            applied: false,
            revision: registry.revision(),
            tenantId: registry.tenantId(),
            syncedAt: Date.now(),
        }
    }

    await applyModelConfig(ctx, registry, opts.llmSettingsNamespace, opts.dasepModelsNamespace)
    // 把新登记表落位为当前生效配置（embedding / rerank 云端源、后续幂等对比都读它）
    ctx.dasepModels = registry
    return {
        ok: true,
        applied: true,
        revision: registry.revision(),
        tenantId: registry.tenantId(),
        syncedAt: Date.now(),
    }
}

/** 登出 / 进程退出时清空内存凭据桥（调 {@link installModelCredentials} 的 dispose）。 */
export function disposeModelCredentials(ctx: DasepContext): void {
    installed.get(ctx)?.dispose()
}

/**
 * 用云 SDK 主动拉取并装配登记表——`refreshModelConfig` 的 `fetchRegistry` 落地实现。
 *
 * 按 CRYPTO 阶段 3 走两步**独立 API**（契约见 {@link DasepModelConfigSdk}）：
 * 先取租户 DEK（仅内存零落盘），再取统一配置包，逐条解密（AAD = `tenantModelAad`）后
 * 装配成 {@link DasepModelRegistry}（三类模型含明文 Key 的权威副本，驻内存）。
 *
 * 失败语义：
 *  - `getTenantDek()` 抛错 → 原样上抛，调用方（桌面版启动 / 登录）应**显式报错并阻断**，
 *    绝不静默回落任何本地存储（CRYPTO §6）；
 *  - `getModelsConfig()` 返回空 / 版本未变 → 本函数照常返回 `undefined`，调用方整包丢弃。
 */
export async function fetchRegistryFromSdk(
    sdk: DasepModelConfigSdk,
): Promise<DasepModelRegistry | undefined> {
    const dek = await sdk.getTenantDek()
    const bundle = await sdk.getModelsConfig()
    if (!bundle.models.length) return undefined

    const profiles: DasepModelProfile[] = bundle.models.map((entry) => ({
        kind: entry.kind,
        modelId: entry.modelId,
        provider: entry.provider,
        displayName: entry.displayName,
        api: entry.api,
        baseURL: entry.baseURL,
        model: entry.model,
        apiKey: decryptSecretFromBase64(entry.apiKeyCiphertext, dek, {
            aad: tenantModelAad(bundle.tenantId, entry.modelId),
        }).toString('utf8'),
        contextWindow: entry.contextWindow,
        maxTokens: entry.maxTokens,
        extra: entry.extra,
    }))

    return createModelRegistry(profiles, bundle.revision, bundle.tenantId)
}

/** 委托源的宽松类型：credentials-local 满足它（含可选的记录半）。 */
type DshCredentialServiceLike = NonNullable<import('@dasep-ai/common').DasepContext['dasepCredentials']>
