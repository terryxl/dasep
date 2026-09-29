/**
 * 向量后端工厂（dasep-storage / vector）。
 *
 * ## 本地与云端是两条独立的路，不要合并
 *
 * | | 本地 | 云端 |
 * |---|---|---|
 * | 类 | {@link SqliteVectorStore} / {@link QdrantVectorStore} | {@link CloudVectorStore} |
 * | 连的是什么 | **向量库本身**（本地 sqlite 文件或自建 Qdrant 服务） | **SaaS 接口**（`PATH_VECTOR`），不是向量库 |
 * | 配置来源 | `config/app.json` 的 `vector` 段，**工厂内部读** | `dasep-saas-manager` 下发，**不读 app.json** |
 * | 不可用时 | 降级 sqlite（显式上报） | 返回 {@link InactiveVectorStore}，写入 0 条、检索恒空 |
 *
 * 云端**不直连向量库**是硬边界：客户端拿不到云端向量库地址，
 * 也不该拿到——那等于把租户的库暴露给桌面端。云端只有一套 HTTP 接口。
 *
 * 因此 `vector` 那段配置（backend / qdrantUrl / qdrantApiKey / collection /
 * dimensions / forceScan / defaultLimit）**只属于本地链路**，云端一个字段都不读。
 *
 * ## 本地库启不启用：看 embedding 源（装配期决策）
 *
 * 存储层不做向量化，embedding 由摄取链消费；装配层只判断本地库有没有意义。
 * `createDasepVectors` 的 `embedding` 参数决定本地句柄 active 与否：
 * 有可用 embedding 源（本地外置接口 / 云端企业 embedding）→ 真建；
 * 无 → {@link InactiveVectorStore}（active:false，reason 显式说明），**不静默降级**。
 * 单机缺省即「未配 embedding → 本地库不启用」，配了外置接口才启用。
 *
 * ## 为什么用类而不是一组函数
 *
 * 旧版是一组自由函数，问题在于「配置从哪来」没有落点：调用方要么自己读
 * app.json，要么不传（`{} as VectorStoreConfigValue` 这种兜底会让
 * `validateDimensions(undefined)` 必抛）。改成类之后，{@link VectorStoreFactory}
 * 持有配置服务与默认落点，`createLocal()` **自己**去读配置，调用方一行都不用管。
 *
 * 顺带把已删除的聚合入口 `createDasepVectors` 的活拆干净：本地与云端各自造，
 * 由调用方按需组装 `new DasepVectors({ local, cloud })`。
 *
 * ## 驱动数量收敛
 *
 * 对外仍然只给「本地 / 云端」两个心智，不让调用方 import 具体实现：
 * 每多暴露一个后端，就多一份升级负担与一份「这个后端的坑」。
 * 按「Qdrant / sqlite-vec」选是驱动视角，会诱导代码长出第三种分支。
 */

import { join } from 'node:path'
import {
    DasepHttpClient,
    DEFAULT_VECTOR_COLLECTION,
    DEFAULT_VECTOR_CONFIG,
    getDbRoot,
    LOCAL_IDENTITY,
    validateDimensions,
    type IConfigService,
    type IDasepVectors,
    type IVectorStore,
    type VectorBackendMode,
    type VectorStoreConfigValue,
    type DasepEmbeddingSource,
} from 'dasep-common'
import { createConfigService } from '../config/factory.ts'
import { CloudVectorStore, type CloudVectorStoreOptions } from './cloud-vector-store.ts'
import { DasepVectors } from './dasep-vectors.ts'
import { InactiveVectorStore } from './inactive-vector-store.ts'
import { QdrantVectorStore, type QdrantVectorStoreOptions } from './qdrant-vector-store.ts'
import { SqliteVectorStore, type SqliteVectorStoreOptions } from './sqlite-vector-store.ts'
import { loadVectorConfig } from './vector-config-loader.ts'

/**
 * 云端后端配置。
 *
 * `collection` / `dimensions` 从签名里**剔除**：云端建集合要跟本地用同一套
 * （同名、同维度），由 {@link VectorStoreFactory.createCloud} 从本地后端带过去，
 * 不让调用方填第二遍——两处填不一样是排查起来最痛苦的一类错。
 *
 * 保留 `http` 一项：`dasep-saas-manager` 会把自己的客户端**注入**进来，
 * 让身份附加与令牌轮换都跟着它走，存储层不另起一个客户端。
 * 测试同理——注入桩即可，不用真的起服务。
 */
export type CloudVectorStoreConfig = Omit<
    CloudVectorStoreOptions,
    'onUnavailable' | 'collection' | 'dimensions'
> & {
    onUnavailable?: (reason: string) => void
}

/** 本地后端配置。`dbPath` 必填；`qdrant` 给了也不保证被选中，取决于探活。 */
export interface LocalVectorStoreConfig {
    collection: string
    dimensions: number
    /** sqlite 文件绝对路径。**无 Qdrant 时的落点，故必填** */
    dbPath: string
    /** 单次查询默认返回条数。省略取契约默认 */
    defaultLimit?: number
    /** 可选的 Qdrant 加速项 */
    qdrant?: Omit<QdrantVectorStoreOptions, 'collection' | 'dimensions' | 'http'>
    /** 强制指定后端，跳过探活。`auto` = 探活 Qdrant，失败降级 */
    prefer?: 'auto' | 'qdrant' | 'sqlite'
    /** 强制扫描路径（即使 sqlite-vec 扩展可用），用于测试与故障演练 */
    forceScan?: boolean
    /** 探活结果回调，用于把「当前用的是哪个后端」报给状态面 */
    onDetected?: (backend: string, detail: string) => void
}

/** 工厂持有的固定项。**本地**与**云端**在这里分开配置，互不干涉。 */
export interface VectorStoreFactoryOptions {
    /**
     * 配置服务（`vector` 段的读取源）。
     * 省略则按环境自建：dev 读仓库 `config/`，prod 读 `~/.dasep/config`。
     */
    configService?: IConfigService
    /** 本地 sqlite 落点。省略 → `~/.dasep/storage/vector.db` */
    dbPath?: string
    /**
     * 云端配置，由 `dasep-saas-manager` 下发。
     *
     * 省略 → 没有云端，{@link createCloud} 返回 {@link InactiveVectorStore}。
     * 单机版不挂 saas 插件，自然就走这一路，不需要额外分支。
     */
    cloud?: CloudVectorStoreConfig & { enabled?: boolean }
    /** 本地后端探测结论回调 */
    onDetected?: (backend: string, detail: string) => void
}

/** 造本地后端时的局部覆盖。**只对这一处生效，不写回配置文件**。 */
export type LocalConfigOverride = Partial<VectorStoreConfigValue>

export class VectorStoreFactory {
    private readonly opts: VectorStoreFactoryOptions
    private readonly ownedConfig: IConfigService | undefined

    constructor(opts: VectorStoreFactoryOptions = {}) {
        this.opts = opts
        // 没注入就自建一个。持有它而不是每次现造，避免同一个进程里
        // 反复解析配置目录（dev/prod 判定 + 磁盘探测）。
        this.ownedConfig = opts.configService ?? createConfigService()
    }

    private get config(): IConfigService {
        return this.opts.configService ?? this.ownedConfig!
    }

    /**
     * 读 `app.json` 的 `vector` 段。
     *
     * 这是本地后端配置的**唯一入口**：文件缺失、字段类型错、整个段被删掉，
     * 都由 `normalizeVectorConfig` 兜成一份完整可用的配置，不抛错。
     */
    async loadLocalConfig(): Promise<VectorStoreConfigValue> {
        return loadVectorConfig(this.config)
    }

    /**
     * 造**本地**后端：读配置 → 探活 → 建库 → open。
     *
     * `override` 用于调用方在代码里临时改某一项（测试、插件自带默认值）。
     * 它**不经过** `normalizeVectorConfig`，所以传了非法维度会**抛错**——
     * 文件写错是耐受问题（回落），代码传错是 bug（响）。
     */
    /**
     * 解析出**生效的本地配置**：读 `vector` 段 → 叠加上 `override` → 校验维度。
     *
     * 单独暴露是为了让 {@link createDasepVectors} 能拿到 `defaultLimit`
     * 这类派生肖息（要给聚合面用），而不必再读一遍配置文件。
     */
    async resolveLocalConfig(override?: LocalConfigOverride): Promise<VectorStoreConfigValue> {
        const base = await this.loadLocalConfig()
        const cfg = mergeOverride(base, override)
        const bad = validateDimensions(cfg.dimensions)
        if (bad) throw new Error(`[vector] 配置非法：${bad}`)
        return cfg
    }

    /**
     * 造**本地**后端：读配置 → 探活 → 建库 → open。
     *
     * `override` 用于调用方在代码里临时改某一项（测试、插件自带默认值）。
     * 它**不经过** `normalizeVectorConfig`，所以传了非法维度会**抛错**——
     * 文件写错是耐受问题（回落），代码传错是 bug（响）。
     */
    async createLocal(override?: LocalConfigOverride): Promise<IVectorStore> {
        return this.createLocalFrom(await this.resolveLocalConfig(override))
    }

    /** 按**已解析**的配置造本地后端，不再读文件。 */
    async createLocalFrom(cfg: VectorStoreConfigValue): Promise<IVectorStore> {
        const store = await this.detectLocalBackend({
            collection: cfg.collection || DEFAULT_VECTOR_COLLECTION,
            dimensions: cfg.dimensions,
            dbPath: this.opts.dbPath ?? join(getDbRoot(), 'vector.db'),
            defaultLimit: cfg.defaultLimit,
            prefer: cfg.backend satisfies VectorBackendMode,
            ...(cfg.qdrantUrl
                ? { qdrant: { url: cfg.qdrantUrl, ...(cfg.qdrantApiKey ? { apiKey: cfg.qdrantApiKey } : {}) } }
                : {}),
            ...(cfg.forceScan === undefined ? {} : { forceScan: cfg.forceScan }),
            ...(this.opts.onDetected === undefined ? {} : { onDetected: this.opts.onDetected }),
        })
        await store.open()
        return store
    }

    /**
     * 造**云端**后端。**连的是 SaaS 接口，不是向量库**。
     *
     * ## 云端配置从哪来
     *
     * **由 `dasep-saas-manager` 下发**，本模块不自己猜：
     * `endpoint` / `serviceToken` / `collection` / `dimensions` 都是 SaaS 侧的东西，
     * 存储层去反推 HTTP 单例等于越权——单机版没挂 saas 插件时单例本就不存在，
     * 而「有没有云端」的判断权应该在「有没有拿到下发配置」，不在登录态。
     *
     * 所以规则很简单：**没下发云端配置 = 没有云端**，给 {@link InactiveVectorStore}。
     * 单机版因此天然走空实现，不需要任何分支。
     *
     * @param cfg 云端配置。不传则看构造时注入的 `opts.cloud`；
     *            `enabled:false` 显式关闭；缺 `endpoint` 视为未开通
     * @param collection 集合名。`active` 的云端建集合要用
     * @param dimensions 维度。云端建集合要带维度
     */
    createCloud(
        cfg?: (CloudVectorStoreConfig & { enabled?: boolean }) | undefined,
        collection: string = DEFAULT_VECTOR_COLLECTION,
        dimensions: number = DEFAULT_VECTOR_CONFIG.dimensions,
    ): IVectorStore {
        const resolved = cfg ?? this.opts.cloud
        if (!resolved || resolved.enabled === false || !resolved.endpoint) {
            return new InactiveVectorStore({
                collection,
                dimensions,
                reason: !resolved
                    ? '未接入 SaaS（云端向量配置未下发）'
                    : resolved.enabled === false
                        ? '云端存储已显式关闭'
                        : '云端配置缺少 endpoint',
            })
        }
        return new CloudVectorStore({
            ...resolved,
            collection,
            dimensions,
            ...(resolved.defaultLimit === undefined ? { defaultLimit: DEFAULT_VECTOR_CONFIG.defaultLimit } : {}),
        })
    }

    /**
     * 选出本地后端（**不开库**）。
     *
     * 抽成方法是为了让「选了谁」可独立测试——探活逻辑里最容易出的错是降级
     * **没被报出来**，那样用户只看到「怎么这么慢」，不知道是没配 Qdrant 还是 Qdrant 挂了。
     */
    async detectLocalBackend(cfg: LocalVectorStoreConfig): Promise<IVectorStore> {
        const prefer = cfg.prefer ?? 'auto'

        if (prefer !== 'sqlite') {
            const q = cfg.qdrant
            if (q?.url) {
                const ok = await probeQdrant(q)
                if (ok) {
                    cfg.onDetected?.('qdrant', `探活成功：${q.url}`)
                    return new QdrantVectorStore({
                        ...q,
                        collection: cfg.collection,
                        dimensions: cfg.dimensions,
                        ...(cfg.defaultLimit === undefined ? {} : { defaultLimit: cfg.defaultLimit }),
                    })
                }
                if (prefer === 'qdrant') {
                    // 显式指定 qdrant 却探不通：这是配置错误，必须响，不能悄悄换引擎
                    throw new Error(
                        `[vector] prefer=qdrant 但 Qdrant 不可达: ${q.url}` +
                        '（Qdrant 是服务端，需先启动；若只想本地免依赖，请改用 sqlite）',
                    )
                }
                cfg.onDetected?.('sqlite-vec', `Qdrant 探活失败，降级：${q.url}`)
            } else if (prefer === 'qdrant') {
                throw new Error('[vector] prefer=qdrant 但未提供 qdrant.url')
            }
        }

        const s: SqliteVectorStoreOptions = {
            dbPath: cfg.dbPath,
            collection: cfg.collection,
            dimensions: cfg.dimensions,
            ...(cfg.defaultLimit === undefined ? {} : { defaultLimit: cfg.defaultLimit }),
            ...(cfg.forceScan === undefined ? {} : { forceScan: cfg.forceScan }),
        }
        return new SqliteVectorStore(s)
    }
}

/**
 * Qdrant 探活。
 *
 * 用 `GET /collections` 而非 `/healthz`：后者只看进程活着，
 * 前者能确认 REST 层与鉴权都通——探活的意义是「能不能用」而非「在不在」。
 */
async function probeQdrant(q: { url: string; apiKey?: string }): Promise<boolean> {
    const client = new DasepHttpClient({
        baseUrl: q.url,
        serviceToken: '',
        requestTimeout: 3000,
        // 显式给单机身份：探活只是「能不能用」的本地判断，
        // 与 SaaS 登录态无关。留空会让单机版探活直接失败。
        identity: LOCAL_IDENTITY,
    })
    try {
        const res = await client.get('/collections', {
            timeoutMs: 2000,
            ...(q.apiKey ? { headers: { 'api-key': q.apiKey } } : {}),
        })
        return res.ok
    } catch {
        return false
    }
}

/**
 * 覆盖合并。**跳过 `undefined`**：
 *
 * `Partial<T>` 让每个键都可能显式是 `undefined`，直接展开会把配置里的好值
 * 冲掉（`{ ...base, dimensions: undefined }` → `undefined`）。
 * 「没传」和「传了 undefined」在调用方看来是一回事，都不该覆盖。
 */
function mergeOverride(base: VectorStoreConfigValue, over?: LocalConfigOverride): VectorStoreConfigValue {
    if (!over) return base
    const out: VectorStoreConfigValue = { ...base }
    for (const [k, v] of Object.entries(over) as [keyof VectorStoreConfigValue, unknown][]) {
        if (v !== undefined) (out[k] as unknown) = v
    }
    return out
}

/* ── 聚合面（注入 ctx.dasepVectors）───────────────────────────────────────── */

export interface CreateDasepVectorsConfig {
    /** 集合名。缺省取配置里的 `vector.collection` */
    collection?: string
    /**
     * 本地后端配置。
     *
     * **省略时由工厂内部读 `config/app.json` 的 `vector` 段**（这是正常用法）。
     * 给了就是覆盖——可以只写要改的那几项，其余仍取自配置文件
     * （`mergeOverride` 会跳过 `undefined`）。
     */
    local?: LocalConfigOverride
    /**
     * 云端后端配置。
     *
     * **不给 / `enabled:false` / 缺 `endpoint` = 没有云端**，此时云端句柄是
     * {@link InactiveVectorStore}：写入不生效、检索恒为空。
     *
     * 这份配置由 `dasep-saas-manager` 下发（`endpoint` / `serviceToken` /
     * `collection` / `dimensions`），存储层不自己推导——有没有云端，取决于
     * SaaS 侧给没给，而不是取决于登录态。
     *
     * 注意云端**不是直连向量库**，连的是 SaaS 的向量接口。
     */
    cloud?: (CloudVectorStoreConfig & { enabled?: boolean }) | undefined
    /**
     * 可用 embedding 源，决定**本地库是否 active**（装配期决策；存储层不做向量化，
     * embedding 由摄取链消费，这里只判断本地库有没有意义）。
     *
     * - `external`：本地外置接口已配 → 本地库真建（单机版 RAG 就靠它）
     * - `cloud`：接入 SaaS，预期登录后 registry 有企业 embedding → 本地库真建
     * - `'none'` / 缺省：**无 embedding 源 → 本地库 {@link InactiveVectorStore}**
     *   （active:false，写入不生效、检索恒空，reason 显式声明）。单机缺省即此，
     *   用户配了外置接口才启用本地库。
     */
    embedding?: DasepEmbeddingSource | 'none'
    /** 本地后端探测结论回调 */
    onDetected?: (backend: string, detail: string) => void
    /** 配置服务。省略则按环境自建（dev 读仓库 `config/`，prod 读 `~/.dasep/config`） */
    configService?: IConfigService
    /** 本地 sqlite 落点。省略 → `~/.dasep/storage/vector.db` */
    dbPath?: string
}

/**
 * 组装注入 `ctx.dasepVectors` 的聚合面。**本地与云端分开造**：
 *
 * 1. 本地：读 `vector` 配置 → **按 embedding 源判定 active**（有 external/cloud → 探活建库；
 *    无 → {@link InactiveVectorStore}，reason 说明未配 embedding 源）→ 建库或空实现；
 * 2. 云端：有 saas-manager 下发的配置就连 SaaS 接口，没有就是空实现；
 * 3. 两路各自 `open()` 后交给 {@link DasepVectors}。
 *
 * 本地**总是有句柄**（不判空），active 与否看 embedding 源；云端在未接入 SaaS 时是空实现，
 * 所以单机版不需要任何分支，调用方也不用判空——只须看 `capabilities.active` 显式降级。
 */
export async function createDasepVectors(cfg: CreateDasepVectorsConfig = {}): Promise<IDasepVectors> {
    const f = new VectorStoreFactory({
        ...(cfg.configService === undefined ? {} : { configService: cfg.configService }),
        ...(cfg.dbPath === undefined ? {} : { dbPath: cfg.dbPath }),
        ...(cfg.cloud === undefined ? {} : { cloud: cfg.cloud }),
        ...(cfg.onDetected === undefined ? {} : { onDetected: cfg.onDetected }),
    })

    // 集合名：显式 collection 先垫上，再让 cfg.local 覆盖（local 更具体）
    const localCfg = await f.resolveLocalConfig({
        ...(cfg.collection === undefined ? {} : { collection: cfg.collection }),
        ...cfg.local,
    })
    const collection = localCfg.collection || DEFAULT_VECTOR_COLLECTION

    // 本地库 active 与否由 embedding 源决定：无 → InactiveVectorStore（安静降级、显式声明）
    const embedding = cfg.embedding ?? 'none'
    const local = embedding === 'none'
        ? new InactiveVectorStore({
              collection,
              dimensions: localCfg.dimensions,
              reason: '未配置 embedding 源：本地库未启用（单机请配置外置接口 embedding，或接入云端走企业 embedding）',
          })
        : await f.createLocalFrom(localCfg)

    // 云端拿本地的集合名与维度：建集合要带维度，两边必须一致
    const cloud = f.createCloud(cfg.cloud, local.collection, local.capabilities.dimensions)
    await cloud.open()

    return new DasepVectors({ local, cloud, defaultLimit: localCfg.defaultLimit })
}

/* ── 函数式入口（薄封装，内部一律走类）───────────────────────────────────── */

/**
 * 由生效配置造本地后端。**配置由调用方给全**，不读文件。
 *
 * 想要「工厂自己读 app.json」请用 {@link VectorStoreFactory.createLocal}。
 */
export async function createLocalVectorStoreFromConfig(
    cfg: VectorStoreConfigValue,
    onDetected?: (backend: string, detail: string) => void,
): Promise<IVectorStore> {
    const bad = validateDimensions(cfg.dimensions)
    if (bad) throw new Error(`[vector] 配置非法：${bad}`)
    const f = new VectorStoreFactory({ ...(onDetected === undefined ? {} : { onDetected }) })
    const store = await f.detectLocalBackend({
        collection: cfg.collection || DEFAULT_VECTOR_COLLECTION,
        dimensions: cfg.dimensions,
        dbPath: join(getDbRoot(), 'vector.db'),
        defaultLimit: cfg.defaultLimit,
        prefer: cfg.backend satisfies VectorBackendMode,
        ...(cfg.qdrantUrl
            ? { qdrant: { url: cfg.qdrantUrl, ...(cfg.qdrantApiKey ? { apiKey: cfg.qdrantApiKey } : {}) } }
            : {}),
        ...(cfg.forceScan === undefined ? {} : { forceScan: cfg.forceScan }),
        ...(onDetected === undefined ? {} : { onDetected }),
    })
    await store.open()
    return store
}

/** 由显式参数造本地后端（不经配置文件）。 */
export async function createLocalVectorStore(cfg: LocalVectorStoreConfig): Promise<IVectorStore> {
    const store = await new VectorStoreFactory().detectLocalBackend(cfg)
    await store.open()
    return store
}

/**
 * 造云端后端。**连 SaaS 接口**；未开通时返回 {@link InactiveVectorStore}。
 *
 * `collection` / `dimensions` 可以填，不填就用契约默认；
 * 走 {@link createDasepVectors} 时这两项由本地后端带过来，无需手填。
 */
export function createCloudVectorStore(
    cfg: CloudVectorStoreConfig & { enabled?: boolean; collection?: string; dimensions?: number },
): IVectorStore {
    return new VectorStoreFactory({ cloud: cfg }).createCloud(cfg, cfg.collection, cfg.dimensions)
}
