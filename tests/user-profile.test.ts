/**
 * 用户画像与偏好读写测试（~/.dasep/storage/USER.md）。
 *
 * 守的是四条容易悄悄坏掉的性质：
 *   1. **不丢内容**——用户手写的自定义分节要原样往返；
 *   2. **上限可配**——默认 1375，app.json 的 `userProfile.maxChars` 能覆盖；
 *   3. **不静默丢数据**——超限默认抛错，只有显式 `truncate` 才裁；
 *   4. **截断只影响喂模型的那一份**——磁盘上的 USER.md 必须保持完整。
 */

import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
    DEFAULT_USER_PROFILE_MAX_CHARS,
    USER_PROFILE_FILENAME,
    UserProfileTooLargeError,
    emptyUserProfile,
    normalizeUserProfileConfig,
    type ConfigValue,
    type IConfigService,
} from 'dasep-common'
import {
    countChars,
    createUserProfileStore,
    parseUserProfile,
    renderUserProfile,
} from 'dasep-storage'

/** 每次用独立临时目录，避免测试间互相污染 */
function tempDir(): string {
    return mkdtempSync(join(tmpdir(), 'dasep-user-'))
}

/** 只实现 readGlobal 的假配置服务——画像层只从全局配置读，不需要写 */
function fakeConfig(userProfile?: ConfigValue): IConfigService {
    return {
        async readGlobal() {
            return (userProfile === undefined ? {} : { userProfile }) as never
        },
    } as unknown as IConfigService
}

describe('用户画像：编解码往返', () => {
    it('空文件读到空画像，不抛错', async () => {
        const dir = tempDir()
        const store = createUserProfileStore({ storageDir: dir })
        assert.deepEqual(await store.read(), emptyUserProfile())
        assert.equal(await store.readRaw(), '')
    })

    it('写入后能原样读回', async () => {
        const dir = tempDir()
        const store = createUserProfileStore({ storageDir: dir })
        await store.write({
            profile: { 称呼: '小龙', 职业: '技术内容创作者' },
            preferences: { 语言: '简体中文', 主题: 'dark' },
            notes: '喜欢先给结论',
        })
        const p = await store.read()
        assert.equal(p.profile.称呼, '小龙')
        assert.equal(p.preferences.主题, 'dark')
        assert.equal(p.notes, '喜欢先给结论')
    })

    it('用户手写的自定义分节不丢（往返保持）', async () => {
        const dir = tempDir()
        const store = createUserProfileStore({ storageDir: dir })
        await store.write({ extraSections: { 项目背景: '- 这是我自己加的一段\n- 不该被吞掉' } })
        const p = await store.read()
        assert.equal(p.extraSections.项目背景, '- 这是我自己加的一段\n- 不该被吞掉')
        // 再写一次也不该把自定义分节冲掉
        await store.write({ profile: { 称呼: '小龙' } })
        assert.equal((await store.read()).extraSections.项目背景, '- 这是我自己加的一段\n- 不该被吞掉')
    })

    it('render → parse 稳定（读改写几轮不漂移）', () => {
        const p = {
            profile: { 称呼: '小龙' },
            preferences: { 语言: '简体中文' },
            notes: '一段备注',
            extraSections: { 自定义: '正文' },
        }
        assert.deepEqual(parseUserProfile(renderUserProfile(p)), p)
    })
})

describe('用户画像：局部更新', () => {
    it('patch 只动提到的键，其余保留', async () => {
        const dir = tempDir()
        const store = createUserProfileStore({ storageDir: dir })
        await store.write({ preferences: { 语言: '简体中文', 主题: 'dark' } })
        await store.write({ preferences: { 主题: 'light' } })
        const p = await store.read()
        assert.equal(p.preferences.主题, 'light')
        assert.equal(p.preferences.语言, '简体中文')
    })

    it('值为 null 即删除该键', async () => {
        const dir = tempDir()
        const store = createUserProfileStore({ storageDir: dir })
        await store.write({ preferences: { 语言: '简体中文', 主题: 'dark' } })
        await store.write({ preferences: { 主题: null } })
        const p = await store.read()
        assert.equal('主题' in p.preferences, false)
        assert.equal(p.preferences.语言, '简体中文')
    })
})

describe('用户画像：1375 字符上限', () => {
    it('默认值就是 1375', () => {
        assert.equal(DEFAULT_USER_PROFILE_MAX_CHARS, 1375)
        assert.equal(normalizeUserProfileConfig(undefined).maxChars, 1375)
    })

    it('app.json 的 userProfile.maxChars 能覆盖默认值', async () => {
        const dir = tempDir()
        const store = createUserProfileStore({
            storageDir: dir,
            configService: fakeConfig({ maxChars: 300 }),
        })
        assert.equal(await store.resolveMaxChars(), 300)
    })

    it('上限写坏（负数 / 字符串 / 0）回落默认，不抛错', () => {
        assert.equal(normalizeUserProfileConfig({ maxChars: -1 }).maxChars, 1375)
        assert.equal(normalizeUserProfileConfig({ maxChars: 0 }).maxChars, 1375)
        assert.equal(normalizeUserProfileConfig({ maxChars: 'abc' }).maxChars, 1375)
        assert.equal(normalizeUserProfileConfig(null).maxChars, 1375)
    })

    it('超限默认抛错，绝不静默截断', async () => {
        const dir = tempDir()
        const store = createUserProfileStore({ storageDir: dir, maxChars: 100 })
        await assert.rejects(
            () => store.write({ notes: 'x'.repeat(500) }),
            UserProfileTooLargeError,
        )
        // 抛错后文件不该被写坏（要么不存在，要么还是上一次的完整内容）
        assert.equal(existsSync(join(dir, USER_PROFILE_FILENAME)), false)
    })

    it('显式 truncate 才裁，且结果不超过上限', async () => {
        const dir = tempDir()
        const store = createUserProfileStore({ storageDir: dir, maxChars: 100 })
        const r = await store.write({ notes: 'x'.repeat(500) }, { truncate: true })
        assert.equal(r.truncated, true)
        assert.equal(countChars(await store.readRaw()) <= 100, true)
    })

    it('render 截断只影响返回的那一份，磁盘文件保持完整', async () => {
        const dir = tempDir()
        const store = createUserProfileStore({ storageDir: dir, maxChars: 200 })
        // 先用大上限写进去，再把上限调低来读
        await store.write({ notes: 'y'.repeat(800) }, { maxChars: 5000 })
        const full = await store.readRaw()
        const out = await store.render()
        assert.equal(out.truncated, true)
        assert.equal(countChars(out.text) <= 200, true)
        // 磁盘上仍是完整的
        assert.equal(await store.readRaw(), full)
    })

    it('按 Unicode 码点计数，emoji 不会算成两个', () => {
        assert.equal(countChars('👨‍👩‍👧'), 5) // 3 个 emoji + 2 个 ZWJ
        assert.equal(countChars('abc'), 3)
    })
})

describe('用户画像：落点', () => {
    it('文件落在 storageDir/USER.md', async () => {
        const dir = tempDir()
        const store = createUserProfileStore({ storageDir: dir })
        assert.equal(store.filePath, join(dir, USER_PROFILE_FILENAME))
        await store.write({ profile: { 称呼: '小龙' } })
        const raw = readFileSync(store.filePath, 'utf8')
        assert.match(raw, /^# 用户画像/)
        assert.match(raw, /## 画像/)
    })

    it('空画像不写空标题（样板文字不占字符预算）', async () => {
        assert.equal(renderUserProfile(emptyUserProfile()), '')
    })
})

describe('用户画像：renderSync（提示词注入用同步读）', () => {
    it('空文件返回空文本（段自动消失的判据）', () => {
        const store = createUserProfileStore({ storageDir: tempDir() })
        const t = store.renderSync()
        assert.equal(t.text, '')
        assert.equal(t.chars, 0)
        assert.equal(t.truncated, false)
    })

    it('同步返回 USER.md 全文，不落盘', async () => {
        const dir = tempDir()
        const store = createUserProfileStore({ storageDir: dir })
        const body = '# 用户画像\n\n## 画像\n- 称呼: 小龙\n\n## 偏好\n- 语言: 简体中文'
        await store.write({ profile: { 称呼: '小龙' }, preferences: { 语言: '简体中文' } })
        const t = store.renderSync()
        assert.equal(t.text.trim(), body.trim())
        assert.equal(t.truncated, false)
        // 磁盘完整
        assert.equal(await store.readRaw(), t.text)
    })

    it('按 maxChars 截断并标记', async () => {
        const store = createUserProfileStore({ storageDir: tempDir() })
        await store.write({ profile: { 称呼: '小龙' }, preferences: { 语言: '简体中文' } })
        const t = store.renderSync({ maxChars: 10 })
        assert.equal(t.truncated, true)
        assert.equal(countChars(t.text) <= 10, true)
        assert.match(t.text, /已按上限截断/)
    })

    it('构造期显式 maxChars 优先于默认', async () => {
        const store = createUserProfileStore({ storageDir: tempDir(), maxChars: 20 })
        // write 用大上限保留磁盘完整内容；renderSync 走构造期 fixedMaxChars=20 → 截断
        await store.write({ preferences: { 语言: '简体中文' } }, { truncate: true, maxChars: 100 })
        const t = store.renderSync()
        assert.equal(t.truncated, true)
        assert.equal(countChars(t.text) <= 20, true)
        // 磁盘未被 renderSync 截断（写入时已用 100 上限落盘）
        assert.equal(await store.readRaw().then(r => countChars(r) > 20), true)
    })
})
