/**
 * DSH（DeepSeek harness）宿主服务的**结构化最小声明**。
 *
 * dasep 插件被挂进 DSH 的同一个 cordis Context 后，才能拿到这两个服务。
 * 这里只声明 dasep 真正用到的那几个方法，不引入 DSH 的类型包——
 * 类型形状按 DSH 源码对齐：
 *  - `ctx.settings`    → packages/settings/settings/src/index.ts
 *  - `ctx.credentials` → packages/credentials/credentials/src/index.ts
 *
 * 全部成员可选：本地单机模式下这两个服务根本不存在，调用方必须先判空。
 */
/** 一条路径寻址的 settings 编辑。 */
export type DasepSettingsPathOp = {
    op: 'set';
    path: string[];
    value: unknown;
} | {
    op: 'unset';
    path: string[];
};
/** DSH 设置服务（ctx.settings）的最小面。 */
export interface DshSettingsService {
    /** 把 patch 合并进一个命名空间的用户层。 */
    update(ns: string, patch: object, expectedRevision?: number): Promise<void>;
    /** 用完整 section 替换用户层。 */
    replace(ns: string, section: object, expectedRevision?: number): Promise<void>;
    /** 路径寻址写入，不需要复述已脱敏的密钥。 */
    mutate(ns: string, ops: readonly DasepSettingsPathOp[], expectedRevision?: number): Promise<void>;
}
/** DSH 凭证服务（ctx.credentials）的最小面。 */
export interface DshCredentialService {
    /** 存一个凭证引用（引用名即环境变量风格的标识符）。 */
    set(ref: string, value: string): Promise<void>;
    /** 移除一个凭证引用；不存在时是空操作。 */
    unset(ref: string): Promise<void>;
}
//# sourceMappingURL=dsh-host.types.d.ts.map