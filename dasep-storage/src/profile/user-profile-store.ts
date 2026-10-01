/**
 * 用户画像存储实现（dasep-storage / user）
 *
 * 落点：`~/.dasep/storage/USER.md`（目录来自 `getDbRoot()`，与业务库同处 storage）。
 *
 * ## 为什么放 storage 而不是 config
 * config 目录是**程序参数**（app.json / plugins/*.json，json、机器读）；
 * USER.md 是**用户自己的话**，属于要长期保留的用户数据，跟业务库同层更合适。
 *
 * ## 写入为什么是原子的
 * 配置模块的 `writeFileSync` 直写已被记为待修项（崩溃会写坏文件）。
 * 这里直接上 `tmp + rename`：用户的画像是要长期攒的，写坏一次等于白攒。
 * 同目录内 rename 保证同一分区，不会出现跨设备移动的半截文件。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
    DEFAULT_USER_PROFILE_MAX_CHARS,
    USER_PROFILE_FILENAME,
    emptyUserProfile,
    normalizeUserProfileConfig,
    UserProfileTooLargeError,
    type ConfigValue,
    type DasepUserProfile,
    type IConfigService,
    type IUserProfileConfig,
    type IUserProfileStore,
    type UserProfilePatch,
    type UserProfileText,
    type UserProfileWriteOptions,
    type UserProfileWriteResult,
} from 'dasep-common'
import { countChars, parseUserProfile, renderUserProfile, truncateChars } from './user-profile-md.ts'

/** 构造入参 */
export interface UserProfileStoreOptions {
    /** 存储目录。省略取 `getDbRoot()`，即 `~/.dasep/storage` */
    storageDir?: string
    /** 字符上限。给定时**优先于** configService（测试 / 插件内硬编码走这条） */
    maxChars?: number
    /**
     * 配置服务。给了才能从 app.json 的 `userProfile` 节点读上限；
     * 不给则恒用默认值 1375。
     */
    configService?: IConfigService
}

/** 截断标记。放在文本最后，让读 prompt 的模型知道后面还有内容被砍了。 */
const TRUNCATED_MARK = '\n…（已按上限截断）'

export class UserProfileStore implements IUserProfileStore {
    readonly filePath: string
    private readonly configService?: IConfigService
    private readonly fixedMaxChars?: number

    constructor(storageDir: string, opts: UserProfileStoreOptions = {}) {
        this.filePath = join(storageDir, USER_PROFILE_FILENAME)
        this.configService = opts.configService
        // 不能写成 `opts.maxChars ?? 1375`：那会把「没指定」也变成 1375，
        // 于是 resolveConfig() 永远走显式分支，app.json 的 userProfile 节点再也读不到。
        // 优先级是「显式 > 配置 > 默认」，所以这里必须保留 undefined。
        this.fixedMaxChars = opts.maxChars
    }

    /** 当前生效上限：显式指定 > app.json 的 userProfile 节点 > 默认 1375 */
    async resolveMaxChars(): Promise<number> {
        return (await this.resolveConfig()).maxChars
    }

    private async resolveConfig(): Promise<IUserProfileConfig> {
        if (typeof this.fixedMaxChars === 'number') {
            return normalizeUserProfileConfig({ maxChars: this.fixedMaxChars })
        }
        if (!this.configService) return normalizeUserProfileConfig(undefined)
        try {
            const app = await this.configService.readGlobal<{ userProfile?: ConfigValue }>()
            return normalizeUserProfileConfig(app?.userProfile)
        } catch {
            // 配置读不出来不该让画像读写失败：回落默认
            return normalizeUserProfileConfig(undefined)
        }
    }

    /**
     * 读画像。文件不存在 / 损坏一律回落空画像，不抛错——
     * 读不到画像只是少一段上下文，不该让应用起不来。
     */
    async read(): Promise<DasepUserProfile> {
        return parseUserProfile(await this.readRaw())
    }

    async readRaw(): Promise<string> {
        try {
            if (!existsSync(this.filePath)) return ''
            return readFileSync(this.filePath, 'utf8')
        } catch {
            return ''
        }
    }

    /**
     * 取喂给模型的文本（按上限截断）。
     *
     * **只影响返回的那一份，磁盘上的 USER.md 永远完整**——
     * 截断是为了省 token，不是替用户删内容。
     */
    async render(opts?: { maxChars?: number }): Promise<UserProfileText> {
        const maxChars = opts?.maxChars ?? (await this.resolveMaxChars())
        return this.renderText(await this.readRaw(), maxChars)
    }

    /**
     * `render` 的同步版本——DSH `system-prompt/assemble` 的 `section.text` 是同步
     * 求值（每次组装时现取），注入用户偏好走它。上限取显式 `maxChars`，其次构造时
     * 显式指定的 `maxChars`，最后默认 1375（**不读 app.json**，读配置走异步 `render`）。
     */
    renderSync(opts?: { maxChars?: number }): UserProfileText {
        const maxChars = opts?.maxChars ?? this.fixedMaxChars ?? DEFAULT_USER_PROFILE_MAX_CHARS
        let raw = ''
        try {
            if (existsSync(this.filePath)) raw = readFileSync(this.filePath, 'utf8')
        } catch {
            /* 读不到当空画像 */
        }
        return this.renderText(raw, maxChars)
    }

    /** 按上限截断原始文本（不落盘，只影响喂模型的那一份）。 */
    private renderText(full: string, maxChars: number): UserProfileText {
        const chars = countChars(full)
        if (chars <= maxChars) {
            return { text: full, chars, truncated: false, maxChars }
        }
        // 给标记留位置，保证最终长度不超过上限
        const room = Math.max(0, maxChars - countChars(TRUNCATED_MARK))
        const text = truncateChars(full, room) + TRUNCATED_MARK
        return { text, chars: countChars(text), truncated: true, maxChars }
    }

    async write(patch: UserProfilePatch, opts?: UserProfileWriteOptions): Promise<UserProfileWriteResult> {
        const current = await this.read()
        const merged = applyPatch(current, patch)
        return this.persist(merged, opts)
    }

    async replace(
        profile: DasepUserProfile,
        opts?: UserProfileWriteOptions,
    ): Promise<UserProfileWriteResult> {
        return this.persist(profile, opts)
    }

    /** 落盘：渲染 → 超限处理 → 原子写 */
    private async persist(
        profile: DasepUserProfile,
        opts?: UserProfileWriteOptions,
    ): Promise<UserProfileWriteResult> {
        const maxChars = opts?.maxChars ?? (await this.resolveMaxChars())
        let text = renderUserProfile(profile)
        let truncated = false

        if (countChars(text) > maxChars) {
            if (opts?.truncate !== true) {
                // 不静默丢数据：宁可写不进去，也不让用户以为存上了
                throw new UserProfileTooLargeError(countChars(text), maxChars)
            }
            text = truncateChars(text, maxChars)
            truncated = true
        }

        writeAtomic(this.filePath, text)
        return { profile: parseUserProfile(text), chars: countChars(text), maxChars, truncated }
    }
}

/**
 * 合并补丁。值为 `null` 的键被删除（这是唯一的删除通道）。
 * 定义在实现层而非契约层：它是纯数据操作，调用方不需要单独拿到它。
 */
export function applyPatch(base: DasepUserProfile, patch: UserProfilePatch): DasepUserProfile {
    const next: DasepUserProfile = {
        profile: { ...base.profile },
        preferences: { ...base.preferences },
        notes: base.notes,
        extraSections: { ...base.extraSections },
    }

    mergeKv(next.profile, patch.profile)
    mergeKv(next.preferences, patch.preferences)
    mergeKv(next.extraSections, patch.extraSections)

    if (typeof patch.notes === 'string') next.notes = patch.notes
    return next
}

function mergeKv(target: Record<string, string>, patch?: Record<string, string | null>): void {
    if (!patch) return
    for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete target[k]
        else target[k] = v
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
