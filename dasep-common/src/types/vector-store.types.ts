/**
 * 向量存储契约（三类后端共用的唯一接口）。
 *
 * 口径见 docs/dasep/store-vector.zh.md §3.5.1（选型）、§3.5.2（能力声明接缝）。
 *
 * ## 为什么要带 `capabilities`
 *
 * 三个后端能力**不等价**，若把差异写成调用点里的 `if`，降级会散落成业务代码：
 *
 * | 后端 | 关键词召回 | 融合 |
 * |---|---|---|
 * | 云端 | 视云端而定 | 视云端而定 |
 * | Qdrant | 无（只有向量） | 无 |
 * | sqlite-vec（有扩展） | 无 | 无 |
 * | sqlite-vec（无扩展，扫描降级） | 无 | 无 |
 *
 * 「跳过 BM25 段」与「Rerank 缺省跳过重排段」是**同一种处理**：可选阶段缺省即跳过，
 * 不是报错，但**必须显式标注**（§7 绝不静默降级）。差异全部收敛到这一处声明。
 */

/**
 * 向量的取值形态。
 *
 * 允许 `Float32Array` 而非只收 `number[]`：embedding 出来就是 `Float32Array`，
 * 硬收 `number[]` 会让每个后端在入口处做一次 `Array.from` 拷贝——
 * 十万条 1024 维就是 400MB 的纯浪费。实现方应**原样持有**传入的数组。
 */
export type VectorValue = readonly number[] | Float32Array

/** 一条待写入的向量记录。 */
export interface VectorRecord {
    /** 后端内唯一 id（云端为 `_id`；Qdrant 用 UUID 或整数；sqlite 用 (collection,id) 复合主键） */
    id: string
    /** 向量。长度须等于建库时的 `dimensions` */
    vector: VectorValue
    /** 原文。用于关键词召回与命中回显；后端不支持关键词检索时仍应写入，便于换后端时迁移 */
    text?: string
    /** 业务元数据，参与过滤（见 {@link VectorFilter}） */
    metadata?: Record<string, string | number | boolean>
}

/**
 * 元数据过滤条件。
 *
 * 刻意只保留**三个后端都能表达**的子集：等值与 IN。
 * 不放范围、不放嵌套——那些能表达的实现也不一致，放进来等于给降级路径埋雷。
 */
export interface VectorFilter {
    [key: string]: string | number | boolean | readonly (string | number | boolean)[]
}

/**
 * 检索请求。
 *
 * ⚠️ **刻意不含 `merchantId` / `departmentId`**：归属由实现从构造时绑定的
 * {@link IVectorStore.identity} 内部注入，调用方**没有机会**指定。
 *
 * 把它们做成 {@link VectorFilter} 里的普通字段是危险的：任何一处漏传 filter
 * 就会静默返回**跨商户的数据**且不报错。绑定在实例上则没有这个漏法。
 *
 * 曾经设计过一个 `queryAcrossDepartments(q, departments)` 显式方法，已删除——
 * 那个方法本身就是漏洞：它给「传个数组就能越界」留了入口。
 * 跨部门/跨商户的正确做法是**云端按当前登录用户的权限过滤**
 * （权限从登录态来，不从调用参数来），那是 SaaS 侧的职责。
 */
export interface VectorQuery {
    /** 查询向量 */
    vector: VectorValue
    /** 返回条数上限 */
    limit?: number
    /** 元数据过滤。**只作用于本实例的归属内**，不能用来跨范围 */
    filter?: VectorFilter
    /** 相似度下限（语义见 {@link VectorHit.score}：越大越像） */
    minScore?: number
}

/**
 * 一条命中。
 *
 * ⚠️ **`score` 一律是相似度，越大越像，范围 0–1**——三个后端原始输出并不一致
 * （Qdrant 给余弦相似度；sqlite-vec `vec0` 给 L2 **距离**越小越像；暴力扫描自己算余弦），
 * 每个实现**必须**在返回前归一。这是本契约最容易踩坑的一处，故在此写死。
 */
export interface VectorHit {
    id: string
    /** 相似度，越大越像，0–1 */
    score: number
    /** 原文，写入时带则回显 */
    text?: string
    metadata?: Record<string, string | number | boolean>
    /**
     * 命中的**来源**，只有经 {@link IDasepVectors.query} 聚合时才有值。
     *
     * 直接调 `store.query()` 时为空：单个 store 自己当然知道来自哪，
     * 标出来只是噪音。聚合查询把本地与云端结果混在一起后，
     * 这个字段是调用方唯一能区分「这条来自共享云端还是本机私有」的依据。
     */
    source?: 'local' | 'cloud'
}

/** 写操作的逐条结果。 */
export interface VectorUpsertResult {
    /** 本次实际写入的条数 */
    written: number
    /** 被后端拒绝的条目（id + 原因），不静默丢弃 */
    failed: readonly { id: string; reason: string }[]
}

/** 后端能力声明。调用方据此决定检索链走几段。 */
export interface VectorStoreCapabilities {
    /**
     * 这一路是**哪一侧**：本地还是云端。
     *
     * 这是**部署形态决定的常量，不是运行时选择**：
     *
     * | side | 知识库归属 | 何时存在 |
     * |---|---|---|
     * | `local` | **个人**知识库（这个用户自己的私有文档） | **一直都在**——桌面单机版也是它 |
     * | `cloud` | **商户级**知识库（三方知识库、管理员指定目录的共享知识） | 仅当商户接入 SaaS 时 |
     *
     * 两者**共存**，不是二选一：接入 SaaS 之后，本地那份个人知识库**原样不动**，
     * 只是**多**了一个商户级的云端库。所以不存在「切换到云端」这回事，
     * 只存在「用哪一侧」。
     */
    readonly side: 'local' | 'cloud'
    /**
     * 这一侧**具体由什么实现**。
     *
     * 与 {@link VectorStoreCapabilities.side} **正交**：side 说「谁的库」，
     * engine 说「用什么存的」。`local` 侧是 `qdrant` / `sqlite-vec` / `sqlite-scan`，
     * `cloud` 侧是 `cloud`（或 mock 的 `memory`）。
     *
     * `sqlite-vec` 与 `sqlite-scan` **刻意分开**：同一份 sqlite 数据，
     * 走索引还是走暴力扫描，量级上的代价差几个数量级，混成一个名字
     * 会让「为什么变慢了」在状态面上看不出来。
     */
    readonly engine: 'cloud' | 'qdrant' | 'sqlite-vec' | 'sqlite-scan' | 'memory' | 'inactive'
    /**
     * 这一侧是否**真的可用**。
     *
     * `false` 只出现在**未接入 SaaS 的单机版**的云端侧：句柄存在
     * （调用方不必到处判空），但写入不生效、检索恒为空。这是刻意的——
     * 把「没有云端」做成一个安静的空实现，好过让每个调用点都写 `if (cloud)`。
     * 状态面必须把 `active:false` 显式展示（§7 绝不静默降级）。
     */
    readonly active: boolean
    /** 是否索引加速。`false` = 暴力全表扫描，量大了会慢 */
    readonly annIndex: boolean
    /** 是否支持关键词（BM25/全文）召回 */
    readonly keywordRecall: boolean
    /** 融合位置：`native` 引擎内、`app` 应用层自己做、`none` 无融合 */
    readonly fusion: 'native' | 'app' | 'none'
    /** 向量维度，写入时校验 */
    readonly dimensions: number
    /** 人类可读的能力摘要，供 UI 直接显示「当前后端缺关键词召回」这类显式降级提示 */
    describe(): string
}

/**
 * 向量存储。
 *
 * **接口只约读写检索，不约 BM25、不约 rerank**——后三者是可选阶段，
 * 由 {@link VectorStoreCapabilities} 声明有没有，调用方决定跳不跳。
 *
 * ## 归属不在接口上，要从登录态取
 *
 * 这里**没有** `scope` / `identity` 字段：归属来自统一登录态
 * （`getSession()` / `scopeOf()`，见 `session.types.ts`）。
 * 不给每个 store 各存一份，是因为那份副本会**过期**——
 * 登出或换账号之后，旧 store 还拿着上个身份的商户 id 继续读写，
 * 而且不报错。统一从登录态读，就不存在「忘了同步」这回事。
 */
export interface IVectorStore {
    /** 集合/命名空间名。单库多集合是几个实现的共同能力，别把集合名写死。 */
    readonly collection: string
    readonly capabilities: VectorStoreCapabilities
    /** 打开（幂等）；建集合、加载扩展、探活都在这里做 */
    open(): Promise<void>
    /** 写入或覆盖。**同 id 覆盖而非追加。** */
    upsert(records: readonly VectorRecord[]): Promise<VectorUpsertResult>
    /** 检索。**永不抛错**：后端不可用时返回空数组并记日志，符合 DSH 现状（"别让 agent 崩"）。 */
    query(q: VectorQuery): Promise<VectorHit[]>
    /** 按 id 删除；不存在的 id 是空操作 */
    delete(ids: readonly string[]): Promise<number>
    /** 按 id 取回原始记录 */
    get(ids: readonly string[]): Promise<VectorRecord[]>
    /**
     * 关闭并释放资源（幂等）
     *
     * 刻意**没有** `count()`：摄取链与检索链都不需要它。
     * 真要做「已入库 N 条」这类展示时再加，别留一个没人调用的方法。
     */
    close(): Promise<void>
}

/**
 * 装配期决定的**可用 embedding 源**（本地库启不启用看它）。
 *
 * 存储层**不做向量化**（store 只管存向量/检索），embedding 由摄取链（doc-pipeline）
 * 消费；装配层只拿它判断「本地库有没有意义、要不要 active」。
 *
 * | kind | 说明 | 何时可用 |
 * |---|---|---|
 * | `external` | 本地外置接口（OpenAI 兼容，用户自配 baseUrl/apiKey/model） | 配了就可用（静态，单机版即靠它） |
 * | `cloud` | 云端企业 embedding（由登录后模型 registry 提供） | 接入 SaaS 后动态可用；装配期只当「预期可用」 |
 *
 * `external` 与 `cloud` 二选一；都不满足 = 无 embedding 源 → 本地库 {@link InactiveVectorStore}
 * （active:false，写入不生效、检索恒空，显式声明不静默）。
 */
export type DasepEmbeddingSource =
    | {
          kind: 'external'
          /** OpenAI 兼容 embedding 服务地址 */
          baseUrl: string
          /** 服务鉴权 key（本地外置常为空串） */
          apiKey?: string
          /** 模型名，如 `text-embedding-3-small` */
          model?: string
          /** 维度，须与库一致 */
          dimensions?: number
      }
    | {
          /** 云端企业 embedding：模型与维度来自登录后 registry（`ctx.dasepModels`） */
          kind: 'cloud'
      }

/**
 * 注入 `ctx.dasepVectors` 的**聚合面**：本地、云端各一个独立对象，外加合并召回。
 *
 * ## 两侧并存，不是二选一
 *
 * - **本地 = 个人知识库**：这个用户自己的私有文档。**一直都在**，
 *   桌面单机版就只有它，接入 SaaS 之后它**原样不动**。
 * - **云端 = 商户级知识库**：三方知识库接入、管理员指定目录自动入库的共享知识。
 *   仅当商户接入 SaaS 时才有；没接入时是 {@link VectorStoreCapabilities.active} 为 `false` 的空句柄。
 *
 * 所以**没有任何「切换到云端」的操作**。接入 SaaS 之后是「多了一个云端库」。
 *
 * ## 只有 query 是合并的，其余全部独立
 *
 * 写入、删除、取回**各自独立**，走 `local` / `cloud` 句柄分别调用：
 * 个人文档就该只进个人库，共享知识才进商户库——把写入也「合并」是错的，
 * 那等于把个人私有文档自动上传到云端。
 *
 * **只有召回是两侧结合的**：默认两路各查一次再归并。
 * 但**两侧各自也有独立的召回**（`local.query()` / `cloud.query()`），
 * 私密检索、只查共享库这类场景直接用单侧，不该走合并。
 */
export interface IDasepVectors {
    /**
     * 个人知识库句柄。**始终存在**（调用方不必判空），但**不一定 active**：
     * 是否有可用 embedding 源决定 active——单机未配外置接口、且未接入云端企业 embedding
     * 时是 {@link InactiveVectorStore}（写入不生效、检索恒空，reason 显式说明「未配置 embedding 源」）。
     * 有 embedding 源（单机配了外置接口，或接入 SaaS 预期企业 embedding）则真建 active。
     * 调用方一律看 `local.capabilities.active`，不要假设「本地一定可用」。
     */
    readonly local: IVectorStore
    /**
     * 商户级云端知识库句柄。**始终存在，但不一定 active**：
     * 未接入 SaaS 时是空实现——写入不生效、检索恒为空，调用方无需判空。
     */
    readonly cloud: IVectorStore
    /**
     * **合并召回**：本地 + 云端各查一次，归并去重后按相似度降序返回。
     *
     * 只这一处是合并的。要单侧召回请直接调 `local.query()` / `cloud.query()`。
     *
     * @param q 检索请求。`limit` 是**归并后**的最终条数，不是每路的上限
     * @param opt.targets 限定只查哪几路，默认两路都查。
     *   「只查本地」用于高保密场景——云端根本不该被请求到。
     */
    query(q: VectorQuery, opt?: { targets?: readonly ('local' | 'cloud')[] }): Promise<VectorHit[]>
    /** 当前两路的实现，供状态面显示（**探测结论，不落配置**）。含 `active` 标志。 */
    describeBackends(): readonly { side: 'local' | 'cloud'; engine: string; active: boolean }[]
    /** 关闭两路（幂等） */
    close(): Promise<void>
}
