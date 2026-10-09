/**
 * DSH（DeepSeek harness）宿主服务的**结构化最小声明**。
 *
 * dasep 插件被挂进 DSH 的同一个 cordis Context 后，才能拿到这几个服务。
 * 这里只声明 dasep 真正用到的那几个方法，不引入 DSH 的类型包——
 * 类型形状按 DSH 源码对齐：
 *  - `ctx.settings`      → packages/settings/settings/src/index.ts
 *  - `ctx.credentials`   → packages/credentials/credentials/src/index.ts
 *  - `ctx.systemPrompt`  → packages/core/system-prompt/src/index.ts
 *
 * 全部成员可选：本地单机模式下这些服务根本不存在，调用方必须先判空。
 */

/** 一条路径寻址的 settings 编辑。 */
export type DasepSettingsPathOp =
    | { op: 'set'; path: string[]; value: unknown }
    | { op: 'unset'; path: string[] };

/**
 * `settings.describe()` 返回的单个命名空间视图（最小面）。
 *
 * `value` = 生效值（基座层 merge 用户层）；`user` = **用户层**（用户/程序实际写入的部分）。
 * 需要「按现有内容做增量对账」的写入方（如云端模型投影：保留本地条目、整组替换云端条目、
 * 回收下线的云端条目）读 `user`，不要读 `value`（含基座默认，会把基座条目当成用户写入的）。
 */
export interface DshSettingsNamespaceView {
    /** 命名空间 id（= profile patch 里插件条目的 id）。 */
    ns: string;
    /** 生效值（只读参考）。 */
    value?: unknown;
    /** 用户层存储值（增量对账以此为准）。 */
    user?: unknown;
}

/** DSH 设置服务（ctx.settings）的最小面。 */
export interface DshSettingsService {
    /** 把 patch 合并进一个命名空间的用户层。 */
    update(ns: string, patch: object, expectedRevision?: number): Promise<void>;
    /** 用完整 section 替换用户层。 */
    replace(ns: string, section: object, expectedRevision?: number): Promise<void>;
    /** 路径寻址写入，不需要复述已脱敏的密钥。 */
    mutate(ns: string, ops: readonly DasepSettingsPathOp[], expectedRevision?: number): Promise<void>;
    /**
     * 读取命名空间当前视图（DSH `settings/describe` 的最小面）。
     *
     * **可选**：service-bridge 未提供读面时为 `undefined`，调用方必须判空并降级
     * （写入方降到「整批 update」——不删下线项，但也不误删本地项）。
     */
    describe?(options?: { redactSecrets?: boolean }): readonly DshSettingsNamespaceView[];
}

/**
 * DSH 凭证服务（ctx.credentials）的最小面。
 *
 * ⚠️ **只用于用户自配 Key。** 云端统管 Key 不经这里——本地实现落
 * `$DSH_HOME/.credentials.yaml` **明文**，写进去等于在用户机器上留一份可读可拷走的副本。
 * 云端统管 Key 走 `ctx.dasepModels` 的内存副本，调用时注入。
 *
 * 口径见 docs/dasep/crypto.zh.md §6、docs/dasep/dsh-capability.zh.md §2.8.1。
 */
export interface DshCredentialService {
    /** 存一个凭证引用（引用名即环境变量风格的标识符）。 */
    set(ref: string, value: string): Promise<void>;
    /** 移除一个凭证引用；不存在时是空操作。 */
    unset(ref: string): Promise<void>;
    /**
     * 解析一个引用当前的值。**每调用解析、不得跨操作缓存**——这正是
     * 「改了凭据下一次操作就生效」的原因。
     */
    resolve?(ref: string): Promise<{ value: string; source: string } | undefined>;
    /** 描述一个引用的配置态而不取值，供配置界面显示「是否已配置」。 */
    describe?(ref: string): Promise<{ configured: boolean; writable: boolean } | undefined>;
}

/**
 * DSH 系统提示词服务（ctx.systemPrompt）的最小面——**提示词注入的官方接缝**。
 *
 * 只声明 dasep 真正用到的 `section()`：把一段系统提示词注册进当前作用域，DSH 在
 * **每次模型 step 前的组装**（`system-prompt/assemble` waterfall）里按 `order` 排序并入；
 * `text` 支持同步函数（每次组装时求值），空文本段在渲染时自动消失。这是「把用户偏好
 * 自动加进每次大模型调用提示词」的正确位置（不改 DSH 源码，用其预留注册 API）。
 *
 * 形状对齐 DSH `packages/core/system-prompt/src/index.ts` 的 `section(section: PromptSection)`。
 */
export interface DshSystemPromptService {
    /**
     * 注册一段系统提示词，返回注销函数（插件 onStop 时调用）。
     * @param section `name` 需唯一（重复注册抛错，名字建议带 `dasep:` 前缀）；
     *   `order` 决定段在提示词中的排序（越小越靠前，DSH 集中分配位见其 SECTION_ORDERS）；
     *   `text` 为静态文本或**每次组装时同步求值的函数**。
     */
    section(section: {
        name: string;
        order: number;
        text: string | (() => string);
        interpolate?: boolean;
        complete?: boolean;
    }): () => void;
}
