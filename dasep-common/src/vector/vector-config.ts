/**
 * 向量后端配置（意图层）的常量与类型。
 *
 * 口径见 docs/dasep/store-vector.zh.md §3.5.1、§3.5.2。
 *
 * > **注意**：向量配置的**默认值/可配置项**（`VECTOR_CONFIG_SCHEMA` 的各个字段、
 * > 默认查询条数 `DEFAULT_QUERY_LIMIT`）**不再写死在代码里**，而是落在
 * > `config/app.json` 的 `vector` 段，由 dasep-storage 的配置层读取并注入
 * > sqlite/qdrant 存储实现。本文件只保留与具体配置值无关的常量与类型。
 */

/** 插件配置 id。 */
export const VECTOR_CONFIG_PLUGIN_ID = 'dasep-model-router'

/** 默认集合名。单库多集合，所以按用途区分集合而不是按库区分。 */
export const DEFAULT_VECTOR_COLLECTION = 'knowledge'

/** 默认向量维度。**必须与 embedding 模型一致**；换模型不换维度会静默全库检索失败。 */
export const DEFAULT_VECTOR_DIMENSIONS = 1024

/**
 * 后端选择模式。
 *
 * - `auto`（默认）：配了 `qdrantUrl` 就探活，通则用 Qdrant，不通降级 sqlite
 * - `qdrant`：强制 Qdrant。**探不通时抛错**，不静默换引擎——显式指定被悄悄改掉是配置事故
 * - `sqlite`：强制 sqlite，配了 `qdrantUrl` 也不用
 */
export type VectorBackendMode = 'auto' | 'qdrant' | 'sqlite'

/** 向量后端生效配置。字段名与 `app.json` 的 `vector` JSON key 同形。 */
export interface VectorStoreConfigValue {
    /** 后端选择模式 */
    backend: VectorBackendMode
    /** Qdrant 服务地址。空串 = 不探测，直接走 sqlite */
    qdrantUrl: string
    /** Qdrant API Key。空串 = 无鉴权（本地默认如此） */
    qdrantApiKey: string
    /** 集合名 */
    collection: string
    /** 向量维度。**必须与 embedding 模型一致** */
    dimensions: number
    /** 强制 sqlite 扫描路径，即使 sqlite-vec 扩展可用。用于故障演练与基准对比 */
    forceScan: boolean
    /** 单次查询默认返回条数 */
    defaultLimit: number
}

/** 合法后端模式。用于校验 `app.json` 里的字符串，顺序即文档顺序。 */
export const VECTOR_BACKEND_MODES = ['auto', 'qdrant', 'sqlite'] as const

/** 各配置项的合法区间：越界钳到边界，不拒绝启动（与 logging 一节同策）。 */
export const VECTOR_CONFIG_BOUNDS = {
    dimensions: { min: 1, max: 65536 },
    defaultLimit: { min: 1, max: 1000 },
} as const

/**
 * 向量配置**兜底默认值**。
 *
 * 这是「读不到配置时用什么」，不是「配置应该写什么」——
 * `config/app.json` 的 `vector` 段由 `FileConfigService` 首次落盘时按同一份值生成，
 * 两边同形，用户看到的文件就是真实生效值，不存在「代码里还有一套隐藏默认」。
 */
export const DEFAULT_VECTOR_CONFIG: VectorStoreConfigValue = {
    backend: 'auto',
    qdrantUrl: '',
    qdrantApiKey: '',
    collection: DEFAULT_VECTOR_COLLECTION,
    dimensions: DEFAULT_VECTOR_DIMENSIONS,
    forceScan: false,
    defaultLimit: 10,
}

/** 校验维度是正整数。返回原因，无效返回 null。 */
export function validateDimensions(n: number): string | null {
    if (!Number.isInteger(n) || n <= 0) return `dimensions 必须是正整数，实际 ${n}`
    return null
}

/**
 * 把 `app.json` 的 `vector` 段（**外部输入，可能是任何东西**）归一成
 * {@link VectorStoreConfigValue}。
 *
 * ## 为什么是「回落默认」而不是「抛错」
 *
 * 配置文件是**用户可手改**的（config.zh.md：app.json 系统只读、用户可编辑）。
 * 用户把 `dimensions` 写成 `"1024"` 或删掉整个 `vector` 段，都不该让应用起不来——
 * 所以单个字段坏就坏那一字段，其余照常生效。
 *
 * ## 与「显式传参」的分工（重要）
 *
 * 本函数只处理**来自配置文件**的值。调用方在代码里显式传的配置
 * （如 `createLocalVectorStoreFromConfig({ dimensions: 0 })`）不经过它，
 * 而由 {@link validateDimensions} **抛错**拦下。
 *
 * 两条路态度不同是有意的：**文件写错是耐受问题，代码传错是 bug**。
 * 若把显式传参也静默回落，测试与调用方就再也看不到「维度配错了」。
 */
export function normalizeVectorConfig(raw: unknown): VectorStoreConfigValue {
    const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    return {
        backend: normalizeBackend(o['backend']),
        qdrantUrl: str(o['qdrantUrl'], DEFAULT_VECTOR_CONFIG.qdrantUrl),
        qdrantApiKey: str(o['qdrantApiKey'], DEFAULT_VECTOR_CONFIG.qdrantApiKey),
        // 空串回落默认集合：无名集合等于把不同用途的向量混在一个桶里
        collection: str(o['collection'], DEFAULT_VECTOR_CONFIG.collection) || DEFAULT_VECTOR_CONFIG.collection,
        dimensions: intIn(o['dimensions'], VECTOR_CONFIG_BOUNDS.dimensions, DEFAULT_VECTOR_CONFIG.dimensions),
        forceScan: bool(o['forceScan'], DEFAULT_VECTOR_CONFIG.forceScan),
        defaultLimit: intIn(o['defaultLimit'], VECTOR_CONFIG_BOUNDS.defaultLimit, DEFAULT_VECTOR_CONFIG.defaultLimit),
    }
}

function normalizeBackend(v: unknown): VectorBackendMode {
    return typeof v === 'string' && (VECTOR_BACKEND_MODES as readonly string[]).includes(v)
        ? (v as VectorBackendMode)
        : DEFAULT_VECTOR_CONFIG.backend
}

function str(v: unknown, fallback: string): string {
    return typeof v === 'string' ? v : fallback
}

function bool(v: unknown, fallback: boolean): boolean {
    return typeof v === 'boolean' ? v : fallback
}

/** 取整数并钳区间；非数字 / 非整数 / 越界都回落或钳边，不抛。 */
function intIn(v: unknown, b: { min: number; max: number }, fallback: number): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
    const n = Math.trunc(v)
    if (n < b.min) return b.min
    if (n > b.max) return b.max
    return n
}
