/**
 * 配置体系测试（config.zh.md）
 *
 * 跑法：pnpm test:config
 *
 * 用 node:test + node:assert，零测试依赖（Node ≥ 22 原生剥离类型）。
 * 前置：pnpm build:common && pnpm build:storage（脚本里已串好）。
 *
 * 覆盖重点：
 *   1. 稀疏合并：cordis.yml 的 schema 默认值（基线）+ config/plugins/{id}.json（覆盖）
 *   2. 未知 key / 类型不符 / enum 越界 → 剔除并记入 rejected，不静默接受
 *   3. 删除语义：patch 里 undefined = 删键回落默认；null 是**类型错误**而非删除
 *   4. app.json 系统只读（无 writeGlobal）；插件覆盖文件可增量写
 *   5. schema 未注册时拒绝写入；注册表是实例级的
 *   6. 损坏 JSON / 缺文件降级，不阻断启动
 *   7b. 插件自助句柄 forPlugin：get / set / reset
 *   7c. ensureConfigFiles 首次 seed app.json，且不覆盖用户已改的值
 */

import { describe, it, after } from 'node:test'
import * as dasepCommon from '@dasep-ai/common'
import { configureRoots, mergePluginConfig, normalizeLogConfig, validatePatch, type IConfigFieldSchema, type IPluginConfigSchema } from '@dasep-ai/common'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as dasepStorage from '@dasep-ai/storage'
import { JsonConfigStore, JsonConfigStoreAdapter, FileConfigService } from '@dasep-ai/storage'

// ── 测试脚手架 ────────────────────────────────────────────────

const roots: string[] = []

function mkRoot(): string {
    const r = mkdtempSync(join(tmpdir(), 'dasep-cfg-test-'))
    roots.push(r)
    return r
}

after(() => {
    for (const r of roots) {
        try {
            rmSync(r, { recursive: true, force: true })
        } catch {
            /* 临时目录清理失败不影响结论 */
        }
    }
})

/** 简写一个字段声明 */
function f(type: IConfigFieldSchema['type'], def: IConfigFieldSchema['default'], enumVals?: IConfigFieldSchema['enum']): IConfigFieldSchema {
    return enumVals ? { type, default: def, enum: enumVals } : { type, default: def }
}

/** 常用 schema：对应 dasep-janitor 的 cordis.yml config 段 */
const JANITOR: IPluginConfigSchema = {
    cache_limit_mb: f('number', 4096),
    enabled: f('boolean', true),
    log_retention_days: f('number', 30),
    mode: f('string', 'balanced', ['balanced', 'aggressive', 'manual']),
}

const defaultsOf = (s: IPluginConfigSchema) =>
    Object.fromEntries(Object.entries(s).map(([k, v]) => [k, v.default]))

/** JANITOR 对应的生效配置形状，供 forPlugin<T> 的泛型参数用 */
interface JanitorConfig {
    cache_limit_mb: number
    enabled: boolean
    log_retention_days: number
    mode: string
}

/** 独立的 FileConfigService（独立 configDir；schema 注册表是实例级的） */
function service(root: string) {
    const store = new JsonConfigStore(root)
    return { store, service: new FileConfigService(root, new JsonConfigStoreAdapter(store)) }
}

let seq = 0
/** 生成一个本次运行内唯一的 pluginId，避免撞上别的测试注册的 schema */
const uniqId = (base: string) => `${base}-${process.pid}-${seq++}`

// ── 1. 稀疏合并语义 ──────────────────────────────────────────

describe('1. 插件配置稀疏合并（schema 基线 + JSON 覆盖）', () => {
    it('无覆盖文件时全用 schema 默认值', () => {
        const r = mergePluginConfig(JANITOR, undefined)
        assert.deepEqual(r.value, defaultsOf(JANITOR))
        assert.deepEqual(r.rejected, [])
    })

    it('部分覆盖：只写改过的键，其余留默认', () => {
        const r = mergePluginConfig(JANITOR, { cache_limit_mb: 512 })
        assert.equal(r.value.cache_limit_mb, 512)
        assert.equal(r.value.enabled, true, '未提及的键应保留默认值')
        assert.equal(r.value.log_retention_days, 30)
    })

    it('覆盖值优先于 schema 默认值——JSON 是覆盖方，不是基线', () => {
        const r = mergePluginConfig(JANITOR, { log_retention_days: 7 })
        assert.equal(r.value.log_retention_days, 7)
    })

    it('空对象覆盖不改变任何值', () => {
        assert.deepEqual(mergePluginConfig(JANITOR, {}).value, defaultsOf(JANITOR))
    })

    it('显式 false / 0 是有效值，不会被当缺失', () => {
        const r = mergePluginConfig(JANITOR, { enabled: false, cache_limit_mb: 0 })
        assert.equal(r.value.enabled, false)
        assert.equal(r.value.cache_limit_mb, 0)
        assert.deepEqual(r.rejected, [])
    })

    it('空串是有效值（仅在非 enum 字段上）', () => {
        const s: IPluginConfigSchema = { name: f('string', 'x') }
        const r = mergePluginConfig(s, { name: '' })
        assert.equal(r.value.name, '')
        assert.deepEqual(r.rejected, [])
    })

    it('空串撞 enum 仍被拒，值保持默认', () => {
        const r = mergePluginConfig(JANITOR, { mode: '' })
        assert.equal(r.value.mode, 'balanced', '被拒的值不该覆盖默认值')
        assert.ok(r.rejected.some((x) => x.key === 'mode'))
    })

    it('null 是类型错误，不是删除语义', () => {
        const r = mergePluginConfig(JANITOR, { cache_limit_mb: null })
        assert.equal(r.value.cache_limit_mb, 4096, '原值保留，未被 null 覆盖')
        assert.ok(r.rejected.some((x) => x.key === 'cache_limit_mb'), 'null 应记入 rejected')
    })

    it('「删除即回落」：覆盖里没有该 key = 用默认值，无置空语义', () => {
        const r = mergePluginConfig(JANITOR, { cache_limit_mb: 512 })
        assert.equal(r.value.cache_limit_mb, 512)
        // 再来一次不含该 key 的合并 → 回到默认，证明「键缺席」就是删除
        assert.equal(mergePluginConfig(JANITOR, {}).value.cache_limit_mb, 4096)
    })
})

// ── 2. 未知 key / 类型 / enum 校验 ────────────────────────────

describe('2. 未知 key / 类型错误 / enum 越界', () => {
    it('schema 未声明的 key 被剔除并记入 rejected', () => {
        const r = mergePluginConfig(JANITOR, { not_declared: 1 } as never)
        assert.equal(r.value.not_declared, undefined, '未知 key 不进生效值')
        assert.deepEqual(r.rejected.map((x) => x.key), ['not_declared'])
        assert.match(r.rejected[0].reason, /未知 key/)
    })

    it('已知 key 不进 rejected', () => {
        assert.deepEqual(mergePluginConfig(JANITOR, { enabled: false }).rejected, [])
    })

    it('类型不符被剔除，不自动转型', () => {
        const r = mergePluginConfig(JANITOR, { cache_limit_mb: 'big' as never })
        assert.equal(r.value.cache_limit_mb, 4096, '应保留默认值，不能把字符串塞进去')
        assert.match(r.rejected[0].reason, /类型不符/)
    })

    it('boolean 字段收到 number 也不放行', () => {
        const r = mergePluginConfig(JANITOR, { enabled: 1 as never })
        assert.equal(r.value.enabled, true)
        assert.equal(r.rejected.length, 1)
    })

    it('NaN / Infinity 被拒——写进 JSON 会静默变 null', () => {
        const r = mergePluginConfig(JANITOR, { cache_limit_mb: NaN })
        assert.equal(r.value.cache_limit_mb, 4096)
        assert.equal(r.rejected.length, 1)
    })

    it('enum 越界被拒', () => {
        const r = mergePluginConfig(JANITOR, { mode: 'nuclear' })
        assert.equal(r.value.mode, 'balanced')
        assert.match(r.rejected[0].reason, /enum/)
    })

    it('enum 内的值放行', () => {
        assert.equal(mergePluginConfig(JANITOR, { mode: 'aggressive' }).value.mode, 'aggressive')
    })

    it('object / array 字段的类型判定', () => {
        const s: IPluginConfigSchema = { o: f('object', { a: 1 }), arr: f('array', [1]) }
        const r = mergePluginConfig(s, { o: { b: 2 }, arr: [2, 3] })
        assert.deepEqual(r.rejected, [])
        assert.deepEqual(r.value.o, { b: 2 })
        // 数组不该被当成 object 接受，反之亦然
        assert.equal(mergePluginConfig(s, { o: [1] }).rejected.length, 1)
        assert.equal(mergePluginConfig(s, { arr: { a: 1 } }).rejected.length, 1)
    })
})

// ── 3. 校验补丁（写入路径更严格）──────────────────────────────

describe('3. validatePatch：写入路径整批拒绝', () => {
    it('合法补丁原样返回', () => {
        assert.deepEqual(validatePatch(JANITOR, { cache_limit_mb: 512 }), { cache_limit_mb: 512 })
    })

    it('undefined 键被剔除（交给调用方转成删除）', () => {
        assert.deepEqual(validatePatch(JANITOR, { cache_limit_mb: undefined }), {})
    })

    it('任一项非法则整批抛错——写入不静默丢数据', () => {
        assert.throws(
            () => validatePatch(JANITOR, { cache_limit_mb: 512, enabled: 'yes' as never }),
            /配置校验失败/,
        )
    })

    it('未知 key 也导致整批拒绝', () => {
        assert.throws(() => validatePatch(JANITOR, { nope: 1 } as never), /未知 key/)
    })
})

// ── 4. 非法覆盖输入降级 ──────────────────────────────────────

describe('4. 非法 override 输入的降级', () => {
    for (const bad of [null, undefined]) {
        it(`override = ${bad === null ? 'null' : 'undefined'} → 回落全部默认`, () => {
            const r = mergePluginConfig(JANITOR, bad)
            assert.deepEqual(r.value, defaultsOf(JANITOR))
            assert.deepEqual(r.rejected, [])
        })
    }
})

// ── 5. app.json 全局只读 ─────────────────────────────────────

describe('5. app.json（本机全局配置）系统只读', () => {
    it('readGlobal 读得到内容', async () => {
        const { store, service: svc } = service(mkRoot())
        await store.write('app', { ui: { theme: 'dark' } })
        const app = await svc.readGlobal()
        assert.equal((app.ui as { theme: string }).theme, 'dark')
    })

    it('app.json 不存在时返回空对象，不抛', async () => {
        const { service: svc } = service(mkRoot())
        assert.deepEqual(await svc.readGlobal(), {})
    })

    it('app.json 内容损坏时回落空对象，不抛', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        writeFileSync(join(root, 'app.json'), '{ not json')
        assert.deepEqual(await svc.readGlobal(), {})
    })

    it('IConfigService 不暴露任何写 app.json 的方法——插件改不了全局配置', async () => {
        const { service: svc } = service(mkRoot())
        const methods = svc as unknown as Record<string, unknown>
        for (const name of ['writeGlobal', 'setGlobal', 'writeApp', 'updateGlobal', 'write']) {
            assert.equal(methods[name], undefined, `不应暴露 ${name}`)
        }
    })
})

// ── 6. 插件覆盖文件读写 ──────────────────────────────────────

describe('6. config/plugins/{pluginId}.json 增量读写', () => {
    it('首次读取：无文件时全用 schema 默认', async () => {
        const { service: svc } = service(mkRoot())
        const r = await svc.readPlugin(uniqId('p'), JANITOR)
        assert.deepEqual(r.value, defaultsOf(JANITOR))
    })

    it('写入后读回，且落盘只含覆盖的键', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const id = uniqId('dasep-janitor')
        svc.registerSchemas({ [id]: JANITOR })
        await svc.writePluginOverride(id, { cache_limit_mb: 512 })
        const raw = JSON.parse(readFileSync(join(root, 'plugins', `${id}.json`), 'utf8'))
        assert.deepEqual(raw, { cache_limit_mb: 512 }, '不该把 schema 默认值也写进覆盖文件')
        const r = await svc.readPlugin(id, JANITOR)
        assert.equal(r.value.cache_limit_mb, 512)
        assert.equal(r.value.enabled, true)
    })

    it('多次写入是增量合并，不冲掉既有键', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const id = uniqId('dasep-janitor')
        svc.registerSchemas({ [id]: JANITOR })
        await svc.writePluginOverride(id, { cache_limit_mb: 512 })
        await svc.writePluginOverride(id, { enabled: false })
        const raw = JSON.parse(readFileSync(join(root, 'plugins', `${id}.json`), 'utf8'))
        assert.deepEqual(raw, { cache_limit_mb: 512, enabled: false })
    })

    it('undefined 删键 → 回落 schema 默认', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const id = uniqId('dasep-janitor')
        svc.registerSchemas({ [id]: JANITOR })
        await svc.writePluginOverride(id, { cache_limit_mb: 512 })
        await svc.writePluginOverride(id, { cache_limit_mb: undefined })
        assert.equal((await svc.readPlugin(id, JANITOR)).value.cache_limit_mb, 4096)
    })

    it('删到空则整文件移除，不留 {}', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const id = uniqId('dasep-janitor')
        svc.registerSchemas({ [id]: JANITOR })
        await svc.writePluginOverride(id, { cache_limit_mb: 512 })
        await svc.clearPluginOverride(id)
        assert.equal(existsSync(join(root, 'plugins', `${id}.json`)), false)
    })

    it('不同插件的覆盖互不影响', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const a = uniqId('dasep-audit')
        const b = uniqId('dasep-vault')
        svc.registerSchemas({ [a]: JANITOR })
        svc.registerSchemas({ [b]: JANITOR })
        await svc.writePluginOverride(a, { cache_limit_mb: 1 })
        await svc.writePluginOverride(b, { cache_limit_mb: 2 })
        assert.equal((await svc.readPlugin(a, JANITOR)).value.cache_limit_mb, 1)
        assert.equal((await svc.readPlugin(b, JANITOR)).value.cache_limit_mb, 2)
    })

    it('写入非法补丁被拒且不落盘', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const id = uniqId('dasep-janitor')
        svc.registerSchemas({ [id]: JANITOR })
        await assert.rejects(() => svc.writePluginOverride(id, { cache_limit_mb: 'big' as never }))
        const file = join(root, 'plugins', `${id}.json`)
        if (existsSync(file)) {
            const raw = JSON.parse(readFileSync(file, 'utf8'))
            assert.equal(raw.cache_limit_mb, undefined, '被拒的值不该落盘')
        }
    })

    it('覆盖文件损坏时回落默认，不抛、不阻断启动', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const id = uniqId('dasep-janitor')
        mkdirSync(join(root, 'plugins'), { recursive: true })
        writeFileSync(join(root, 'plugins', `${id}.json`), '{{{ broken')
        const r = await svc.readPlugin(id, JANITOR)
        assert.deepEqual(r.value, defaultsOf(JANITOR))
    })

    it('覆盖文件内容非对象时回落默认', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const id = uniqId('dasep-janitor')
        mkdirSync(join(root, 'plugins'), { recursive: true })
        writeFileSync(join(root, 'plugins', `${id}.json`), '[1,2,3]')
        const r = await svc.readPlugin(id, JANITOR)
        assert.deepEqual(r.value, defaultsOf(JANITOR))
    })

    it('脏项可被 takeRejections 取回供宿主告警', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const id = uniqId('dasep-janitor')
        // 覆盖文件里塞一个 schema 未声明的 key
        mkdirSync(join(root, 'plugins'), { recursive: true })
        writeFileSync(join(root, 'plugins', `${id}.json`), JSON.stringify({ not_declared: 1 }))
        const r = await svc.readPlugin(id, JANITOR)
        assert.deepEqual(r.rejected.map((x) => x.key), ['not_declared'])
        const rej = svc.takeRejections()
        assert.ok(rej.some((x) => x.pluginId === id && x.key === 'not_declared'))
        assert.deepEqual(svc.takeRejections(), [], '取回后应清空')
    })
})

// ── 7. schema 注册前置 ───────────────────────────────────────

describe('7. 写入前必须注册 schema', () => {
    it('未注册就写入被拒绝', async () => {
        const { service: svc } = service(mkRoot())
        await assert.rejects(
            () => svc.writePluginOverride(uniqId('never-registered'), { a: 1 } as never),
            /未注册/,
        )
    })

    it('注册后可写入', async () => {
        const { service: svc } = service(mkRoot())
        const id = uniqId('registered')
        svc.registerSchemas({ [id]: { a: f('number', 1) } })
        await assert.doesNotReject(() => svc.writePluginOverride(id, { a: 2 }))
    })

    it('readPlugin 不要求预注册（schema 由调用方传入）', async () => {
        const { service: svc } = service(mkRoot())
        const r = await svc.readPlugin(uniqId('unregistered'), { a: f('number', 1) })
        assert.equal(r.value.a, 1)
    })

    it('注册表是实例级的：A 实例注册不影响 B 实例', async () => {
        const id = 'shared-plugin-id'
        const a = service(mkRoot())
        const b = service(mkRoot())
        a.service.registerSchemas({ [id]: { a: f('number', 1) } })
        // B 实例是另一个 configDir，不该继承 A 的注册
        await assert.rejects(() => b.service.writePluginOverride(id, { a: 2 }), /未注册/)
    })
})

// ── 7b. 插件自助配置句柄（forPlugin）──────────────────────────

describe('7b. 插件自助改自己配置（forPlugin）', () => {
    it('get 读回默认值，无需先写入', async () => {
        const { service: svc } = service(mkRoot())
        const h = svc.forPlugin(uniqId('dasep-audit'), JANITOR)
        assert.deepEqual((await h.get()).value, defaultsOf(JANITOR))
    })

    it('set 只改指定项，其余保持默认', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const id = uniqId('dasep-audit')
        const h = svc.forPlugin<JanitorConfig>(id, JANITOR)
        await h.set({ log_retention_days: 7 })
        const { value } = await h.get()
        assert.equal(value.log_retention_days, 7)
        assert.equal(value.cache_limit_mb, 4096, '未提及的键应留默认')
        const raw = JSON.parse(readFileSync(join(root, 'plugins', `${id}.json`), 'utf8'))
        assert.deepEqual(raw, { log_retention_days: 7 })
    })

    it('set 内部完成注册，无需再调 registerSchemas', async () => {
        const { service: svc } = service(mkRoot())
        const id = uniqId('auto-reg')
        const h = svc.forPlugin(id, { a: f('number', 1) })
        await assert.doesNotReject(() => h.set({ a: 5 }))
    })

    it('set 非法值被拒且不落盘', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const id = uniqId('dasep-audit')
        const h = svc.forPlugin(id, JANITOR)
        await assert.rejects(() => h.set({ mode: 'nonsense' as never }), /配置校验失败/)
        await assert.rejects(() => h.set({ not_declared: 1 }), /配置校验失败/)
        assert.equal(
            existsSync(join(root, 'plugins', `${id}.json`)),
            false,
            '被拒的补丁不该产生覆盖文件',
        )
    })

    it('set 传 undefined 删键回落默认', async () => {
        const { service: svc } = service(mkRoot())
        const id = uniqId('dasep-audit')
        const h = svc.forPlugin(id, JANITOR)
        await h.set({ log_retention_days: 7 })
        await h.set({ log_retention_days: undefined })
        assert.equal((await h.get()).value.log_retention_days, 30)
    })

    it('reset 清空全部覆盖', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const id = uniqId('dasep-audit')
        const h = svc.forPlugin(id, JANITOR)
        await h.set({ log_retention_days: 7, enabled: false })
        assert.equal(existsSync(join(root, 'plugins', `${id}.json`)), true)
        await h.reset()
        assert.equal(existsSync(join(root, 'plugins', `${id}.json`)), false)
        assert.deepEqual((await h.get()).value, defaultsOf(JANITOR))
    })

    it('句柄只认自己的 pluginId，不会写串到别家', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const a = svc.forPlugin('dasep-audit', JANITOR)
        const b = svc.forPlugin('dasep-vault', JANITOR)
        await a.set({ log_retention_days: 7 })
        const bRaw = join(root, 'plugins', 'dasep-vault.json')
        assert.equal(existsSync(bRaw), false, 'b 未写却出现了覆盖文件')
        assert.equal((await b.get()).value.log_retention_days, 30)
    })

    it('暴露 pluginId 与 schema，供设置页渲染表单', () => {
        const { service: svc } = service(mkRoot())
        const h = svc.forPlugin('dasep-audit', JANITOR)
        assert.equal(h.pluginId, 'dasep-audit')
        assert.deepEqual(h.schema, JANITOR)
    })

    it('空 pluginId 直接拒绝', () => {
        const { service: svc } = service(mkRoot())
        assert.throws(() => svc.forPlugin('', JANITOR), /pluginId/)
    })
})

// ── 7d. pluginId 文件名安全性（三平台通用）────────────────────

describe('7d. pluginId 可安全用作文件名', () => {
    it('路径穿越被拦截，写入不逃出 config 目录', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        // 未修复时这里会写到 <root>/../escaped.json
        assert.throws(() => svc.forPlugin('../../escaped', { a: f('number', 1) }), /非法/)
        assert.equal(existsSync(join(root, 'escaped.json')), false)
        assert.equal(existsSync(join(root, '..', 'escaped.json')), false)
    })

    it('含路径分隔符的 id 被拦截', () => {
        const { service: svc } = service(mkRoot())
        for (const bad of ['a/b', 'a\\b', 'plugins/x', '../a', '..']) {
            assert.throws(() => svc.forPlugin(bad, { a: f('number', 1) }), /非法/, bad)
        }
    })

    it('Windows 保留设备名被拦截', () => {
        const { service: svc } = service(mkRoot())
        for (const bad of ['con', 'PRN', 'aux', 'nul', 'com1', 'COM9', 'lpt1', 'LPT5']) {
            assert.throws(() => svc.forPlugin(bad, { a: f('number', 1) }), /非法|保留/, bad)
        }
    })

    it('大写被拦截（macOS/Windows 文件系统不区分大小写）', () => {
        const { service: svc } = service(mkRoot())
        assert.throws(() => svc.forPlugin('Dasep-Audit', { a: f('number', 1) }), /非法/)
    })

    it('空格与 Windows 非法字符被拦截', () => {
        const { service: svc } = service(mkRoot())
        for (const bad of ['has space', 'a<b', 'a>b', 'a:b', 'a*b', 'a?b', 'a|b', 'a"b', '.hidden', '-lead']) {
            assert.throws(() => svc.forPlugin(bad, { a: f('number', 1) }), /非法/, bad)
        }
    })

    it('正常 pluginId 放行', () => {
        const { service: svc } = service(mkRoot())
        for (const ok of ['dasep-audit', 'dasep_janitor', 'a.b-c', 'x1', 'plugin9']) {
            assert.doesNotThrow(() => svc.forPlugin(ok, { a: f('number', 1) }), ok)
        }
    })

    it('写路径也校验，不只 forPlugin', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        svc.registerSchemas({ [uniqId('ok')]: { a: f('number', 1) } })
        // writePluginOverride 是公开方法，不能只靠 forPlugin 兜
        await assert.rejects(() => svc.writePluginOverride('../../pwned', { a: 1 }), /非法/)
        await assert.rejects(() => svc.clearPluginOverride('../../pwned'), /非法/)
        assert.equal(existsSync(join(root, '..', 'pwned.json')), false)
    })

    it('读路径也校验，损坏的 id 不会去读任意文件', async () => {
        const { service: svc } = service(mkRoot())
        await assert.rejects(() => svc.readPlugin('../../secret', JANITOR), /非法/)
    })
})

// ── 7c. 首次运行 seed 全局配置文件 ────────────────────────────

describe('7c. ensureConfigFiles 落盘 app.json', () => {
    it('首次调用生成可解析的 app.json', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        await svc.ensureConfigFiles()
        const raw = JSON.parse(readFileSync(join(root, 'app.json'), 'utf8'))
        assert.ok(raw.logging, '应有 logging 节')
    })

    it('落盘的默认值与内置默认一致，不引入新默认行为', async () => {
        const { service: svc } = service(mkRoot())
        await svc.ensureConfigFiles()
        const seeded = (await svc.readGlobal<{ logging: { level: string; maxFileSizeMb: number } }>()).logging
        assert.equal(seeded.level, 'info')
        assert.equal(seeded.maxFileSizeMb, 32)
    })

    it('幂等：已存在不覆盖用户的修改', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        mkdirSync(root, { recursive: true })
        writeFileSync(join(root, 'app.json'), JSON.stringify({ logging: { level: 'debug' } }))
        await svc.ensureConfigFiles()
        const g = await svc.readGlobal<{ logging: { level: string } }>()
        assert.equal(g.logging.level, 'debug', 'seed 覆盖了用户手改的值')
    })

    it('升级：新增默认键补入既有 app.json，用户值优先（合并覆盖）', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        mkdirSync(root, { recursive: true })
        // 用户只写过部分键，且改过 retentionDays
        writeFileSync(
            join(root, 'app.json'),
            JSON.stringify({ logging: { level: 'debug', retentionDays: 90 } }) + '\n',
        )
        await svc.ensureConfigFiles()
        const raw = JSON.parse(readFileSync(join(root, 'app.json'), 'utf8'))
        // 用户已有值优先
        assert.equal(raw.logging.level, 'debug')
        assert.equal(raw.logging.retentionDays, 90)
        // 模板里的缺失默认键被补入（否则升级新增字段用户永远看不到）
        assert.equal(raw.logging.enabled, true, 'logging.enabled 未补入')
        assert.equal(raw.logging.maxFileSizeMb, 32, 'logging.maxFileSizeMb 未补入')
        assert.ok(raw.preference, '模板里的其它节也应补入')
    })

    it('损坏的 app.json 不被 ensureConfigFiles 覆盖（交给读取侧降级）', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        mkdirSync(root, { recursive: true })
        writeFileSync(join(root, 'app.json'), '{{{ broken')
        await svc.ensureConfigFiles()
        assert.equal(readFileSync(join(root, 'app.json'), 'utf8'), '{{{ broken')
    })

    it('configDir 不存在时自动创建', async () => {        const root = join(mkRoot(), 'nested', 'deeper')
        const store = new JsonConfigStore(root)
        const svc = new FileConfigService(root, new JsonConfigStoreAdapter(store))
        await svc.ensureConfigFiles()
        assert.equal(existsSync(join(root, 'app.json')), true)
    })

    it('seed 出的 app.json 能被 loadLogConfig 正常解析', async () => {
        const { service: svc } = service(mkRoot())
        await svc.ensureConfigFiles()
        const { loadLogConfig } = await import('@dasep-ai/storage')
        const cfg = await loadLogConfig(svc)
        assert.equal(cfg.enabled, true)
        assert.equal(cfg.level, 'info')
    })

    it('用户手改 app.json 的 logging 能被 loadLogConfig 读到', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        await svc.ensureConfigFiles()
        // 这是「app.json 系统只读、但用户可手改」的验收点：
        // 改文件 → 读到的配置必须跟着变
        const p = join(root, 'app.json')
        const j = JSON.parse(readFileSync(p, 'utf8'))
        j.logging.level = 'debug'
        j.logging.retentionDays = 90
        writeFileSync(p, JSON.stringify(j, null, 2))

        const { loadLogConfig } = await import('@dasep-ai/storage')
        const cfg = await loadLogConfig(svc)
        assert.equal(cfg.level, 'debug', '手改的 level 没生效')
        assert.equal(cfg.retentionDays, 90, '手改的 retentionDays 没生效')
    })

    it('app.json 写坏时 loadLogConfig 回落默认而非抛错', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        writeFileSync(join(root, 'app.json'), '{{{ broken')
        const { loadLogConfig } = await import('@dasep-ai/storage')
        const cfg = await loadLogConfig(svc)
        assert.equal(cfg.level, 'info')
        assert.equal(cfg.enabled, true)
    })
})

// ── 8. 仓库内 config/ 自洽性 ──────────────────────────────────

describe('8. 仓库内 config/ 是 dev 与安装的唯一来源', () => {
    // 从本文件位置反推仓库根，避免把绝对路径写死在测试里
    const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const read = (...p: string[]) => JSON.parse(readFileSync(join(repo, ...p), 'utf8'))

    it('config/app.json 存在（dev 直接用它，安装时整目录拷走）', () => {
        const files = readdirSync(join(repo, 'config'))
        assert.ok(files.includes('app.json'), '缺少 config/app.json，dev 模式无从下手')
    })

    it('app.json 是完整结构：logging 六项齐全', () => {
        const app = read('config', 'app.json')
        for (const k of ['level', 'enabled', 'maxFileSizeMb', 'maxSegments', 'retentionDays', 'captureConsole']) {
            assert.notEqual(app.logging[k], undefined, `app.json 缺 logging.${k}`)
        }
        // overrides（按 scope 覆盖等级）已移除：没有消费方，留着会让人误以为
        // 给某个插件调了日志等级。这里反向钉住，防止它被加回来。
        assert.equal(app.logging.overrides, undefined, 'logging.overrides 已从契约移除')
    })

    it('app.json 里的 logging 值能被 normalizeLogConfig 接受且等于默认', () => {
        const cfg = normalizeLogConfig(read('config', 'app.json').logging)
        assert.equal(cfg.enabled, true)
        assert.equal(cfg.level, 'info')
        assert.equal(cfg.maxFileSizeMb, 32)
    })

    it('安装时只拷 app.json，不拷 *.example.json', () => {
        // 安装规则：*.example.json 是文档，不进用户机。见 CHECKLIST.md
        const files = readdirSync(join(repo, 'config'))
        assert.equal(files.filter((f) => f.startsWith('app.') && f.endsWith('.example.json')).length, 0)
        // 插件同理：仓库里只有 example，没有真实 plugin json
        const pluginFiles = readdirSync(join(repo, 'config', 'plugins'))
        assert.ok(pluginFiles.every((f) => f.endsWith('.example.json') || f === 'README.md'),
            `plugins/ 下出现了会被当生效配置拷走的文件: ${pluginFiles.join(', ')}`)
    })

    it('config/plugins/dasep-janitor.example.json 是稀疏的', () => {
        const ex = read('config', 'plugins', 'dasep-janitor.example.json')
        assert.ok(Object.keys(ex).length > 0)
    })

    it('example 覆盖值能通过 janitor schema 校验', async () => {
        const ex = read('config', 'plugins', 'dasep-janitor.example.json')
        const r = mergePluginConfig(JANITOR, ex as never)
        assert.deepEqual(r.rejected, [], `示例不该被判脏: ${JSON.stringify(r.rejected)}`)
    })

    it('seed 骨架与仓库 app.json 逐键一致', async () => {
        const { service: svc } = service(mkRoot())
        await svc.ensureConfigFiles()
        const seeded = (await svc.readGlobal<{ logging: Record<string, unknown> }>()).logging
        const app = read('config', 'app.json').logging
        // 逐键比对：用户照 config/app.json 改出来的东西，和首次运行自动生成的
        // 必须是同一份。两边漂移是最难排查的一类问题（"为什么我这台机器不一样"）
        assert.deepEqual(seeded, app, 'seed 骨架与仓库 app.json 的 logging 段不一致')
    })
})

// ── 9. dev / prod 配置目录解析 ─────────────────────────────────

describe('9. dev 用仓库 config/，prod 用 ~/.dasep/config', () => {
    const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')

    it('prod（默认）落在用户家目录下的 .dasep/config', () => {
        const { resolveConfigDir, getRepoConfigDir } = dasepStorage
        const root = mkRoot()
        configureRoots({ dataRoot: root })
        const dir = resolveConfigDir({ env: 'prod' })
        assert.equal(dir, join(root, 'config'))
        // 不能只断言「没有盘符」——Windows 上 homedir() 本身就是 C:\...。
        // 要证明的是「从 homedir() 推出来」而不是「写死某处」。
        assert.ok(
            dir.startsWith(getRepoConfigDir() + sep) === false,
            `prod 不该指向仓库目录: ${dir}`,
        )
        configureRoots()
    })

    it('未覆盖时 prod 路径由 os.homedir() 推导，三平台都成立', () => {
        const { getConfigRoot } = dasepCommon
        configureRoots()
        const dir = getConfigRoot()
        const home = homedir()
        // Windows: C:\Users\<u>\.dasep\config
        // macOS:   /Users/<u>/.dasep/config
        // Linux:   /home/<u>/.dasep/config
        assert.equal(dir, join(home, '.dasep', 'config'))
        assert.ok(dir.startsWith(home), `配置目录必须在用户家目录下: ${dir}`)
    })

    it('dev 未播种运行时目录时回落仓库 config/', () => {
        const { resolveConfigDir, getRepoConfigDir } = dasepStorage
        const root = mkRoot() // 全新临时 dataRoot，其下尚无 config/app.json
        configureRoots({ dataRoot: root })
        assert.equal(resolveConfigDir({ env: 'dev' }), getRepoConfigDir())
        assert.equal(getRepoConfigDir(), join(repo, 'config'))
        configureRoots()
    })

    it('dev 已播种 ~/.dasep/config 时优先运行时目录（运行时写入不污染仓库 git 树）', () => {
        const { resolveConfigDir } = dasepStorage
        const root = mkRoot()
        mkdirSync(join(root, 'config'), { recursive: true })
        writeFileSync(join(root, 'config', 'app.json'), '{}\n')
        configureRoots({ dataRoot: root })
        assert.equal(resolveConfigDir({ env: 'dev' }), join(root, 'config'))
        configureRoots()
    })

    it('显式 configDir 优先级最高，dev/prop 都不改它', () => {
        const { resolveConfigDir } = dasepStorage
        const custom = mkRoot()
        assert.equal(resolveConfigDir({ configDir: custom, env: 'dev' }), custom)
        assert.equal(resolveConfigDir({ configDir: custom, env: 'prod' }), custom)
    })

    it('未设环境变量时默认 prod——猜错的代价不对称', () => {
        const { resolveDasEnv } = dasepStorage
        const saved = { das: process.env.DASEP_ENV, node: process.env.NODE_ENV }
        delete process.env.DASEP_ENV
        delete process.env.NODE_ENV
        assert.equal(resolveDasEnv(), 'prod')
        process.env.DASEP_ENV = 'dev'
        assert.equal(resolveDasEnv(), 'dev')
        process.env.DASEP_ENV = 'prod'
        assert.equal(resolveDasEnv(), 'prod')
        process.env.NODE_ENV = 'development'
        assert.equal(resolveDasEnv(), 'dev', 'NODE_ENV=development 也应切 dev')
        if (saved.das === undefined) delete process.env.DASEP_ENV
        else process.env.DASEP_ENV = saved.das
        if (saved.node === undefined) delete process.env.NODE_ENV
        else process.env.NODE_ENV = saved.node
    })

    it('dev 模式下 createConfigService 读的就是仓库 app.json', async () => {
        const { createConfigService } = dasepStorage
        const { getRepoConfigDir } = dasepStorage
        const svc = createConfigService({ configDir: getRepoConfigDir() })
        const app = await svc.readGlobal<{ logging: { level: string } }>()
        assert.equal(app.logging.level, 'info')
    })
})

// ── 10. 插件首次写入自动建 json ────────────────────────────────

describe('10. 插件首次写入时自动创建 {pluginId}.json', () => {
    const p = (root: string, id: string) => join(root, 'plugins', `${id}.json`)

    it('注册 schema 不建文件，只读也不建', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const h = svc.forPlugin('dasep-audit', JANITOR)
        assert.equal(existsSync(p(root, 'dasep-audit')), false, '注册就建文件等于凭空产生空配置')
        await h.get()
        assert.equal(existsSync(p(root, 'dasep-audit')), false, '只读不该产生文件')
    })

    it('未写时读到的是 schema 默认值', async () => {
        const { service: svc } = service(mkRoot())
        const r = await svc.forPlugin('dasep-audit', JANITOR).get()
        assert.equal(r.value.log_retention_days, 30)
        assert.equal(r.value.enabled, true)
    })

    it('首次 set() 创建文件，且只写这次的键', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        await svc.forPlugin('dasep-audit', JANITOR).set({ log_retention_days: 7 })
        assert.ok(existsSync(p(root, 'dasep-audit')), '首次写入必须创建文件')
        assert.deepEqual(JSON.parse(readFileSync(p(root, 'dasep-audit'), 'utf8')), { log_retention_days: 7 })
    })

    it('后续 set() 是稀疏合并，不覆盖别的键', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const h = svc.forPlugin('dasep-audit', JANITOR)
        await h.set({ log_retention_days: 7 })
        await h.set({ enabled: false })
        assert.deepEqual(JSON.parse(readFileSync(p(root, 'dasep-audit'), 'utf8')), { log_retention_days: 7, enabled: false })
    })

    it('删到空对象时删文件而不是留 {}', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        const h = svc.forPlugin('dasep-audit', JANITOR)
        await h.set({ log_retention_days: 7 })
        await h.set({ log_retention_days: undefined })
        assert.equal(existsSync(p(root, 'dasep-audit')), false)
        assert.deepEqual(readdirSync(join(root, 'plugins')), [])
    })

    it('目录尚不存在时首次 set() 会连目录一起建', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        assert.equal(existsSync(join(root, 'plugins')), false)
        await svc.forPlugin('brand-new', JANITOR).set({ log_retention_days: 3 })
        assert.equal(existsSync(p(root, 'brand-new')), true)
    })
})

/**
 * 7d. `ensureConfigFiles` 同时播种 `business-approval.json`（2026-11-23）。
 *
 * 为什么必须有：干净装机（没跑过 `dev-all`）上原本**没有这个文件**，
 * 而「单机版用户可以到目录下自己改这个配置文件」是本功能的核心承诺 ——
 * 没有文件，用户无处可改，加载器只能一直走内置降级。
 */
describe('7d. ensureConfigFiles 播种业务审批策略', () => {
    it('首次调用生成可解析、可编译的 business-approval.json', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        await svc.ensureConfigFiles()
        const file = join(root, 'business-approval.json')
        assert.equal(existsSync(file), true, '干净装机应把配置文件落盘（否则用户无法手改）')
        const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
        assert.equal(raw.version, 1)
        assert.ok(typeof raw.identity === 'object' && raw.identity !== null, '必须带 identity（编译硬要求）')
        assert.ok(typeof raw.approvers === 'object' && raw.approvers !== null, '必须带 approvers（编译硬要求）')
        // 落盘内容与内置默认同源：写类必须仍是「建单」
        const defaults = raw.defaults as Record<string, { decision: string }>
        assert.equal(defaults.update?.decision, 'approve')
        assert.equal(defaults.delete?.decision, 'approve')
    })

    it('已存在则不覆盖用户手改（策略是安全面，绝不能被系统冲掉）', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        mkdirSync(root, { recursive: true })
        const custom = '{"version":1,"identity":{"merchantId":"local","departmentId":"local","userId":"u","userName":"我"},"approvers":{"self":{"resolve":"user:current","timeout":"24h","onTimeout":"reject"}},"defaults":{"delete":{"decision":"block","approver":"self"}},"rules":[],"fallback":{"unlistedWriteLike":"approve"}}'
        writeFileSync(join(root, 'business-approval.json'), custom)
        await svc.ensureConfigFiles()
        assert.equal(readFileSync(join(root, 'business-approval.json'), 'utf8'), custom, '用户配置被覆盖了')
    })

    it('第二次调用幂等（内容不变、不重复写）', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        await svc.ensureConfigFiles()
        const first = readFileSync(join(root, 'business-approval.json'), 'utf8')
        await svc.ensureConfigFiles()
        assert.equal(readFileSync(join(root, 'business-approval.json'), 'utf8'), first)
    })

    it('同时播种 permission-matrix.json（首次落盘可解析，已存在不覆盖）', async () => {
        const root = mkRoot()
        const { service: svc } = service(root)
        await svc.ensureConfigFiles()
        const file = join(root, 'permission-matrix.json')
        assert.equal(existsSync(file), true, '干净装机上用户改不到沙箱矩阵（没有文件）')
        const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
        assert.ok(typeof raw.defaultMode === 'string', '默认档位必须落盘')
        assert.ok(typeof raw.policy === 'object' && raw.policy !== null, '三档决策表必须落盘')
        // 用户手改过的矩阵绝不能被启动流程冲掉（安全面）
        const custom = '{"version":9,"defaultMode":"read-only","policy":{}}'
        writeFileSync(file, custom)
        await svc.ensureConfigFiles()
        assert.equal(readFileSync(file, 'utf8'), custom)
    })
})
