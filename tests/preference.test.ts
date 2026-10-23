/**
 * 个人偏好读写测试（~/.dasep/storage/PREFERENCE.md）。
 *
 * 守的是四条容易悄悄坏掉的性质：
 *   1. **每行一条、不丢内容**——非空行一律作为一条偏好往返；
 *   2. **上限可配**——默认 1375，app.json 的 `preference.maxChars` 能覆盖；
 *   3. **不静默丢数据**——超限默认抛错，只有显式 `truncate` 才裁；
 *   4. **渲染只影响喂模型的那一份**——注入去换行 + 截断，磁盘 PREFERENCE.md 保持完整。
 */

import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
    DEFAULT_PREFERENCE_MAX_CHARS,
    PREFERENCE_FILENAME,
    PreferenceTooLargeError,
    emptyPreference,
    normalizePreferenceConfig,
    type ConfigValue,
    type IConfigService,
} from '@dasep-ai/common'
import {
    countChars,
    createPreferenceStore,
    parsePreference,
    renderPreference,
} from '@dasep-ai/storage'

/** 每次用独立临时目录，避免测试间互相污染 */
function tempDir(): string {
    return mkdtempSync(join(tmpdir(), 'dasep-pref-'))
}

/** 只实现 readGlobal 的假配置服务——偏好层只从全局配置读，不需要写 */
function fakeConfig(preference?: ConfigValue): IConfigService {
    return {
        async readGlobal() {
            return (preference === undefined ? {} : { preference }) as never
        },
    } as unknown as IConfigService
}

describe('个人偏好：编解码往返', () => {
    it('空文件读到空偏好，不抛错', async () => {
        const dir = tempDir()
        const store = createPreferenceStore({ storageDir: dir })
        assert.deepEqual(await store.read(), emptyPreference())
        assert.equal(await store.readRaw(), '')
    })

    it('add 后能原样读回，文件每行一条、无标题', async () => {
        const dir = tempDir()
        const store = createPreferenceStore({ storageDir: dir })
        await store.add('以后用中文回答')
        await store.add('先给结论再解释')
        const p = await store.read()
        assert.deepEqual(p, ['以后用中文回答', '先给结论再解释'])
        const raw = await store.readRaw()
        assert.equal(raw, '以后用中文回答\n先给结论再解释\n')
        assert.doesNotMatch(raw, /^# /)
        assert.doesNotMatch(raw, /## /)
    })

    it('add 去重：同一行不重复追加', async () => {
        const dir = tempDir()
        const store = createPreferenceStore({ storageDir: dir })
        await store.add('以后用中文回答')
        await store.add('以后用中文回答')
        assert.deepEqual(await store.read(), ['以后用中文回答'])
    })

    it('remove 删除指定行，不存在则无操作', async () => {
        const dir = tempDir()
        const store = createPreferenceStore({ storageDir: dir })
        await store.add('以后用中文回答')
        await store.add('先给结论再解释')
        await store.remove('以后用中文回答')
        assert.deepEqual(await store.read(), ['先给结论再解释'])
        // 删除不存在的行不报错
        await store.remove('不存在的偏好')
    })

    it('replace 整体替换', async () => {
        const dir = tempDir()
        const store = createPreferenceStore({ storageDir: dir })
        await store.add('旧偏好')
        await store.replace(['新偏好一', '新偏好二'])
        assert.deepEqual(await store.read(), ['新偏好一', '新偏好二'])
    })

    it('parse → render 稳定（读改写几轮不漂移）', () => {
        assert.equal(renderPreference(['以后用中文回答', '先给结论再解释']), '以后用中文回答\n先给结论再解释\n')
        assert.deepEqual(parsePreference(renderPreference(['以后用中文回答', '先给结论再解释'])), [
            '以后用中文回答',
            '先给结论再解释',
        ])
    })
})

describe('个人偏好：渲染去换行', () => {
    it('render 把多行连接成一段（去换行，空格分隔）', async () => {
        const dir = tempDir()
        const store = createPreferenceStore({ storageDir: dir })
        await store.add('以后用中文回答')
        await store.add('先给结论再解释')
        const t = await store.render()
        assert.equal(t.text, '以后用中文回答 先给结论再解释')
        assert.equal(t.text.includes('\n'), false)
    })

    it('renderSync 空文件返回空文本（段自动消失的判据）', () => {
        const store = createPreferenceStore({ storageDir: tempDir() })
        const t = store.renderSync()
        assert.equal(t.text, '')
        assert.equal(t.chars, 0)
        assert.equal(t.truncated, false)
    })
})

describe('个人偏好：1375 字符上限', () => {
    it('默认值就是 1375', () => {
        assert.equal(DEFAULT_PREFERENCE_MAX_CHARS, 1375)
        assert.equal(normalizePreferenceConfig(undefined).maxChars, 1375)
    })

    it('app.json 的 preference.maxChars 能覆盖默认值', async () => {
        const dir = tempDir()
        const store = createPreferenceStore({
            storageDir: dir,
            configService: fakeConfig({ maxChars: 300 }),
        })
        assert.equal(await store.resolveMaxChars(), 300)
    })

    it('上限写坏（负数 / 字符串 / 0）回落默认，不抛错', () => {
        assert.equal(normalizePreferenceConfig({ maxChars: -1 }).maxChars, 1375)
        assert.equal(normalizePreferenceConfig({ maxChars: 0 }).maxChars, 1375)
        assert.equal(normalizePreferenceConfig({ maxChars: 'abc' }).maxChars, 1375)
        assert.equal(normalizePreferenceConfig(null).maxChars, 1375)
    })

    it('超限默认抛错，绝不静默截断', async () => {
        const dir = tempDir()
        const store = createPreferenceStore({ storageDir: dir, maxChars: 100 })
        await assert.rejects(
            () => store.add('x'.repeat(500)),
            PreferenceTooLargeError,
        )
        // 抛错后文件不该被写坏（要么不存在，要么还是上一次的完整内容）
        assert.equal(existsSync(join(dir, PREFERENCE_FILENAME)), false)
    })

    it('显式 truncate 才裁，且结果不超过上限', async () => {
        const dir = tempDir()
        const store = createPreferenceStore({ storageDir: dir, maxChars: 100 })
        const r = await store.replace(['x'.repeat(500)], { truncate: true })
        assert.equal(r.truncated, true)
        assert.equal(countChars(await store.readRaw()) <= 100, true)
    })

    it('render 截断只影响返回的那一份，磁盘文件保持完整', async () => {
        const dir = tempDir()
        const store = createPreferenceStore({ storageDir: dir, maxChars: 200 })
        // 先用大上限写进去，再把上限调低来读
        await store.add('y'.repeat(800), { maxChars: 5000 })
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

describe('个人偏好：落点', () => {
    it('文件落在 storageDir/PREFERENCE.md', async () => {
        const dir = tempDir()
        const store = createPreferenceStore({ storageDir: dir })
        assert.equal(store.filePath, join(dir, PREFERENCE_FILENAME))
        await store.add('以后用中文回答')
        const raw = readFileSync(store.filePath, 'utf8')
        assert.equal(raw, '以后用中文回答\n')
    })

    it('空偏好渲染为空串（不写空标题）', () => {
        assert.equal(renderPreference(emptyPreference()), '')
    })
})

describe('个人偏好：renderSync（提示词注入用同步读）', () => {
    it('同步返回去换行后的偏好文本，不落盘', async () => {
        const dir = tempDir()
        const store = createPreferenceStore({ storageDir: dir })
        await store.add('以后用中文回答')
        await store.add('先给结论再解释')
        const t = store.renderSync()
        assert.equal(t.text, '以后用中文回答 先给结论再解释')
        assert.equal(t.truncated, false)
    })

    it('按 maxChars 截断并标记', async () => {
        const store = createPreferenceStore({ storageDir: tempDir() })
        // 用足够长的内容，保证去标记后的正文区也有内容可裁（maxChars 需 > 标记自身长度）
        await store.add('x'.repeat(40))
        const t = store.renderSync({ maxChars: 15 })
        assert.equal(t.truncated, true)
        assert.equal(countChars(t.text) <= 15, true)
        assert.match(t.text, /已按上限截断/)
    })

    it('构造期显式 maxChars 优先于默认', async () => {
        const dir = tempDir()
        const store = createPreferenceStore({ storageDir: dir, maxChars: 20 })
        // add 用大上限保留磁盘完整内容；renderSync 走构造期 fixedMaxChars=20 → 截断
        await store.add('x'.repeat(200), { truncate: true, maxChars: 500 })
        const t = store.renderSync()
        assert.equal(t.truncated, true)
        assert.equal(countChars(t.text) <= 20, true)
        // 磁盘未被 renderSync 截断（写入时已用 500 上限落盘）
        assert.equal(await store.readRaw().then(r => countChars(r) > 20), true)
    })
})
