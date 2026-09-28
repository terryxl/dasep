/**
 * 配置体系契约层（CONFIG.zh.md）
 *
 * 定位：只定义接口与纯函数（合并 / 校验），**不做任何文件 IO**。
 * 原因：本包定位是「零 runtime 依赖的契约层」，且文件 IO 归 dasep-storage 实现。
 *
 * 权威口径见 docs/dev/CONFIG.zh.md：
 *   - 本机全局配置 → ~/.dasep/config/app.json（系统只读，用户可自行手改文件）
 *   - 插件私有配置覆盖 → ~/.dasep/config/plugins/{pluginId}.json（稀疏，可写）
 *   - A 类云端策略   → 不落地任何本地文件（不在本契约范围内）
 *
 * 部署形态：dasep **只安装在用户自己的电脑上**，单机单用户。
 * 因此不存在「设备」这一层概念，也没有设备间配置同步；所有本地文件都是「本机」的。
 */
/** 配置值：JSON 可表达的类型 */
export type ConfigValue = string | number | boolean | null | ConfigValue[] | {
    [key: string]: ConfigValue;
};
/** 单个配置项的 schema 声明，字段与 cordis.yml 的 config.<key> 一一对应 */
export interface IConfigFieldSchema {
    /** 类型标签，用于覆盖值的类型校验 */
    type: 'string' | 'number' | 'boolean' | 'object' | 'array';
    /** 默认值。schema 的唯一默认来源，禁止落进覆盖文件 */
    default: ConfigValue;
    description?: string;
    /** 枚举可选值（type 为 string 时有效） */
    enum?: ConfigValue[];
}
/** 一个插件的完整 schema：key → 字段声明 */
export type IPluginConfigSchema = Record<string, IConfigFieldSchema>;
/** 合并结果：生效值 + 被丢弃的脏项 */
export interface IConfigMergeResult<T extends Record<string, ConfigValue>> {
    /** 生效配置（已回落默认值、已剔除脏项） */
    value: T;
    /** 覆盖文件中被拒绝的 key 及原因，供调用方告警 */
    rejected: Array<{
        key: string;
        reason: string;
    }>;
}
/** 插件配置服务 */
export interface IConfigService {
    /**
     * 读本机全局配置（~/.dasep/config/app.json）。
     *
     * **系统不提供写入通道**——本接口刻意只有读，没有配套的 writeGlobal：
     * 全局配置影响所有插件（logging 开关等），不应由单个插件改写。
     * 但这**不代表文件不可改**：用户可以直接编辑 ~/.dasep/config/app.json，
     * 下次启动即生效（见 CONFIG.zh.md「app.json 只读」的准确含义）。
     */
    readGlobal<T extends Record<string, ConfigValue> = Record<string, ConfigValue>>(): Promise<T>;
    /**
     * 读插件生效配置 = schema 默认值 ← config/plugins/{pluginId}.json 稀疏覆盖。
     * 覆盖文件不存在 / 非法时**回落全部默认值**，不抛错。
     */
    readPlugin<T extends Record<string, ConfigValue> = Record<string, ConfigValue>>(pluginId: string, schema: IPluginConfigSchema): Promise<IConfigMergeResult<T>>;
    /**
     * 写插件覆盖（稀疏）。
     * **只写 ~/.dasep/config/plugins/{pluginId}.json，绝不触碰 app.json 与 cordis.yml。**
     * 传入值会被 schema 校验，非法项直接拒绝并抛出（写入路径不能静默丢数据）。
     * @param patch 要写入的 key-value；值为 undefined 表示删除该 key（回落默认）
     */
    writePluginOverride(pluginId: string, patch: Record<string, ConfigValue | undefined>): Promise<void>;
    /** 清空某插件的全部覆盖（等价于恢复默认） */
    clearPluginOverride(pluginId: string): Promise<void>;
    /**
     * 取一个插件的**自助配置句柄**——插件改自己配置的唯一正规入口。
     *
     * 与直接调 readPlugin/writePluginOverride 的区别：句柄把 pluginId + schema
     * 绑在一起并做注册，插件拿到的对象只能操作**自己**，不存在传错 id 改到别家配置
     * 的可能；schema 也只需声明一次。
     *
     * 典型用法（插件设置页 / CLI 改自己的参数）：
     * ```ts
     * const cfg = configService.forPlugin<DasepAuditConfig>('dasep-audit', SCHEMA)
     * const { value } = await cfg.get()          // 读生效值（含默认值）
     * await cfg.set({ retentionDays: 7 })        // 改一项，其余不受影响
     * await cfg.reset()                          // 恢复默认（删覆盖文件）
     * ```
     *
     * @param pluginId 插件 id（如 `dasep-audit`），同时决定文件名与 schema 注册键
     * @param schema 该插件的完整配置 schema
     */
    forPlugin<T extends Record<string, ConfigValue> = Record<string, ConfigValue>>(pluginId: string, schema: IPluginConfigSchema): IPluginConfigHandle<T>;
    /**
     * 首次运行时把全局配置文件落盘（从内置模板 seed）。
     * 幂等：已存在则不动。目的是让用户「打开 ~/.dasep/config/app.json 就能改」，
     * 而不是面对一个空目录猜文件名。
     */
    ensureConfigFiles(): Promise<void>;
}
/**
 * 插件自助配置句柄（由 IConfigService.forPlugin 返回）。
 *
 * 三个方法对应三种诉求：读当前生效值、改自己的配置、恢复默认。
 * 所有写入都经过 schema 校验，且只落在 ~/.dasep/config/plugins/{pluginId}.json。
 */
export interface IPluginConfigHandle<T extends Record<string, ConfigValue> = Record<string, ConfigValue>> {
    /** 本句柄所属的插件 id */
    readonly pluginId: string;
    /** 该插件的 schema 声明（设置页渲染表单用） */
    readonly schema: IPluginConfigSchema;
    /** 读生效配置 = 默认值 ← 稀疏覆盖。附带被拒绝的脏项，供告警 */
    get(): Promise<IConfigMergeResult<T>>;
    /** 写稀疏覆盖。值为 undefined 的 key 会被删除（回落默认）。非法补丁整体拒绝并抛错 */
    set(patch: Record<string, ConfigValue | undefined>): Promise<void>;
    /** 清空全部覆盖，恢复到 schema 默认值 */
    reset(): Promise<void>;
}
/** 底层 JSON 读写实现，由 dasep-storage 注入 */
export interface IConfigStore {
    readSection(section: string): Promise<Record<string, ConfigValue>>;
    writeSection(section: string, value: Record<string, ConfigValue>): Promise<void>;
    removeSection(section: string): Promise<void>;
}
//# sourceMappingURL=config.types.d.ts.map