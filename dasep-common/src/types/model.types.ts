/**
 * 三类模型的配置模型（契约层）。
 *
 * 口径见 docs/dasep/crypto.zh.md §4 阶段 3、docs/dasep/plugin.zh.md §4 第 16 项、
 * docs/dasep/dsh-capability.zh.md §2.3.1。
 *
 * 本文件的核心是**同一份模型信息的三种形态**，落点各不相同，混用其一就会破坏密钥处置：
 *
 * | 形态 | 类型 | Key 是什么 | 存活 |
 * |---|---|---|---|
 * | 线上格式 | {@link CloudModelEntry} | **密文**（base64 信封） | 一次同步的往返 |
 * | 内存权威副本 | {@link DasepModelProfile} | **明文** | 进程内存，退出即消失 |
 * | DSH 投影 | {@link DshLlmProviderProfile} / {@link DshDasepModelEntry} | **一个标记串** | 落 settings，可重启 |
 *
 * 三类都有 DSH 投影，但**落点不同**（DSH 原生只认 LLM 一种模型概念）：
 *  - LLM → `llm-pi-ai.providers`（DSH 原生，聊天窗模型选择器同源，热生效）；
 *  - Embedding / Rerank → `dasep-models.models`（dasep 自建命名空间，见 `dasep-desktop/host/dasep-models.ts`）。
 * 投影里**没有真 Key**——DSH 的 `apiKeyEnv` 本就是每请求解析的凭据引用，
 * 写进去的是一个可判别来源的标记串，真 Key 在调用时从内存注入（见 {@link cloudKeyMarker}）。
 */

/** 云端登记的模型种类。 */
export type DasepModelKind = 'llm' | 'embedding' | 'rerank'

/** 三种模型，顺序即 SaaS 下发的约定顺序。 */
export const DASEP_MODEL_KINDS: readonly DasepModelKind[] = ['llm', 'embedding', 'rerank'] as const

/** 标记串前缀。DSH 的凭据引用必须是 shell 标识符 `^[A-Za-z_][A-Za-z0-9_]*$`，用下划线分段以合规。 */
const MARKER_PREFIX = 'DASEP_CLOUD_LLM'

/**
 * 云端下发的单个模型条目（**线上格式**）。
 *
 * `apiKeyCiphertext` 是 base64 信封，不是明文——云端从不持有明文，客户端也不该期望明文。
 * 明文只存在于 {@link DasepModelProfile}，且只在内存里。
 */
export interface CloudModelEntry {
    /** 模型种类 */
    kind: DasepModelKind
    /** 稳定标识。标记串与 AAD 都用它，所以**同租户内不可重名**，也不可随展示名变化 */
    modelId: string
    /** 路由 id；LLM 即 DSH `llm-pi-ai` providers 下的键 */
    provider: string
    /** 配置面展示名 */
    displayName: string
    /** wire 协议，如 openai-completions / openai-embeddings */
    api?: string
    /** 端点地址 */
    baseURL: string
    /** 模型 id */
    model: string
    /** base64 信封。用 `tenantModelAad(tenantId, modelId)` 作 AAD 加密，客户端同参解密 */
    apiKeyCiphertext: string
    contextWindow?: number
    maxTokens?: number
    /** 厂商扩展字段（compat 等），原样透传给适配器 */
    extra?: Record<string, unknown>
}

/**
 * 一次同步取回的完整配置包。
 *
 * `revision` 是同步幂等的依据：版本未变则整包丢弃，不重复解密、不重写投影。
 */
export interface CloudModelBundle {
    /** 本租户标识。AAD 与客户端侧租户校验都用它 */
    tenantId: string
    /** 配置版本号；空串表示云端未启用版本管理 */
    revision: string
    models: readonly CloudModelEntry[]
}

/**
 * 云端模型配置的两个**独立远程 API**（SaaS 侧端点，`/dek` 与 `/models/config`）。
 *
 * 契约定义在 dasep-common；**实现由管控面链路提供**（remote-client 的 modelKeys 域 /
 * 桌面侧 transport），`dasep-model-router` 消费本接口，按 CRYPTO 阶段 3 取 DEK → 取
 * bundle → 逐条解密 → 装配成内存登记表（{@link DasepModelRegistry}）。
 *
 * 两个 API **互相独立、各自按租户鉴权**，不要合并成一个往返：
 *  - `getTenantDek()`    取本租户 DEK（32 字节）。仅内存零落盘；取失败须显式报错、不静默回落
 *  - `getModelsConfig()` 取统一配置包（三类模型 + 密文 Key + revision）。revision 未变整包丢弃
 */
export interface DasepModelConfigSdk {
    /** 取本租户 DEK（32 字节）。按租户鉴权；仅内存零落盘，取失败须显式报错并阻断启动 */
    getTenantDek(): Promise<Uint8Array>
    /** 取统一配置包。`revision` 未变时调用方整包丢弃，不重复解密、不重写投影 */
    getModelsConfig(): Promise<CloudModelBundle>
}

/**
 * 解密后的模型条目（**内存权威副本**）。
 *
 * 三类模型的**唯一**权威形态都在这里，各消费方从内存副本取用。
 * `apiKey` 是明文且只驻内存：它不进配置文件、不进 DSH 凭据存储、不进日志与遥测。
 */
export interface DasepModelProfile {
    /** 模型种类 */
    kind: DasepModelKind
    /** 稳定标识，见 {@link CloudModelEntry.modelId} */
    modelId: string
    /** 路由 id；LLM 即 DSH `llm-pi-ai` providers 下的键 */
    provider: string
    /** 配置面展示名 */
    displayName: string
    /** wire 协议 */
    api?: string
    /** 端点地址 */
    baseURL: string
    /** 模型 id */
    model: string
    /** **明文** API Key，仅驻内存 */
    apiKey: string
    contextWindow?: number
    maxTokens?: number
    /** 厂商扩展字段，原样透传给适配器 */
    extra?: Record<string, unknown>
}

/**
 * LLM 路由在 DSH settings 里的投影（**不含密钥**）。
 *
 * 字段与 `llm-pi-ai` 的 `PiAiProviderProfile` 对应：非机密、落盘、进程重启后模型列表仍在。
 * `apiKeyEnv` 存的是 {@link cloudKeyMarker} 生成的标记串，**不是**真 Key。
 *
 * ⚠️ **没有 `provider` 字段**：`llm-pi-ai` 的 `Config.providers` 是
 * `z.dict(profile)`，**route 就是 dict 的 key**（vendor `llm-pi-ai/src/config.ts:353`），
 * 且 `resolveProviders` 对数组入参会直接抛
 * `providers is now a dict keyed by provider route, not an array of profiles`。
 * 所以写入时必须整批以 {@link DshLlmProvidersProjection} 的 dict 形态落库，
 * 不能把 route 塞进值里。
 */
export interface DshLlmProviderProfile {
    displayName: string
    /** wire 协议。**不在 DSH 自带 catalog 里的 route 必须给**，否则 `assertServiceable` 拒收。 */
    api?: string
    baseURL: string
    models: readonly { id: string }[]
    /** 凭据引用名（标记串）；真 Key 由内存凭据桥在每请求注入。 */
    apiKeyEnv: string
}

/** 整批 `llm-pi-ai.providers` 的形态：route → 档案。 */
export type DshLlmProvidersProjection = Record<string, DshLlmProviderProfile>

/**
 * Embedding / Rerank 在 `dasep-models.models` 里的单条投影（**不含密钥**）。
 *
 * `source` 是「这条是云端统管还是本地自配」的唯一判据（本命名空间是我们自己的 schema，
 * 可以自由加字段）；LLM 侧不需要这个字段——它的 {@link cloudKeyMarker} 标记串就是判据。
 */
export interface DshDasepModelEntry {
    kind: 'embedding' | 'rerank'
    source: 'cloud' | 'local'
    name: string
    provider: string
    model: string
    baseURL: string
    apiKeyEnv: string
    dimensions?: number
}

/**
 * 由 `modelId` 生成云端统管 Key 的标记串。
 *
 * 这个串有两个身份，缺一不可：
 * 1. **合法的 DSH 凭据引用名**——`^[A-Za-z_][A-Za-z0-9_]*$`，非字母数字一律折成下划线；
 * 2. **可判别来源的标记**——`DASEP_CLOUD_LLM_` 前缀使它与用户自配 Key 的引用名
 *    （形如 `DEEPSEEK_API_KEY`，由 {@link deriveKeyRef} 产出）绝大多数撞不上，
 *    于是拦截点能只凭引用名判断「这条走云端统管」还是「这条是用户自己配的」。
 *
 * **两处已知碰撞，都不靠加长前缀来消除，因为消除不掉：**
 * - 折成下划线使不同 `modelId` 可能产出同一标记串（`a-b` 与 `a_b`）。故 `modelId`
 *   受同租户唯一约束（见 {@link CloudModelEntry.modelId}），且建表按 `modelId` 寻址。
 * - 与自配引用名理论上有唯一一组相等：`provider='DASEP_CLOUD_LLM'` 且 `modelId='API_KEY'`。
 *   故拦截点判别出云端统管后，仍须**按 `modelId` 回内存取明文**，不得只凭引用名取到的值就当明文用。
 */
export function cloudKeyMarker(modelId: string): string {
    return `${MARKER_PREFIX}_${modelId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`
}

/** 该引用名是否由 {@link cloudKeyMarker} 生成，即是否代表一条云端统管的 Key。 */
export function isCloudManagedRef(ref: string): boolean {
    return ref.startsWith(`${MARKER_PREFIX}_`)
}

/**
 * 由 provider 路由 id 推导**用户自配** Key 的凭据引用名。
 *
 * 与 {@link cloudKeyMarker} 是两套并列的命名：自配 Key 走这个，落到 DSH 本地凭据存储；
 * 云端统管 Key 走标记串，真值只在内存。两者命名空间不相交，
 * 所以 {@link isCloudManagedRef} 是可靠的判别依据。
 */
export function deriveKeyRef(provider: string): string {
    return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

/**
 * 工作节点侧的可用模型登记表（三类模型的内存读面）。
 *
 * 按 `modelId` 寻址而非按种类：设计要求多基座 provider 注册与按 用户/角色/Skill 的模型路由
 * （`docs/dasep/plugin.zh.md §4 第 16 项`），一类只留一个模型承载不了。
 * 每种另有一个**默认**模型，供「不需要指定」的场合使用（如入库时选 embedding 模型）。
 */
export interface DasepModelRegistry {
    /** 全部条目，按同步时的下发顺序 */
    list(): readonly DasepModelProfile[]
    /** 按种类过滤 */
    listByKind(kind: DasepModelKind): readonly DasepModelProfile[]
    /** 按稳定标识寻址 */
    get(modelId: string): DasepModelProfile | undefined
    /** 该种类的默认条目（下发顺序第一个）；该种类缺省时为 `undefined` */
    defaultFor(kind: DasepModelKind): DasepModelProfile | undefined
    /** 该种类是否可用。**rerank 缺省是合法配置**，此时为 `false` 而非报错 */
    has(kind: DasepModelKind): boolean
    /** 本登记表来源的配置版本；未启用版本管理时为空串 */
    revision(): string
    /** 本登记表所属租户；AAD 已把密文绑死在租户上，这里只供调用方校验 */
    tenantId(): string
}

/**
 * 按条目建表。同 `modelId` 重名时**后出现者覆盖先出现者**——
 * 覆盖而非忽略，是为了让重复下发的条目收敛到最后一份，与「按 revision 整包替换」一致。
 */
export function createModelRegistry(
    models: readonly DasepModelProfile[],
    revision = '',
    tenantId = '',
): DasepModelRegistry {
    const byId = new Map<string, DasepModelProfile>()
    for (const model of models) byId.set(model.modelId, model)

    const firstByKind = (kind: DasepModelKind): DasepModelProfile | undefined => {
        for (const model of models) if (model.kind === kind) return byId.get(model.modelId)
        return undefined
    }

    return {
        list: () => models,
        listByKind: (kind) => models.filter(m => m.kind === kind),
        get: (modelId) => byId.get(modelId),
        defaultFor: (kind) => firstByKind(kind),
        has: (kind) => firstByKind(kind) !== undefined,
        revision: () => revision,
        tenantId: () => tenantId,
    }
}

/** 模型同步失败分类（供宿主/桌面壳展示"上次同步"的失败原因，见 CHECKLIST I 节）。 */
export type ModelSyncErrorKind = 'AUTH_FAILED' | 'NETWORK' | 'MALFORMED' | 'UNKNOWN'

/**
 * 模型配置刷新结果——`refreshModelConfig`（主动拉取）的返回值，供宿主登记 / 展示同步状态。
 *
 *  - `ok=false`：本次未取到可应用的新登记表（单机无 SDK / 云端返回空包）。
 *  - `applied=false` + `ok=true`：`revision` 未变，整包跳过（**幂等**），未重写投影。
 *  - `errorKind`：`ok=false` 且失败时存在。**DEK 拉取失败会直接上抛**（CRYPTO §6 阻断语义），
 *    由调用方 `initSession` 捕捉后按此枚举分类登记。
 */
export interface ModelConfigRefreshResult {
    /** 是否成功取到并应用。false = 未取到（单机无 SDK / 本次不刷新 / bundle 空）。 */
    ok: boolean
    /** 是否实际应用了新登记表。false = revision 未变，整包跳过（幂等）。 */
    applied: boolean
    /** 本次拉取到的配置版本（成功时存在）。 */
    revision?: string
    /** 本登记表所属租户 id（成功时存在）。 */
    tenantId?: string
    /** 拉取 / 刷新时间（epoch ms）。 */
    syncedAt: number
    /** 失败分类（`ok=false` 且失败时存在）。 */
    errorKind?: ModelSyncErrorKind
}
