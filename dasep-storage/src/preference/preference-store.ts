/**
 * 个人偏好存储实现（dasep-storage / preference）
 *
 * 落点：`~/.dasep/storage/PREFERENCE.md`（目录来自 `getDbRoot()`，与业务库同处 storage）。
 *
 * ## 为什么放 storage 而不是 config
 * config 目录是**程序参数**（app.json / plugins/*.json，json、机器读）；
 * PREFERENCE.md 是**用户自己的话**，属于要长期保留的用户数据，跟业务库同层更合适。
 *
 * ## 为什么写入是原子的
 * 配置模块的 `writeFileSync` 直写已被记为待修项（崩溃会写坏文件）。
 * 这里直接上 `tmp + rename`：用户的偏好是要长期攒的，写坏一次等于白攒。
 * 同目录内 rename 保证同一分区，不会出现跨设备移动的半截文件。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
    DEFAULT_PREFERENCE_MAX_CHARS,
    PREFERENCE_FILENAME,
    emptyPreference,
    normalizePreferenceConfig,
    PreferenceTooLargeError,
    type ConfigValue,
    type DasepPreference,
    type IConfigService,
    type IPreferenceConfig,
    type IPreferenceStore,
    type PreferenceText,
    type PreferenceWriteOptions,
    type PreferenceWriteResult,
} from '@dasep-ai/common'
import { countChars, parsePreference, renderPreference, truncateChars } from './preference-md.ts'

/** 构造入参 */
export interface PreferenceStoreOptions {
    /** 存储目录。省略取 `getDbRoot()`，即 `~/.dasep/storage` */
    storageDir?: string
    /** 字符上限。给定时**优先于** configService（测试 / 插件内硬编码走这条） */
    maxChars?: number
    /**
     * 配置服务。给了才能从 app.json 的 `preference` 节点读上限；
     * 不给则恒用默认值 1375。
     */
    configService?: IConfigService
}

/** 截断标记。放在文本最后，让读 prompt 的模型知道后面还有内容被砍了。 */
const TRUNCATED_MARK = '\n…（已按上限截断）'

export class PreferenceStore implements IPreferenceStore {
    readonly filePath: string
    private readonly configService?: IConfigService
    private readonly fixedMaxChars?: number

    constructor(storageDir: string, opts: PreferenceStoreOptions = {}) {
        this.filePath = join(storageDir, PREFERENCE_FILENAME)
        this.configService = opts.configService
        // 不能写成 `opts.maxChars ?? 1375`：那会把「没指定」也变成 1375，
        // 于是 resolveConfig() 永远走显式分支，app.json 的 preference 节点再也读不到。
        // 优先级是「显式 > 配置 > 默认」，所以这里必须保留 undefined。
        this.fixedMaxChars = opts.maxChars
    }

    /** 当前生效上限：显式指定 > app.json 的 preference 节点 > 默认 1375 */
    async resolveMaxChars(): Promise<number> {
        return (await this.resolveConfig()).maxChars
    }

    private async resolveConfig(): Promise<IPreferenceConfig> {
        if (typeof this.fixedMaxChars === 'number') {
            return normalizePreferenceConfig({ maxChars: this.fixedMaxChars })
        }
        if (!this.configService) return normalizePreferenceConfig(undefined)
        try {
            const app = await this.configService.readGlobal<{ preference?: ConfigValue }>()
            return normalizePreferenceConfig(app?.preference)
        } catch {
            // 配置读不出来不该让偏好读写失败：回落默认
            return normalizePreferenceConfig(undefined)
        }
    }

    /**
     * 读全部偏好行。文件不存在 / 损坏一律回落空数组，不抛错——
     * 读不到偏好只是少一段上下文，不该让应用起不来。
     */
    async read(): Promise<DasepPreference> {
        return parsePreference(await this.readRaw())
    }

    async readRaw(): Promise<string> {
        try {
            if (!existsSync(this.filePath)) return ''
            return readFileSync(this.filePath, 'utf8')
        } catch {
            return ''
        }
    }

    /** 追加一条偏好。行 trim 后已存在则不重复追加（去重）。 */
    async add(line: string, opts?: PreferenceWriteOptions): Promise<PreferenceWriteResult> {
        const lines = await this.read()
        const t = line.trim()
        if (t !== '' && !lines.includes(t)) lines.push(t)
        return this.persist(lines, opts)
    }

    /** 删除指定偏好行（精确匹配整行，trim 后比较）。不存在则无操作。 */
    async remove(line: string, opts?: PreferenceWriteOptions): Promise<PreferenceWriteResult> {
        const lines = await this.read()
        const t = line.trim()
        return this.persist(lines.filter(x => x !== t), opts)
    }

    /** 整体替换偏好行（先清空再写）。设置页「清空重填」用这个。 */
    async replace(lines: DasepPreference, opts?: PreferenceWriteOptions): Promise<PreferenceWriteResult> {
        return this.persist(lines, opts)
    }

    /**
     * 取喂给模型的文本：把偏好行连接成**一段**（去换行），再按上限截断。
     *
     * **只影响返回的那一份，磁盘上的 PREFERENCE.md 永远完整**——
     * 截断与去换行都是为了省 token / 适配 prompt，不是替用户删内容。
     */
    async render(opts?: { maxChars?: number }): Promise<PreferenceText> {
        const maxChars = opts?.maxChars ?? (await this.resolveMaxChars())
        return this.renderText(await this.readRaw(), maxChars)
    }

    /**
     * `render` 的同步版本——DSH `system-prompt/assemble` 的 `section.text` 是同步
     * 求值（每次组装时现取），注入偏好走它。上限取显式 `maxChars`，其次构造时
     * 显式指定的 `maxChars`，最后默认 1375（**不读 app.json**，读配置走异步 `render`）。
     */
    renderSync(opts?: { maxChars?: number }): PreferenceText {
        const maxChars = opts?.maxChars ?? this.fixedMaxChars ?? DEFAULT_PREFERENCE_MAX_CHARS
        let raw = ''
        try {
            if (existsSync(this.filePath)) raw = readFileSync(this.filePath, 'utf8')
        } catch {
            /* 读不到当空偏好 */
        }
        return this.renderText(raw, maxChars)
    }

    /**
     * 把 PREFERENCE.md 原文转成注入文本：解析出行 → 用空格连接（**去掉换行**）→
     * 按上限截断。截断不落盘，只影响喂模型的那一份。
     */
    private renderText(full: string, maxChars: number): PreferenceText {
        const lines = parsePreference(full)
        const joined = lines.join(' ')
        const chars = countChars(joined)
        if (chars <= maxChars) {
            return { text: joined, chars, truncated: false, maxChars }
        }
        // 给标记留位置，保证最终长度不超过上限
        const room = Math.max(0, maxChars - countChars(TRUNCATED_MARK))
        const text = truncateChars(joined, room) + TRUNCATED_MARK
        return { text, chars: countChars(text), truncated: true, maxChars }
    }

    /** 落盘：渲染 → 超限处理 → 原子写 */
    private async persist(
        preference: DasepPreference,
        opts?: PreferenceWriteOptions,
    ): Promise<PreferenceWriteResult> {
        const maxChars = opts?.maxChars ?? (await this.resolveMaxChars())
        let text = renderPreference(preference)
        let truncated = false

        if (countChars(text) > maxChars) {
            if (opts?.truncate !== true) {
                // 不静默丢数据：宁可写不进去，也不让用户以为存上了
                throw new PreferenceTooLargeError(countChars(text), maxChars)
            }
            text = truncateChars(text, maxChars)
            truncated = true
        }

        writeAtomic(this.filePath, text)
        return { preference: parsePreference(text), chars: countChars(text), maxChars, truncated }
    }
}

/**
 * 原子写：同目录写 tmp 再 rename。
 *
 * 中途任何一步失败都尽量清掉 tmp，不留垃圾文件；
 * 但 rename 之后的失败无法回滚——那一步本身是原子的，要么全成要么全不成。
 */
function writeAtomic(target: string, content: string): void {
    mkdirSync(dirnameOf(target), { recursive: true })
    const tmp = `${target}.${randomUUID()}.tmp`
    try {
        writeFileSync(tmp, content, 'utf8')
        renameSync(tmp, target)
    } catch (err) {
        try {
            if (existsSync(tmp)) unlinkSync(tmp)
        } catch {
            /* 清不掉就算了，别让清理失败盖掉原始错误 */
        }
        throw err
    }
}

function dirnameOf(p: string): string {
    const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
    return i <= 0 ? '.' : p.slice(0, i)
}
