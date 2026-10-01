/**
 * 用户画像与偏好契约（dasep-common / types）
 *
 * 落点：`~/.dasep/storage/USER.md`（markdown，**用户可手改**）。
 * 长度上限默认 1375 字符，可在 `~/.dasep/config/app.json` 的
 * `userProfile.maxChars` 覆盖。
 *
 * ## 为什么单独一份文件，而不是塞进 app.json
 *
 * 与配置体系的分工（config.zh.md）：
 *   - `app.json` / `config/plugins/*.json` 是**程序参数**：json、机器读、
 *     值域有限（enum / number / boolean），人改的是开关不是句子。
 *   - `USER.md` 是**用户自己的话**：自然语言、无 schema，机器只做搬运
 *     （塞进 system prompt 给模型看）。
 *
 * 把画像塞进 app.json 会让用户在 JSON 里写长句（转义、逗号、引号全是坑），
 * 把开关塞进 USER.md 又会让程序去解析自然语言。两者不合并。
 *
 * ## 为什么是 markdown 且允许手改
 *
 * 画像这类内容「用户自己写」比「设置页表单填」准确得多，且需要随时微调一句。
 * 因此格式必须**人可读、可手改、改完不丢**：解析器把识别不了的分节原样保留
 * （见 {@link DasepUserProfile.extraSections}），写回时不吞掉用户手写的任何一段。
 */

import type { ConfigValue } from '../config/config.types.ts'

/** 画像文件名。固定大写，与 identity 类文件的惯例一致，方便用户在目录里一眼认出。 */
export const USER_PROFILE_FILENAME = 'USER.md'

/**
 * 渲染后文本的默认字符上限。
 *
 * 1375 是默认值不是推荐值：只覆盖「画像 + 偏好」这类常驻 system prompt 的
 * 体量足够，想放宽改 app.json 的 `userProfile.maxChars` 即可。
 */
export const DEFAULT_USER_PROFILE_MAX_CHARS = 1375

/** USER.md 的分节标题（写盘用；解析时按这些标题归并） */
export const USER_PROFILE_SECTIONS = {
    profile: '画像',
    preferences: '偏好',
    notes: '备注',
} as const

/** 用户画像与偏好的完整内容 */
export interface DasepUserProfile {
    /** 画像：称呼、职业、城市、时区等**稳定事实**（key → 值） */
    profile: Record<string, string>
    /** 偏好：语言、主题、沟通风格、输出长度等**可选项**（key → 值） */
    preferences: Record<string, string>
    /** 备注：自由文本，原样保留（不做 KV 解析） */
    notes: string
    /**
     * 用户手写的其它分节（分节标题 → 原文）。
     *
     * 存在意义是**不丢数据**：用户在 USER.md 里自己加了「## 项目背景」，
     * 解析器认不出这是 KV 列表，但不能把这段悄悄丢掉——原样收进来、原样写回。
     */
    extraSections: Record<string, string>
}

/** 空画像。文件不存在 / 读不出来时的回落值，也是新建文件的起点。 */
export function emptyUserProfile(): DasepUserProfile {
    return { profile: {}, preferences: {}, notes: '', extraSections: {} }
}

/**
 * 局部更新补丁。
 *
 * 值为 `null` 表示**删除该键**（不是写入空串）——这是唯一的删除通道：
 * 删偏好必须能表达，否则用户改主意后没法撤销。
 */
export interface UserProfilePatch {
    profile?: Record<string, string | null>
    preferences?: Record<string, string | null>
    /** 整段替换 notes；传 undefined 表示不动 */
    notes?: string
    /** 值为 null 表示删除该自定义分节 */
    extraSections?: Record<string, string | null>
}

/** 画像相关的可配置项（app.json 的 `userProfile` 节点） */
export interface IUserProfileConfig {
    /**
     * 启动级总开关（默认 `true`）。设 `false` 时**启动不装配**用户画像存储
     * （`ctx.dasepUserProfile` 不注入）、不注入偏好——整个用户偏好系统禁用；
     * 与 `injectPrompt` 的区别：`injectPrompt=false` 只关「注入提示词」，存储仍可用可写。
     */
    enabled: boolean
    /** 渲染后文本的总字符上限。超出即触发截断或报错，见 {@link UserProfileWriteOptions} */
    maxChars: number
    /**
     * 是否把用户偏好注入每次大模型调用的系统提示词（`dasep-prompt-inject` 消费）。
     * 关闭后偏好仍可读可写，只是不进 prompt。
     */
    injectPrompt: boolean
    /** 系统提示词段的排序位（DSH `systemPrompt.section()` 的 `order`，越小越靠前） */
    promptOrder: number
}

/** 默认画像配置。与 app.json 是「默认值 vs 生效值」的关系，不是两套参数。 */
export const DEFAULT_USER_PROFILE_CONFIG: IUserProfileConfig = {
    enabled: true,
    maxChars: DEFAULT_USER_PROFILE_MAX_CHARS,
    injectPrompt: true,
    promptOrder: 100,
}

/**
 * 归一化 app.json 的 `userProfile` 节点。
 *
 * **纯函数、绝不抛错**：配置写坏（负数、字符串、null）一律回落默认值，
 * 与 `normalizeLogConfig` 同一条口径——配置问题不得阻断启动。
 * 只有正整数才被接受，0 与负数一律回落（0 会让任何写入都超限，等于废掉功能）。
 */
export function normalizeUserProfileConfig(raw: unknown): IUserProfileConfig {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ...DEFAULT_USER_PROFILE_CONFIG }
    }
    const src = raw as Partial<Record<keyof IUserProfileConfig, ConfigValue>>
    const enabled = src.enabled
    const enabledOk = typeof enabled === 'boolean'
    const maxChars = src.maxChars
    const maxCharsOk =
        typeof maxChars === 'number' && Number.isInteger(maxChars) && maxChars > 0 && maxChars <= 100_000
    const injectPrompt = src.injectPrompt
    const injectOk = typeof injectPrompt === 'boolean'
    const promptOrder = src.promptOrder
    const orderOk = typeof promptOrder === 'number' && Number.isFinite(promptOrder)
    return {
        enabled: enabledOk ? enabled : DEFAULT_USER_PROFILE_CONFIG.enabled,
        maxChars: maxCharsOk ? maxChars : DEFAULT_USER_PROFILE_CONFIG.maxChars,
        injectPrompt: injectOk ? injectPrompt : DEFAULT_USER_PROFILE_CONFIG.injectPrompt,
        promptOrder: orderOk ? promptOrder : DEFAULT_USER_PROFILE_CONFIG.promptOrder,
    }
}

/** 渲染结果：文本 + 是否被动过刀 */
export interface UserProfileText {
    text: string
    /** 渲染文本的字符数（截断后） */
    chars: number
    /** 是否因超限被截断 */
    truncated: boolean
    /** 本次生效的上限 */
    maxChars: number
}

/** 写入选项 */
export interface UserProfileWriteOptions {
    /**
     * 超限时是否截断。
     *
     * 默认 `false` —— **超限时抛 {@link UserProfileTooLargeError}，绝不静默丢弃**。
     * 与 config.zh.md「写入路径不能静默丢数据」同一口径：写一半的画像比写不进去更糟，
     * 用户会以为存上了。
     *
     * 传 `true` 则从尾部按行裁剪，并在末尾追加截断标记。
     */
    truncate?: boolean
    /** 本次生效的字符上限。省略则用配置里的 `userProfile.maxChars`（回落 1375） */
    maxChars?: number
}

/** 写入结果 */
export interface UserProfileWriteResult {
    /** 写盘后的完整画像 */
    profile: DasepUserProfile
    chars: number
    maxChars: number
    /** 是否发生了截断（仅 {@link UserProfileWriteOptions.truncate} 为 true 时才可能为 true） */
    truncated: boolean
}

/** 用户画像存储。实现在 dasep-storage。 */
export interface IUserProfileStore {
    /**
     * 读结构化画像。文件不存在 / 损坏时返回 {@link emptyUserProfile}，
     * **不抛错**——读不到画像不该让应用起不来。
     */
    read(): Promise<DasepUserProfile>

    /** 读 USER.md 原文（不做解析、不截断）。文件不存在返回空串。 */
    readRaw(): Promise<string>

    /**
     * 合并写入：patch 里提到的键才动，其余原样保留。
     * 值为 `null` 的键被删除。等价于「改一项不影响其他项」。
     */
    write(patch: UserProfilePatch, opts?: UserProfileWriteOptions): Promise<UserProfileWriteResult>

    /** 整体替换（先清空再写）。设置页「清空重填」用这个。 */
    replace(profile: DasepUserProfile, opts?: UserProfileWriteOptions): Promise<UserProfileWriteResult>

    /**
     * 取注入 prompt 用的文本。
     *
     * 与 {@link readRaw} 的区别：这里会按上限截断，且**不落盘**——
     * 截断只影响喂给模型的那一份，磁盘上的 USER.md 永远是完整的。
     */
    render(opts?: { maxChars?: number }): Promise<UserProfileText>

    /**
     * `render` 的**同步**版本——DSH `system-prompt/assemble` 的 `section.text` 是
     * 同步函数（每次组装时同步求值），注入用户偏好走它。
     *
     * 上限取 `opts.maxChars`，其次构造时显式指定的 `maxChars`，最后默认 1375；
     * **不读 app.json**（异步路径 `render` 才读配置）。同步读 USER.md（本地小文件），
     * 空画像返回空文本。
     */
    renderSync(opts?: { maxChars?: number }): UserProfileText

    /** 当前生效的字符上限（读自 app.json，回落 1375） */
    resolveMaxChars(): Promise<number>

    /** USER.md 的绝对路径（给设置页「在文件管理器中显示」用） */
    readonly filePath: string
}

/**
 * 画像体积超限。
 *
 * 只在 {@link UserProfileWriteOptions.truncate} 为 false（默认）时抛出：
 * 与其静默丢掉用户后半段画像，不如让他知道该删点什么。
 */
export class UserProfileTooLargeError extends Error {
    /** 实际字符数 */
    readonly chars: number
    /** 上限 */
    readonly maxChars: number

    constructor(chars: number, maxChars: number) {
        super(
            `用户画像 ${chars} 字符，超出上限 ${maxChars}。删掉一些内容再保存，` +
            `或调大 ~/.dasep/config/app.json 的 userProfile.maxChars。`,
        )
        this.name = 'UserProfileTooLargeError'
        this.chars = chars
        this.maxChars = maxChars
    }
}
