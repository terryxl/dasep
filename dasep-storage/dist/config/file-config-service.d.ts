/**
 * FileConfigService — IConfigService 的文件实现
 *
 * 落点（docs/dev/CONFIG.zh.md §1.1，dasep 只装在用户自己的电脑上）：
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
import { type ConfigValue, type IConfigMergeResult, type IConfigService, type IConfigStore, type IPluginConfigHandle, type IPluginConfigSchema } from 'dasep-common';
/**
 * 校验 pluginId 可安全用作文件名。
 *
 * 三平台统一口径：Windows / macOS / Linux 都不接受路径分隔符，
 * Windows 额外不吃保留设备名，macOS/Windows 还不区分大小写——
 * 一律按最严的来，避免「在 Windows 好好的，换 mac 就写到别处」。
 */
export declare function assertSafePluginId(pluginId: string): void;
export declare class FileConfigService implements IConfigService {
    private readonly configDir;
    private readonly store;
    /**
     * 已加载的插件 schema 注册表。
     *
     * 刻意做成**实例字段**而非模块级单例：configDir 可被 configureRoots 改，
     * 单元测试也经常用临时目录建多个实例。模块级单例会让先前的注册泄漏到后一个
     * 实例，表现为「换了 configDir 仍能写上一个实例的插件配置」。
     */
    private readonly schemas;
    /** 已被拒绝的覆盖项缓存，供宿主在启动日志里集中告警（CONFIG.zh.md §5） */
    private readonly rejections;
    constructor(configDir: string, store: IConfigStore);
    /** 取启动期间累积的脏项记录（宿主消费后自行清理） */
    takeRejections(): Array<{
        pluginId: string;
        key: string;
        reason: string;
    }>;
    /**
     * 读 config/app.json。
     * 文件不存在时返回空对象：默认值由内置常量提供，配置文件只做覆盖。
     * 文件损坏 / 不可读时同样返回空对象——**配置问题不得阻断启动**，
     * 与 readOverride 保持同一条降级口径（否则手改坏一个字符就打不开应用）。
     */
    readGlobal<T extends Record<string, ConfigValue> = Record<string, ConfigValue>>(): Promise<T>;
    /**
     * 首次运行时把 app.json 落盘，供用户手改。幂等：已存在则不覆盖，
     * 否则用户改过的值会在下次启动被模板冲掉。
     */
    ensureConfigFiles(): Promise<void>;
    /**
     * 读生效配置：schema 默认值 ← config/plugins/{pluginId}.json 稀疏覆盖。
     *
     * 注意：cordis.yml 是**构建期**产物（YAML，由插件仓库持有），其 config 段
     * 已由调用方（宿主 / cordis 加载器）解析成 schema 对象传入；本服务不解析 YAML，
     * 因此 dasep-common / dasep-storage 均无需引入 YAML 运行时依赖。
     */
    readPlugin<T extends Record<string, ConfigValue> = Record<string, ConfigValue>>(pluginId: string, schema: IPluginConfigSchema): Promise<IConfigMergeResult<T>>;
    /** 稀疏写覆盖文件。非法补丁整体拒绝，不落盘（写入路径不容忍静默丢数据） */
    writePluginOverride(pluginId: string, patch: Record<string, ConfigValue | undefined>): Promise<void>;
    /** 恢复默认：删除整个覆盖文件 */
    clearPluginOverride(pluginId: string): Promise<void>;
    /**
     * 取插件的配置句柄。绑定 pluginId + schema 并注册，插件只能操作自己。
     */
    forPlugin<T extends Record<string, ConfigValue> = Record<string, ConfigValue>>(pluginId: string, schema: IPluginConfigSchema): IPluginConfigHandle<T>;
    /**
     * 预注册一批插件 schema（宿主启动时从各 cordis.yml 汇总后调用）。
     *
     * 走 forPlugin() 拿句柄时**不必**调本方法——forPlugin 内部已注册；
     * 这里只给「宿主想一次注册全部、但插件自己拿句柄」的场景用。
     */
    registerSchemas(entries: Record<string, IPluginConfigSchema>): void;
    /** 读已注册的 schema */
    getRegisteredSchema(pluginId: string): IPluginConfigSchema | undefined;
    private readOverride;
    /** 覆盖文件所在的 section。pluginId 已经过 assertSafePluginId 白名单。 */
    private pluginSection;
    /**
     * 取出写入路径用的 schema。
     * 必须在 forPlugin() 或 registerSchemas() 里注册过——
     * 写路径要 schema 校验，而读路径由调用方直接传 schema。
     */
    private currentSchema;
    /** 覆盖文件目录（写文件前确保存在） */
    ensurePluginsDir(): string;
}
//# sourceMappingURL=file-config-service.d.ts.map