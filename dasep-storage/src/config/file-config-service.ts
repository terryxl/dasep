/**
 * FileConfigService — IConfigService 的文件实现
 *
 * 落点（docs/dasep/config.zh.md §1.1，dasep 只装在用户自己的电脑上）：
 *   - 本机全局：<configDir>/app.json              —— **系统只读**
 *   - 插件覆盖：  <configDir>/plugins/{pluginId}.json —— 稀疏，可写
 *
 * 「app.json 只读」的准确含义：**系统不提供写入 API**（IConfigService 上没有
 * writeGlobal），而不是文件不可编辑。用户可以直接手改该文件，下次启动即生效。
 * 之所以不给程序写入口：全局配置影响所有插件（logging 开关等），
 * 不该被任一插件悄悄改掉。
 *
 * 与 JsonConfigStore 的关系：JsonConfigStore 是「一个 section 一个文件」的通用读写器；
 * 本类在其上加一层配置语义（section 命名约定、稀疏合并、schema 校验、只读保护）。
 */

import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import {
    BUSINESS_APPROVAL_FILE,
    DEFAULT_PREFERENCE_MAX_CHARS,
    PERMISSION_MATRIX_FILE,
    builtinBusinessApprovalConfig,
    builtinPermissionMatrix,
    mergePluginConfig,
    validatePatch,
    type ConfigValue,
    type IConfigMergeResult,
    type IConfigService,
    type IConfigStore,
    type IPluginConfigHandle,
    type IPluginConfigSchema,
} from '@dasep-ai/common'
import { isPlainRecord, mergeConfigDefaults } from './merge-config.ts'

/** 本机全局配置所在的 section（即 app.json） */
const GLOBAL_SECTION = 'app'
/** 插件覆盖文件所在的子目录名 */
const PLUGINS_SUBDIR = 'plugins'

/**
 * 合法 pluginId：小写字母数字开头，只允许 `[-_.a-z0-9]`。
 *
 * pluginId 会被直接拼成 `<configDir>/plugins/{pluginId}.json`，所以必须严格限制：
 *   1. **路径穿越**——`../` 或 `/` 会让写入逃出 config 目录（已实测可写到
 *      `~/.dasep/` 根下）。白名单字符从根上排除掉分隔符。
 *   2. **Windows 保留设备名**——`CON` `PRN` `AUX` `NUL` `COM1`~`COM9` `LPT1`~`LPT9`
 *      在 Windows 上是设备而非文件，`existsSync` 恒为 true、写入静默失败。
 *   3. **Windows 非法字符**——`<>:"/\|?*` 与结尾的 `.` / 空格。
 *   4. **大小写**——macOS/Windows 文件系统不区分大小写，`Dasep-Audit` 与
 *      `dasep-audit` 会指向同一文件，稀疏覆盖的归属就说不清了。统一小写。
 */
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]*$/

/** Windows 保留设备名（不区分大小写） */
const WINDOWS_RESERVED = new Set([
    'con', 'prn', 'aux', 'nul',
    ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
    ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
])

/**
 * 校验 pluginId 可安全用作文件名。
 *
 * 三平台统一口径：Windows / macOS / Linux 都不接受路径分隔符，
 * Windows 额外不吃保留设备名，macOS/Windows 还不区分大小写——
 * 一律按最严的来，避免「在 Windows 好好的，换 mac 就写到别处」。
 */
export function assertSafePluginId(pluginId: string): void {
    if (typeof pluginId !== 'string' || pluginId.length === 0) {
        throw new Error('pluginId 不能为空')
    }
    if (!PLUGIN_ID_RE.test(pluginId)) {
        throw new Error(
            `pluginId「${pluginId}」非法：只允许小写字母、数字、'-'、'_'、'.'，` +
            '且必须以字母或数字开头（不允许路径分隔符，避免写到 config 目录之外）',
        )
    }
    if (WINDOWS_RESERVED.has(pluginId.toLowerCase())) {
        throw new Error(`pluginId「${pluginId}」是 Windows 保留设备名，换一个`)
    }
}

/**
 * 首次运行时写入的 app.json 骨架。
 *
 * 每节的**值全部等于内置默认**（logging → DEFAULT_LOG_CONFIG、
 * preference → DEFAULT_PREFERENCE_MAX_CHARS）——存在的意义是告诉用户
 * 「文件在这里、可以改」，而不是引入一套新的默认值。真正的默认值来源始终是
 * 各自的 normalize*() 内置常量，改这个模板不改变默认行为。
 */
const GLOBAL_TEMPLATE: Record<string, ConfigValue> = {
    logging: {
        level: 'info',
        enabled: true,
        maxFileSizeMb: 32,
        maxSegments: 5,
        retentionDays: 30,
        captureConsole: true,
    },
    // 个人偏好（~/.dasep/storage/PREFERENCE.md）的字符上限。默认值与
    // DEFAULT_PREFERENCE_MAX_CHARS 同源，写进模板只为让用户看得见、改得动。
    preference: {
        maxChars: DEFAULT_PREFERENCE_MAX_CHARS,
    },
    // 向量后端配置（意图层）。值全部为内置默认，写进模板供用户手改；
    // 真实默认值由 dasep-storage 的向量存储读取本段得到，不再写死在代码里。
    vector: {
        backend: 'auto',
        qdrantUrl: '',
        qdrantApiKey: '',
        collection: 'knowledge',
        dimensions: 1024,
        forceScan: false,
        defaultLimit: 10,
    },
    // 云端 SaaS 控制面地址（协议端点路径见 dasep-common/constants/api-paths.ts）。
    // baseUrl 留空表示本地单机 / 未配置云端，remote-client 不装配云端 SDK。
    saas: {
        baseUrl: '',
        requestTimeoutMs: 10000,
    },
    // 知识库摄取链（docPipeline 段，doc-pipeline 插件 loadConfig 读取）。
    // 值全部为内置默认（parser kind=node、chunker 900/0.12、interval 3600、
    // personal 缺省 cwd、tenant 缺省不上云扫描），写进模板供用户手改；
    // 真实默认值由 dasep-common 的 chunker/parser 与 doc-pipeline scheduler 提供。
    docPipeline: {
        parser: { kind: 'node' },
        chunker: { chunkTokens: 900, overlapRatio: 0.12 },
        personal: { dir: null, schedule: { mode: 'interval', intervalSeconds: 3600 } },
        tenant: { dir: null, schedule: { mode: 'interval', intervalSeconds: 3600 } },
    },
    // embedding 源（RAG 向量化）。`external` 为**本机优先**的外置 OpenAI 兼容接口
    // （baseUrl/apiKey/model/dimensions）；null = 单机缺省不启用本地库（embedding 由
    // host detectEmbeddingSource 判定：external 非空→external，否则 saas.baseUrl 非空→云端
    // 企业 embedding，再否则→none 本地库不启用显式降级）。
    embedding: {
        external: null,
    },
    // rerank 源（RAG 精排）。`external` 为**本机优先**的外置 OpenAI 兼容 rerank 接口
    // （baseUrl/apiKey/model，走 POST {baseUrl}/rerank）；null = 不配 rerank 即召回降级
    // （resolveRerankClient：external 非空→external，否则 registry 企业 rerank，再否则→无，
    //   rag-bridge 合法跳过精排，不静默）。
    rerank: {
        external: null,
    },
}

export class FileConfigService implements IConfigService {
    private readonly configDir: string
    private readonly store: IConfigStore
    /**
     * 已加载的插件 schema 注册表。
     *
     * 刻意做成**实例字段**而非模块级单例：configDir 可被 configureRoots 改，
     * 单元测试也经常用临时目录建多个实例。模块级单例会让先前的注册泄漏到后一个
     * 实例，表现为「换了 configDir 仍能写上一个实例的插件配置」。
     */
    private readonly schemas = new Map<string, IPluginConfigSchema>()
    /** 已被拒绝的覆盖项缓存，供宿主在启动日志里集中告警（config.zh.md §5） */
    private readonly rejections: Array<{ pluginId: string; key: string; reason: string }> = []

    constructor(configDir: string, store: IConfigStore) {
        this.configDir = configDir
        this.store = store
    }

    /** 取启动期间累积的脏项记录（宿主消费后自行清理） */
    takeRejections(): Array<{ pluginId: string; key: string; reason: string }> {
        return this.rejections.splice(0, this.rejections.length)
    }

    // ---------- 本机全局配置：系统只读 ----------

    /**
     * 读 config/app.json。
     * 文件不存在时返回空对象：默认值由内置常量提供，配置文件只做覆盖。
     * 文件损坏 / 不可读时同样返回空对象——**配置问题不得阻断启动**，
     * 与 readOverride 保持同一条降级口径（否则手改坏一个字符就打不开应用）。
     */
    async readGlobal<T extends Record<string, ConfigValue> = Record<string, ConfigValue>>(): Promise<T> {
        try {
            const raw = await this.store.readSection(GLOBAL_SECTION)
            return (raw ?? {}) as T
        } catch {
            return {} as T
        }
    }

    /**
     * 首次运行时把 app.json 落盘（供用户手改）；已存在则**合并覆盖**（见下）。
     *
     * 已存在时的语义 —— **深合并、用户已有值优先、新默认键补入**：
     *   - 用户改过的值绝不会被模板冲掉（早先整份覆盖的写法会冲掉，故弃用）；
     *   - 但升级新增的配置项会补进既有文件（否则新版本加的字段用户永远看不到，
     *     见 CHECKLIST.md §B「区分首次安装与升级」）。
     * 文件损坏 / 非对象时**不碰**（读取侧本就有回落，配置问题不得阻断启动）。
     */
    async ensureConfigFiles(): Promise<void> {
        mkdirSync(this.configDir, { recursive: true })
        // 业务审批策略（`business-approval.json`）首次运行也落盘：
        // **不清空、不合并** —— 用户手改的是这一份，系统只补"不存在"这一种情况。
        // 内容 = `dasep-common` 的内置默认（与云端 `ApprovalPolicyDto` 同形编译），
        // 因此干净装机上「去目录里自己改」这条路径才真的成立；dev 侧由 dev-all 播种
        // 仓库 `config/` 的完整模板（含 rules / authorization），两者字段同构。
        this.seedBusinessApprovalFile()
        // 本地平台权限矩阵（`permission-matrix.json`）同样首次落盘 —— 否则干净装机上
        // "沙箱三档 / 工具集轴"只能靠内置降级，用户连改的地方都没有。
        this.seedPermissionMatrixFile()
        const target = join(this.configDir, `${GLOBAL_SECTION}.json`)
        if (!existsSync(target)) {
            writeFileSync(target, JSON.stringify(GLOBAL_TEMPLATE, null, 2) + '\n', 'utf8')
            return
        }
        const before = readFileSync(target, 'utf8')
        let existing: unknown
        try {
            existing = JSON.parse(before)
        } catch {
            return // 手改坏了 → 留给读取侧的降级，不覆盖
        }
        if (!isPlainRecord(existing)) return
        const next = JSON.stringify(mergeConfigDefaults(GLOBAL_TEMPLATE, existing), null, 2) + '\n'
        if (next === before) return
        try {
            writeFileSync(target, next, 'utf8')
        } catch {
            // 写不进去（只读 / 被占用）也不阻断启动：配置问题不得阻断启动
        }
    }

    /**
     * 首次运行把业务审批策略落盘（`<configDir>/business-approval.json`）。
     *
     * 三条纪律：
     * 1. **已存在就完全不动**（用户可能手改过；策略是"更严者胜"的安全面，绝不能被系统覆盖）；
     * 2. 内容取 `builtinBusinessApprovalConfig()` —— 与加载器的降级口径**同一份**，
     *    避免"文件里的默认"和"内置的默认"是两套（那会让人以为改了文件没生效）；
     * 3. 写不进去（只读目录 / 被占用）只静默跳过：配置问题不得阻断启动，
     *    加载器届时走内置降级，判定仍 fail-closed（写类照样建单）。
     */
    private seedBusinessApprovalFile(): void {
        const target = join(this.configDir, BUSINESS_APPROVAL_FILE)
        if (existsSync(target)) return
        try {
            writeFileSync(target, JSON.stringify(builtinBusinessApprovalConfig(), null, 2) + '\n', 'utf8')
        } catch {
            // 同上：不阻断启动
        }
    }

    /**
     * 首次运行把本地平台权限矩阵落盘（`<configDir>/permission-matrix.json`）。
     *
     * 与 `seedBusinessApprovalFile()` 完全同一套纪律：
     * 1. **已存在就完全不动**（用户可能手改过；这是安全面）；
     * 2. 内容取 `builtinPermissionMatrix()` —— 与加载器降级口径同一份，不另写一套默认；
     * 3. 写不进去只静默跳过（加载器会降级，判定不会变成"什么都能干"）。
     *
     * 为什么必须落盘：不带文件的装机上，用户对"沙箱档位 / 命令分类 / 工具集轴"只能看内置
     * 降级值，无法按 docs 手改；而这份表**绝不下发**（云端不管 agent 能不能跑 shell），
     * 本地文件就是唯一入口。
     */
    private seedPermissionMatrixFile(): void {
        const target = join(this.configDir, PERMISSION_MATRIX_FILE)
        if (existsSync(target)) return
        try {
            writeFileSync(target, JSON.stringify(builtinPermissionMatrix(), null, 2) + '\n', 'utf8')
        } catch {
            // 不阻断启动
        }
    }

    // ---------- 插件配置 ----------
    /**
     * 读生效配置：schema 默认值 ← config/plugins/{pluginId}.json 稀疏覆盖。
     *
     * 注意：cordis.yml 是**构建期**产物（YAML，由插件仓库持有），其 config 段
     * 已由调用方（宿主 / cordis 加载器）解析成 schema 对象传入；本服务不解析 YAML，
     * 因此 dasep-common / dasep-storage 均无需引入 YAML 运行时依赖。
     */
    async readPlugin<T extends Record<string, ConfigValue> = Record<string, ConfigValue>>(
        pluginId: string,
        schema: IPluginConfigSchema,
    ): Promise<IConfigMergeResult<T>> {
        const override = await this.readOverride(pluginId)
        const result = mergePluginConfig<T>(schema, override)
        for (const r of result.rejected) {
            this.rejections.push({ pluginId, key: r.key, reason: r.reason })
        }
        return result
    }

    /** 稀疏写覆盖文件。非法补丁整体拒绝，不落盘（写入路径不容忍静默丢数据） */
    async writePluginOverride(pluginId: string, patch: Record<string, ConfigValue | undefined>): Promise<void> {
        assertSafePluginId(pluginId)
        const schema = this.currentSchema(pluginId)
        const validated = validatePatch(schema, patch)
        const removals = Object.keys(patch).filter((k) => patch[k] === undefined)

        // JsonConfigStore 只保证 configDir 存在，plugins/ 子目录需单独确保
        this.ensurePluginsDir()

        const section = this.pluginSection(pluginId)
        const current = (await this.store.readSection(section)) ?? {}

        for (const k of removals) delete current[k]
        Object.assign(current, validated)

        // 空对象等价于「无覆盖」，删文件比留 `{}` 更干净
        if (Object.keys(current).length === 0) {
            await this.store.removeSection(section)
            return
        }
        await this.store.writeSection(section, current)
    }

    /** 恢复默认：删除整个覆盖文件 */
    async clearPluginOverride(pluginId: string): Promise<void> {
        await this.store.removeSection(this.pluginSection(pluginId))
    }

    // ---------- 插件自助入口 ----------

    /**
     * 取插件的配置句柄。绑定 pluginId + schema 并注册，插件只能操作自己。
     */
    forPlugin<T extends Record<string, ConfigValue> = Record<string, ConfigValue>>(
        pluginId: string,
        schema: IPluginConfigSchema,
    ): IPluginConfigHandle<T> {
        assertSafePluginId(pluginId)
        this.schemas.set(pluginId, schema)

        const service = this
        return {
            pluginId,
            schema,
            get: () => service.readPlugin<T>(pluginId, schema),
            set: (patch) => service.writePluginOverride(pluginId, patch),
            reset: () => service.clearPluginOverride(pluginId),
        }
    }

    /**
     * 预注册一批插件 schema（宿主启动时从各 cordis.yml 汇总后调用）。
     *
     * 走 forPlugin() 拿句柄时**不必**调本方法——forPlugin 内部已注册；
     * 这里只给「宿主想一次注册全部、但插件自己拿句柄」的场景用。
     */
    registerSchemas(entries: Record<string, IPluginConfigSchema>): void {
        for (const [pluginId, schema] of Object.entries(entries)) {
            this.schemas.set(pluginId, schema)
        }
    }

    /** 读已注册的 schema */
    getRegisteredSchema(pluginId: string): IPluginConfigSchema | undefined {
        return this.schemas.get(pluginId)
    }

    // ---------- 内部 ----------

    private async readOverride(pluginId: string): Promise<Record<string, ConfigValue> | null> {
        // 先校验再进 try：pluginId 是调用方输入，非法 id 必须抛出去，
        // 不能被下面的「文件损坏就回落默认」一起吞掉
        const section = this.pluginSection(pluginId)
        try {
            return await this.store.readSection(section)
        } catch {
            // 文件损坏 / 不可读：回落默认值，不让配置问题阻断启动
            return null
        }
    }

    /** 覆盖文件所在的 section。pluginId 已经过 assertSafePluginId 白名单。 */
    private pluginSection(pluginId: string): string {
        assertSafePluginId(pluginId)
        return `${PLUGINS_SUBDIR}/${pluginId}`
    }

    /**
     * 取出写入路径用的 schema。
     * 必须在 forPlugin() 或 registerSchemas() 里注册过——
     * 写路径要 schema 校验，而读路径由调用方直接传 schema。
     */
    private currentSchema(pluginId: string): IPluginConfigSchema {
        const schema = this.schemas.get(pluginId)
        if (!schema) {
            throw new Error(`未注册的插件「${pluginId}」：无法校验覆盖值。请先 forPlugin() 或 registerSchemas()`)
        }
        return schema
    }

    /** 覆盖文件目录（写文件前确保存在） */
    ensurePluginsDir(): string {
        const dir = join(this.configDir, PLUGINS_SUBDIR)
        mkdirSync(dir, { recursive: true })
        return dir
    }
}
