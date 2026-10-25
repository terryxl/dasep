/**
 * 个人偏好契约（dasep-common / types）
 *
 * 落点：`~/.dasep/storage/PREFERENCE.md`（**每行一条普通文本**，无标题、无分节）。
 * 长度上限默认 1375 字符，可在 `~/.dasep/config/app.json` 的 `preference.maxChars` 覆盖。
 *
 * ## 为什么单独一份文件，而不是塞进 app.json
 *
 * 与配置体系的分工（config.zh.md）：
 *   - `app.json` / `config/plugins/*.json` 是**程序参数**：json、机器读、
 *     值域有限（enum / number / boolean），人改的是开关不是句子。
 *   - `PREFERENCE.md` 是**用户自己的话**：自然语言、无 schema，机器只做搬运
 *     （塞进 system prompt 给模型看）。
 *
 * ## 为什么是「一行一条普通文本」而不是分节 KV
 *
 * 偏好本质是**一句句用户自己的话**（"以后用中文回答"、"先给结论再解释"），
 * 不需要「画像 / 偏好 / 备注」的标题层级，也不该强制 `key: value`。
 * 因此存储就是**每行一条纯文本**，注入提示词时把行连接成一段（去换行）。
 */

import type { ConfigValue } from '../config/config.types.ts'

/** 偏好文件名。固定大写，与 identity 类文件的惯例一致，方便用户在目录里一眼认出。 */
export const PREFERENCE_FILENAME = 'PREFERENCE.md'

/**
 * 渲染后文本的默认字符上限。
 *
 * 1375 是默认值不是推荐值：只覆盖「个人偏好」这类常驻 system prompt 的
 * 体量足够，想放宽改 app.json 的 `preference.maxChars` 即可。
 */
export const DEFAULT_PREFERENCE_MAX_CHARS = 1375

/** 个人偏好的完整内容：**每行一条偏好**（普通文本，无标题）。 */
export type DasepPreference = string[]

/** 空偏好。文件不存在 / 读不出来时的回落值，也是新建文件的起点。 */
export function emptyPreference(): DasepPreference {
    return []
}

/** 偏好相关的可配置项（app.json 的 `preference` 节点） */
export interface IPreferenceConfig {
    /**
     * 启动级总开关（默认 `false`——偏好系统默认关闭，用户设置页显式开启后生效）。
     * 设 `true` 时装配偏好存储（`ctx.dasepPreference`）并注入偏好；
     * 与 `injectPrompt` 的区别：`injectPrompt=false` 只关「自动收集」，注入仍受 `enabled` 控制。
     */
    enabled: boolean
    /** 渲染后文本的总字符上限。超出即触发截断或报错，见 {@link PreferenceWriteOptions} */
    maxChars: number
    /**
     * 是否自动收集偏好（`dasep-preference-collector` 消费）。
     * 关闭后已存偏好仍正常注入（受 `enabled` 控制），只是不自动提取。
     */
    injectPrompt: boolean
    /** 系统提示词段的排序位（DSH `systemPrompt.section()` 的 `order`，越小越靠前） */
    promptOrder: number
}

/** 默认偏好配置。与 app.json 是「默认值 vs 生效值」的关系，不是两套参数。 */
export const DEFAULT_PREFERENCE_CONFIG: IPreferenceConfig = {
    enabled: false,
    maxChars: DEFAULT_PREFERENCE_MAX_CHARS,
    injectPrompt: false,
    promptOrder: 100,
}

/**
 * 归一化 app.json 的 `preference` 节点。
 *
 * **纯函数、绝不抛错**：配置写坏（负数、字符串、null）一律回落默认值，
 * 与 `normalizeLogConfig` 同一条口径——配置问题不得阻断启动。
 * 只有正整数才被接受，0 与负数一律回落（0 会让任何写入都超限，等于废掉功能）。
 */
export function normalizePreferenceConfig(raw: unknown): IPreferenceConfig {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ...DEFAULT_PREFERENCE_CONFIG }
    }
    const src = raw as Partial<Record<keyof IPreferenceConfig, ConfigValue>>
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
        enabled: enabledOk ? enabled : DEFAULT_PREFERENCE_CONFIG.enabled,
        maxChars: maxCharsOk ? maxChars : DEFAULT_PREFERENCE_CONFIG.maxChars,
        injectPrompt: injectOk ? injectPrompt : DEFAULT_PREFERENCE_CONFIG.injectPrompt,
        promptOrder: orderOk ? promptOrder : DEFAULT_PREFERENCE_CONFIG.promptOrder,
    }
}

/** 渲染结果：文本 + 是否被动过刀 */
export interface PreferenceText {
    text: string
    /** 渲染文本的字符数（截断后） */
    chars: number
    /** 是否因超限被截断 */
    truncated: boolean
    /** 本次生效的上限 */
    maxChars: number
}

/** 写入选项 */
export interface PreferenceWriteOptions {
    /**
     * 超限时是否截断。
     *
     * 默认 `false` —— **超限时抛 {@link PreferenceTooLargeError}，绝不静默丢弃**。
     * 与 config.zh.md「写入路径不能静默丢数据」同一口径：写一半的偏好比写不进去更糟。
     *
     * 传 `true` 则从尾部按字符裁剪，并在末尾追加截断标记。
     */
    truncate?: boolean
    /** 本次生效的字符上限。省略则用配置里的 `preference.maxChars`（回落 1375） */
    maxChars?: number
}

/** 写入结果 */
export interface PreferenceWriteResult {
    /** 写盘后的完整偏好 */
    preference: DasepPreference
    chars: number
    maxChars: number
    /** 是否发生了截断（仅 {@link PreferenceWriteOptions.truncate} 为 true 时才可能为 true） */
    truncated: boolean
}

/** 个人偏好存储。实现在 dasep-storage。 */
export interface IPreferenceStore {
    /**
     * 读全部偏好行。文件不存在 / 损坏时返回 {@link emptyPreference}，
     * **不抛错**——读不到偏好不该让应用起不来。
     */
    read(): Promise<DasepPreference>

    /** 读 PREFERENCE.md 原文（不做解析、不截断）。文件不存在返回空串。 */
    readRaw(): Promise<string>

    /**
     * 追加一条偏好。若该行已存在则不重复追加（去重），返回写盘结果。
     * 设置页「我的偏好」编辑保存与自动收集（preference-collector）走这里。
     */
    add(line: string, opts?: PreferenceWriteOptions): Promise<PreferenceWriteResult>

    /** 删除指定偏好行（精确匹配整行）。不存在则无操作。 */
    remove(line: string, opts?: PreferenceWriteOptions): Promise<PreferenceWriteResult>

    /** 整体替换偏好行（先清空再写）。设置页「清空重填」用这个。 */
    replace(lines: DasepPreference, opts?: PreferenceWriteOptions): Promise<PreferenceWriteResult>

    /**
     * 取注入 prompt 用的文本：把偏好行连接成**一段**（去换行），再按上限截断。
     *
     * 与 {@link readRaw} 的区别：这里**不落盘**——截断只影响喂给模型的那一份，
     * 磁盘上的 PREFERENCE.md 永远是完整的。
     */
    render(opts?: { maxChars?: number }): Promise<PreferenceText>

    /**
     * `render` 的**同步**版本——DSH `system-prompt/assemble` 的 `section.text` 是
     * 同步函数（每次组装时同步求值），注入偏好走它。
     *
     * 上限取 `opts.maxChars`，其次构造时显式指定的 `maxChars`，最后默认 1375；
     * **不读 app.json**（异步路径 `render` 才读配置）。同步读 PREFERENCE.md（本地小文件），
     * 空偏好返回空文本。
     */
    renderSync(opts?: { maxChars?: number }): PreferenceText

    /** 当前生效的字符上限（读自 app.json，回落 1375） */
    resolveMaxChars(): Promise<number>

    /** PREFERENCE.md 的绝对路径（给设置页「在文件管理器中显示」用） */
    readonly filePath: string
}

/**
 * 偏好体积超限。
 *
 * 只在 {@link PreferenceWriteOptions.truncate} 为 false（默认）时抛出：
 * 与其静默丢掉用户后半段偏好，不如让他知道该删点什么。
 */
export class PreferenceTooLargeError extends Error {
    /** 实际字符数 */
    readonly chars: number
    /** 上限 */
    readonly maxChars: number

    constructor(chars: number, maxChars: number) {
        super(
            `个人偏好 ${chars} 字符，超出上限 ${maxChars}。删掉一些内容再保存，` +
            `或调大 ~/.dasep/config/app.json 的 preference.maxChars。`,
        )
        this.name = 'PreferenceTooLargeError'
        this.chars = chars
        this.maxChars = maxChars
    }
}
