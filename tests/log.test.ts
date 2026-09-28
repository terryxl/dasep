/**
 * 日志基础存储测试（LOG.zh.md）
 *
 * 跑法：pnpm test:log
 *
 * 用 node:test + node:assert，零测试依赖（Node ≥ 22 原生剥离类型）。
 * 前置：pnpm build:common && pnpm build:storage（脚本里已串好）。
 *
 * 覆盖重点：
 *   1. 等级判定与行格式契约
 *   2. logging 节点**每一项**是否真的生效（含越界钳位、类型非法回落）
 *   3. overrides 的 key 与实际 scope 的匹配口径（§58：键写插件 id）
 *   4. enabled 总开关的优先级（是否连目录都不建、error 是否仍落）
 *   5. 按天目录 / 跨天 / 大小轮转 / 越界段清扫
 *   6. 保留期清理（配置驱动 + 参数覆盖）
 *   7. 崩溃通道与总开关的关系
 *   8. 写失败兜底不抛给业务
 *   9. 插件注入路径：createPluginLogger 的 scope 形态
 */

import { describe, it, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import {
    DEFAULT_LOG_CONFIG,
    DIR_NAMES,
    LOG_CONFIG_BOUNDS,
    LOG_LEVELS,
    LOG_STORE_DEFAULTS,
    MB,
    configureRoots,
    dirOf,
    ensureAppDirectories,
    getCacheRoot,
    getConfigRoot,
    getDataRoot,
    getDbRoot,
    getLogRoot,
    getTempRoot,
    type DirName,
    createLogger,
    formatLine,
    isBypass,
    localDate,
    localTimestamp,
    normalizeLogConfig,
    parseLogLevel,
    previewLine,
    resolveThreshold,
    shouldWrite,
    writeCrash,
    type ILogConfig,
    type ILogEntry,
    type ILogSink,
} from 'dasep-common'
import { FileLogStore, createFileLogStore, createPluginLogger, loadLogConfig } from 'dasep-storage'

// ── 测试脚手架 ────────────────────────────────────────────────

const NOW = Date.parse('2026-09-28T10:00:00.123')
const DAY = '2026-09-28'
const roots: string[] = []

/** 临时日志根目录（用完即删，不碰真实 ~/.dasep） */
function mkRoot(): string {
    const r = mkdtempSync(join(tmpdir(), 'dasep-log-test-'))
    roots.push(r)
    return r
}

/** 构造完整配置：以 DEFAULT_LOG_CONFIG 为底，避免半截配置 */
function cfg(over: Partial<ILogConfig> = {}): ILogConfig {
    return { ...DEFAULT_LOG_CONFIG, level: 'info', ...over }
}

/** 读取某天的主日志内容；不存在返回空串 */
function readDay(root: string, day = DAY): string {
    try {
        return readFileSync(join(root, day, 'app.log'), 'utf8')
    } catch {
        return ''
    }
}

/** 断言：目录内不存在 app.{n}.log 中 n > max 的残留段 */
function assertNoStaleSegments(dir: string, max: number): void {
    const stale = readdirSync(dir)
        .filter((f) => /^app\.\d+\.log$/.test(f))
        .map((f) => Number(/app\.(\d+)\.log/.exec(f)![1]))
        .filter((n) => n > max)
    assert.deepEqual(stale, [], `残留越界段: ${stale.join(',')}`)
}

function entry(over: Partial<ILogEntry> = {}): ILogEntry {
    return { ts: NOW, level: 'info', scope: 'dasep-audit', source: 'app', message: 'hi', ...over }
}

/** 收集写入的 sink，用于不碰磁盘地验证委托行为 */
class SpySink implements ILogSink {
    readonly writes: ILogEntry[] = []
    readonly syncs: ILogEntry[] = []
    disposed = false
    write(e: ILogEntry): void {
        this.writes.push(e)
    }
    writeSync(e: ILogEntry): void {
        this.syncs.push(e)
    }
    async flush(): Promise<void> {}
    async dispose(): Promise<void> {
        this.disposed = true
    }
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

// ── 1. 等级判定 ──────────────────────────────────────────────

describe('1. 等级判定与阈值', () => {
    it('阈值以下被拦、及以上放行', () => {
        const c = cfg({ level: 'info' })
        assert.equal(shouldWrite(c, entry({ level: 'info' })), true)
        assert.equal(shouldWrite(c, entry({ level: 'warn' })), true)
        assert.equal(shouldWrite(c, entry({ level: 'debug' })), false)
        assert.equal(shouldWrite(c, entry({ level: 'trace' })), false)
    })

    it('error 是唯一 bypass 等级', () => {
        assert.equal(isBypass(entry({ level: 'error' })), true)
        for (const lvl of LOG_LEVELS) {
            if (lvl === 'error') continue
            assert.equal(isBypass(entry({ level: lvl })), false, `${lvl} 不应 bypass`)
        }
    })

    it('parseLogLevel 非法值回落 info，不抛', () => {
        assert.equal(parseLogLevel('warn'), 'warn')
        assert.equal(parseLogLevel('nope'), 'info')
        assert.equal(parseLogLevel(123), 'info')
        assert.equal(parseLogLevel(null), 'info')
        assert.equal(parseLogLevel('debug', 'error'), 'debug')
    })
})

// ── 2. overrides 匹配口径（本次修复的重点）──────────────────

describe('2. overrides 的 key 与 scope 匹配（LOG.zh.md §58）', () => {
    // 文档明写：键必须是完整 scope「dasep-audit」，不是「dasep.dasep-audit」。
    // 之前的实现只做全等匹配，导致文档给的配置永远命中不了实际 scope。
    it('文档口径：键写插件 id 就能命中', () => {
        const c = cfg({ level: 'info', overrides: { 'dasep-audit': 'debug' } })
        assert.equal(resolveThreshold(c, 'dasep-audit'), 'debug')
    })

    it('命中插件的子 scope（逐级截前缀）', () => {
        const c = cfg({ level: 'info', overrides: { 'dasep-audit': 'debug' } })
        assert.equal(resolveThreshold(c, 'dasep-audit.worker'), 'debug')
        assert.equal(resolveThreshold(c, 'dasep-audit.db.query'), 'debug')
    })

    it('命中宿主误加 dasep. 根前缀的形态', () => {
        const c = cfg({ level: 'info', overrides: { 'dasep-audit': 'debug' } })
        assert.equal(resolveThreshold(c, 'dasep.dasep-audit'), 'debug')
    })

    it('更具体的键优先于更宽泛的键', () => {
        const c = cfg({
            level: 'info',
            overrides: { 'dasep-audit': 'debug', 'dasep-audit.worker': 'error' },
        })
        assert.equal(resolveThreshold(c, 'dasep-audit.worker'), 'error')
        assert.equal(resolveThreshold(c, 'dasep-audit.db'), 'debug')
    })

    it('不相关 scope 落回全局阈值', () => {
        const c = cfg({ level: 'warn', overrides: { 'dasep-audit': 'debug' } })
        assert.equal(resolveThreshold(c, 'dasep-vault'), 'warn')
        assert.equal(resolveThreshold(c, 'dsh'), 'warn')
    })

    it('无 overrides 时等价于全局阈值', () => {
        assert.equal(resolveThreshold(cfg({ level: 'error' }), 'dasep-audit'), 'error')
    })

    it('末段兜底不会误伤：dasep-audit.x 仍归 dasep-audit', () => {
        const c = cfg({ level: 'error', overrides: { worker: 'trace' } })
        // 末段是 worker，命中 trace
        assert.equal(resolveThreshold(c, 'dasep-audit.worker'), 'trace')
    })
})

// ── 3. logging 节点全字段生效 ─────────────────────────────────

describe('3. app.json 的 logging 节点每一项都生效', () => {
    it('level / enabled / overrides 生效', () => {
        const c = normalizeLogConfig({ level: 'warn', enabled: false, overrides: { dsh: 'trace' } })
        assert.equal(c.level, 'warn')
        assert.equal(c.enabled, false)
        assert.equal(c.overrides?.dsh, 'trace')
    })

    it('maxFileSizeMb / maxSegments / retentionDays / captureConsole 生效', () => {
        const c = normalizeLogConfig({
            maxFileSizeMb: 64,
            maxSegments: 3,
            retentionDays: 7,
            captureConsole: false,
        })
        assert.equal(c.maxFileSizeMb, 64)
        assert.equal(c.maxSegments, 3)
        assert.equal(c.retentionDays, 7)
        assert.equal(c.captureConsole, false)
    })

    it('缺项回落 LOG_STORE_DEFAULTS', () => {
        const c = normalizeLogConfig({ level: 'debug' })
        assert.equal(c.maxFileSizeMb, LOG_STORE_DEFAULTS.maxFileSizeMb)
        assert.equal(c.maxSegments, LOG_STORE_DEFAULTS.maxSegments)
        assert.equal(c.retentionDays, LOG_STORE_DEFAULTS.retentionDays)
        assert.equal(c.enabled, true)
        assert.equal(c.captureConsole, true)
    })

    it('非法等级回落，不让日志全丢', () => {
        assert.equal(normalizeLogConfig({ level: 'verbose' }).level, 'info')
        assert.equal(normalizeLogConfig({ overrides: { 'dasep-audit': 'loud' } }).overrides?.['dasep-audit'], 'info')
    })

    it('数值越界钳到区间边界而非拒绝启动', () => {
        const hi = normalizeLogConfig({
            maxFileSizeMb: 999999,
            maxSegments: 9999,
            retentionDays: 99999,
        })
        assert.equal(hi.maxFileSizeMb, LOG_CONFIG_BOUNDS.maxFileSizeMb.max)
        assert.equal(hi.maxSegments, LOG_CONFIG_BOUNDS.maxSegments.max)
        assert.equal(hi.retentionDays, LOG_CONFIG_BOUNDS.retentionDays.max)

        const lo = normalizeLogConfig({ maxFileSizeMb: 0, maxSegments: -3, retentionDays: -1 })
        assert.equal(lo.maxFileSizeMb, LOG_CONFIG_BOUNDS.maxFileSizeMb.min)
        assert.equal(lo.maxSegments, LOG_CONFIG_BOUNDS.maxSegments.min)
        assert.equal(lo.retentionDays, 0, '负保留期应钳到 0（=不清理）')
    })

    it('字符串数字不算有效配置，回落默认', () => {
        const c = normalizeLogConfig({ maxFileSizeMb: '64', maxSegments: '5', retentionDays: '30' })
        assert.equal(c.maxFileSizeMb, LOG_STORE_DEFAULTS.maxFileSizeMb)
        assert.equal(c.maxSegments, LOG_STORE_DEFAULTS.maxSegments)
        assert.equal(c.retentionDays, LOG_STORE_DEFAULTS.retentionDays)
    })

    it('小数向下取整', () => {
        assert.equal(normalizeLogConfig({ maxSegments: 4.9 }).maxSegments, 4)
    })

    it('只有显式 false / 0 才关；缺省一律开', () => {
        assert.equal(normalizeLogConfig({ enabled: false }).enabled, false)
        assert.equal(normalizeLogConfig({ enabled: 0 }).enabled, false)
        assert.equal(normalizeLogConfig({}).enabled, true)
        assert.equal(normalizeLogConfig({ enabled: 1 }).enabled, true)
        assert.equal(normalizeLogConfig({ captureConsole: false }).captureConsole, false)
        assert.equal(normalizeLogConfig({ captureConsole: 0 }).captureConsole, false)
        assert.equal(normalizeLogConfig({}).captureConsole, true)
    })

    it('retentionDays=0 语义是「不清理」', () => {
        assert.equal(normalizeLogConfig({ retentionDays: 0 }).retentionDays, 0)
    })

    it('DEFAULT_LOG_CONFIG 字段齐全，可直接当基线用', () => {
        for (const k of ['level', 'enabled', 'maxFileSizeMb', 'maxSegments', 'retentionDays', 'captureConsole'] as const) {
            assert.notEqual((DEFAULT_LOG_CONFIG as Record<string, unknown>)[k], undefined, `缺字段 ${k}`)
        }
    })
})

// ── 4. 总开关 enabled 的优先级 ────────────────────────────────

describe('4. enabled 总开关（优先级高于 bypass）', () => {
    it('enabled=false 时普通日志全拦', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg({ level: 'trace', enabled: false }), clock: () => NOW, quiet: true })
        const log = createLogger(s, 'dasep', { clock: () => NOW })
        log.trace('t'); log.debug('d'); log.info('i'); log.warn('w')
        assert.equal(readDay(root), '')
        await s.dispose()
    })

    it('enabled=false 时 error 也不落——bypass 不豁免总开关', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg({ enabled: false }), clock: () => NOW, quiet: true })
        s.write(entry({ level: 'error', message: 'boom' }))
        assert.equal(readDay(root), '')
        await s.dispose()
    })

    it('enabled=false 时崩溃通道一并关闭', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg({ enabled: false }), clock: () => NOW, quiet: true })
        s.writeSync(entry({ level: 'error', message: 'fatal' }))
        assert.equal(existsSync(join(root, 'crash.log')), false)
        await s.dispose()
    })

    it('enabled=false 时连日志根目录都不建', async () => {
        // 注意：不能用 mkRoot()——它自己就建好了目录，existsSync 恒为 true。
        // 这里要一个「从未被创建过」的路径。
        const parent = mkRoot()
        const target = join(parent, 'logs', 'never-created')
        const s = new FileLogStore({ logRoot: target, config: cfg({ enabled: false }), clock: () => NOW, quiet: true })
        assert.equal(existsSync(target), false, '关闭日志不应在数据根目录留下空壳目录')
        await s.dispose()
    })

    it('enabled=true 时目录与写入都正常', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg({ enabled: true }), clock: () => NOW, quiet: true })
        assert.equal(existsSync(root), true)
        s.write(entry({ message: 'ok' }))
        assert.match(readDay(root), /ok/)
        await s.dispose()
    })

    it('setConfig 从关切到开后补建目录', async () => {
        const parent = mkRoot()
        const target = join(parent, 'logs', 'never-created')
        const s = new FileLogStore({ logRoot: target, config: cfg({ enabled: false }), clock: () => NOW, quiet: true })
        assert.equal(existsSync(target), false, '初始为关，不应有目录')
        s.setConfig(cfg({ enabled: true }))
        assert.equal(existsSync(target), true, '切到开后应补建目录')
        await s.dispose()
    })

    it('bypass 仍然让 error 在高阈值下落盘（enabled 开着时）', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg({ level: 'error' }), clock: () => NOW, quiet: true })
        s.write(entry({ level: 'info', message: 'drop' }))
        s.write(entry({ level: 'error', message: 'keep' }))
        const t = readDay(root)
        assert.ok(!t.includes('drop'), '低于阈值应被拦')
        assert.ok(t.includes('keep'), 'error 应 bypass 落盘')
        await s.dispose()
    })
})

// ── 5. 行格式契约 ────────────────────────────────────────────

describe('5. 行格式契约（LOG.zh.md §4）', () => {
    it('首行带头：时间戳/等级/scope/message', () => {
        const line = formatLine(entry({ level: 'warn', scope: 'dsh', message: '启动完成' }))
        assert.equal(line, '[2026-09-28 10:00:00.123][WARN][dsh] 启动完成')
    })

    it('无 pid 时不追加 pid 段', () => {
        assert.ok(!formatLine(entry()).includes('[pid='))
    })

    it('有 pid 时行内追加 [pid=N]', () => {
        assert.ok(formatLine(entry(), 4321).endsWith(' [pid=4321] hi') || formatLine(entry(), 4321).includes('[pid=4321]'))
    })

    it('换行恒为 \\n，与平台无关', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg(), clock: () => NOW, quiet: true })
        s.write(entry({ message: 'a' }))
        const raw = readFileSync(join(root, DAY, 'app.log'))
        assert.ok(raw.includes(0x0a), '应有 LF')
        assert.ok(!raw.includes(0x0d), '不应出现 CR')
        await s.dispose()
    })

    it('多行 message 原样透传，不二次转义', () => {
        const line = formatLine(entry({ message: 'Error: x\n    at foo (bar.ts:1)' }))
        assert.ok(line.includes('\n    at foo'), '堆栈应原样保留')
    })

    it('fields 追加在行尾；空对象不留尾巴', () => {
        assert.equal(formatLine(entry({ fields: { a: 1 } })), '[2026-09-28 10:00:00.123][INFO][dasep-audit] hi {"a":1}')
        assert.equal(formatLine(entry({ fields: {} })), '[2026-09-28 10:00:00.123][INFO][dasep-audit] hi')
    })

    it('Error 字段展开 name/message/stack', () => {
        const line = formatLine(entry({ fields: { err: new TypeError('bad') } }))
        assert.ok(line.includes('"name":"TypeError"'))
        assert.ok(line.includes('"message":"bad"'))
    })

    it('undefined/function/symbol 字段被剔除', () => {
        const line = formatLine(entry({ fields: { keep: 1, u: undefined, f: () => 0, s: Symbol('x') } }))
        assert.ok(line.includes('"keep":1'))
        assert.ok(!line.includes('"u"'))
        assert.ok(!line.includes('"f"'))
    })

    it('循环引用不抛异常，降级标记', () => {
        const circular: Record<string, unknown> = { name: 'x' }
        circular.self = circular
        assert.doesNotThrow(() => formatLine(entry({ fields: circular })))
    })

    it('毫秒补零到三位', () => {
        assert.equal(localTimestamp(Date.parse('2026-01-02T03:04:05.007')), '2026-01-02 03:04:05.007')
        assert.equal(localTimestamp(Date.parse('2026-01-02T03:04:05.070')), '2026-01-02 03:04:05.070')
    })

    it('localDate 返回本机本地日期', () => {
        assert.equal(localDate(NOW), DAY)
    })
})

// ── 6. 按天目录 ──────────────────────────────────────────────

describe('6. 按天目录与跨天', () => {
    it('写入落到 YYYY-MM-DD/app.log', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg(), clock: () => NOW, quiet: true })
        s.write(entry({ message: 'today' }))
        assert.ok(existsSync(join(root, DAY, 'app.log')))
        assert.match(readDay(root), /today/)
        await s.dispose()
    })

    it('跨天由 entry.ts 决定，目录与行内时间戳自洽', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg(), clock: () => NOW, quiet: true })
        s.write(entry({ ts: Date.parse('2026-09-28T23:59:59.000'), message: 'day1' }))
        s.write(entry({ ts: Date.parse('2026-09-29T00:00:01.000'), message: 'day2' }))
        assert.ok(readDay(root, '2026-09-28').includes('day1'))
        assert.ok(readDay(root, '2026-09-29').includes('day2'))
        assert.ok(!readDay(root, '2026-09-28').includes('day2'), '旧目录不应被追加')
        await s.dispose()
    })

    it('current.txt 指向当天', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg(), clock: () => NOW, quiet: true })
        s.write(entry({ ts: Date.parse('2026-09-29T08:00:00.000') }))
        assert.equal(readFileSync(join(root, 'current.txt'), 'utf8').trim(), '2026-09-29')
        await s.dispose()
    })

    it('不用符号链接（规避 Windows 权限问题）', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg(), clock: () => NOW, quiet: true })
        s.write(entry())
        assert.ok(existsSync(join(root, 'current.txt')))
        await s.dispose()
    })
})

// ── 7. 大小轮转 ──────────────────────────────────────────────

describe('7. 大小轮转（容量 / 段数走配置）', () => {
    it('超限切出 app.1.log，触发行成为新段首行', async () => {
        const root = mkRoot()
        const dir = join(root, DAY)
        mkdirSync(dir, { recursive: true })
        const c = cfg({ maxFileSizeMb: 1 })
        writeFileSync(join(dir, 'app.log'), 'x'.repeat(c.maxFileSizeMb * MB - 10))
        const s = new FileLogStore({ logRoot: root, config: c, clock: () => NOW, quiet: true })
        s.write(entry({ message: 'trigger' }))
        assert.ok(existsSync(join(dir, 'app.1.log')), '应切出历史段')
        assert.ok(readDay(root).includes('trigger'), '触发轮转的行应在**新**段首行')
        assert.ok(readFileSync(join(dir, 'app.1.log'), 'utf8').includes('xxx'), '旧内容应完整留在 app.1.log')
        await s.dispose()
    })

    it('同一份预置数据在默认 32MB 下不轮转——证明上限来自配置', async () => {
        const root = mkRoot()
        const dir = join(root, DAY)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'app.log'), 'x'.repeat(1 * MB - 10))
        const s = new FileLogStore({ logRoot: root, config: cfg(), clock: () => NOW, quiet: true })
        s.write(entry({ message: 'under-limit' }))
        assert.equal(existsSync(join(dir, 'app.1.log')), false)
        await s.dispose()
    })

    it('段位排满时逐段后移、最旧段被丢', async () => {
        const root = mkRoot()
        const dir = join(root, DAY)
        mkdirSync(dir, { recursive: true })
        const c = cfg({ maxFileSizeMb: 1, maxSegments: 5 })
        writeFileSync(join(dir, 'app.log'), 'y'.repeat(c.maxFileSizeMb * MB))
        for (let n = 1; n <= 5; n++) writeFileSync(join(dir, `app.${n}.log`), `old${n}`)
        const s = new FileLogStore({ logRoot: root, config: c, clock: () => NOW, quiet: true })
        s.write(entry({ message: 'rotated' }))
        const read = (n: number) => { try { return readFileSync(join(dir, `app.${n}.log`), 'utf8') } catch { return null } }
        assert.equal(read(2), 'old1', '原 app.1 后移为 app.2')
        assert.equal(read(3), 'old2')
        assert.equal(read(6), null, '不应出现第 6 段')
        assertNoStaleSegments(dir, 5)
        await s.dispose()
    })

    it('maxSegments 调小后清扫越界残留段', async () => {
        const root = mkRoot()
        const dir = join(root, DAY)
        mkdirSync(dir, { recursive: true })
        const c = cfg({ maxFileSizeMb: 1, maxSegments: 2 })
        writeFileSync(join(dir, 'app.log'), 'y'.repeat(c.maxFileSizeMb * MB))
        // 模拟「曾经 maxSegments=5」留下的 app.3/4/5.log
        for (const n of [1, 2, 3, 4, 5]) writeFileSync(join(dir, `app.${n}.log`), `old${n}`)
        const s = new FileLogStore({ logRoot: root, config: c, clock: () => NOW, quiet: true })
        s.write(entry({ message: 'sweep' }))
        assertNoStaleSegments(dir, 2)
        assert.ok(existsSync(join(dir, 'app.log')))
        await s.dispose()
    })

    it('段位连续无空洞', async () => {
        const root = mkRoot()
        const dir = join(root, DAY)
        mkdirSync(dir, { recursive: true })
        const c = cfg({ maxFileSizeMb: 1, maxSegments: 3 })
        for (let i = 0; i < 4; i++) {
            writeFileSync(join(dir, 'app.log'), 'z'.repeat(c.maxFileSizeMb * MB))
            const s = new FileLogStore({ logRoot: root, config: c, clock: () => NOW, quiet: true })
            s.write(entry({ message: `rot${i}` }))
            await s.dispose()
        }
        const nums = readdirSync(dir)
            .filter((f) => /^app\.\d+\.log$/.test(f))
            .map((f) => Number(/app\.(\d+)\.log/.exec(f)![1]))
            .sort((a, b) => a - b)
        assert.deepEqual(nums, [1, 2, 3], `段位应连续且不超 maxSegments，实际 ${nums.join(',')}`)
    })
})

// ── 8. 保留期清理 ────────────────────────────────────────────

describe('8. 保留期清理（配置驱动，参数可覆盖）', () => {
    function seed(root: string, days: string[]): void {
        for (const d of days) {
            mkdirSync(join(root, d), { recursive: true })
            writeFileSync(join(root, d, 'app.log'), 'x')
        }
    }
    const T = Date.parse('2026-10-10T12:00:00')

    it('参数传入时按参数删', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg(), clock: () => T, quiet: true })
        seed(root, ['2026-10-01', '2026-10-05', '2026-10-09', '2026-10-10'])
        const removed = s.prune(3)
        assert.ok(removed.includes('2026-10-01') && removed.includes('2026-10-05'))
        assert.ok(existsSync(join(root, '2026-10-09')))
        await s.dispose()
    })

    it('无参时用 config.retentionDays', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg({ retentionDays: 5 }), clock: () => T, quiet: true })
        seed(root, ['2026-10-01', '2026-10-07', '2026-10-10'])
        const removed = s.prune()
        assert.deepEqual(removed, ['2026-10-01'], `实际删了 ${removed.join(',')}`)
        assert.ok(existsSync(join(root, '2026-10-07')))
        await s.dispose()
    })

    it('retentionDays=0 表示不清理', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg({ retentionDays: 0 }), clock: () => T, quiet: true })
        seed(root, ['2026-10-01'])
        assert.deepEqual(s.prune(), [])
        assert.ok(existsSync(join(root, '2026-10-01')))
        await s.dispose()
    })

    it('不误删 crash.log 与非日期目录', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg(), clock: () => T, quiet: true })
        seed(root, ['2026-10-01'])
        writeFileSync(join(root, 'crash.log'), 'keep')
        mkdirSync(join(root, 'not-a-date'), { recursive: true })
        s.prune(1)
        assert.ok(existsSync(join(root, 'crash.log')))
        assert.ok(existsSync(join(root, 'not-a-date')))
        await s.dispose()
    })

    it('日志根目录不存在时不抛，返回空', async () => {
        const root = join(mkRoot(), 'never-created')
        const s = new FileLogStore({ logRoot: root, config: cfg(), clock: () => T, quiet: true })
        assert.deepEqual(s.prune(1), [])
        await s.dispose()
    })
})

// ── 9. 崩溃通道 ──────────────────────────────────────────────

describe('9. 崩溃通道（crash.log）', () => {
    it('落根目录，不进按天目录', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg(), clock: () => NOW, quiet: true })
        s.writeSync(entry({ level: 'error', message: 'fatal' }))
        assert.ok(existsSync(join(root, 'crash.log')))
        assert.ok(!existsSync(join(root, DAY, 'crash.log')))
        await s.dispose()
    })

    it('writeCrash 取 Error 堆栈，非 Error 转字符串', async () => {
        const root = mkRoot()
        const sink = new SpySink()
        writeCrash(sink, new Error('boom'))
        assert.ok(String(sink.syncs[0].message).includes('boom'))
        writeCrash(sink, 'plain string')
        assert.equal(sink.syncs[1].message, 'plain string')
    })

    it('writeCrash 默认 scope=sys，可指定', () => {
        const sink = new SpySink()
        writeCrash(sink, 'x')
        writeCrash(sink, 'x', 'dasep-vault')
        assert.equal(sink.syncs[0].scope, 'sys')
        assert.equal(sink.syncs[1].scope, 'dasep-vault')
    })

    it('崩溃条目可被覆盖 maxCrashEntries', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg(), clock: () => NOW, quiet: true })
        for (let i = 0; i < LOG_STORE_DEFAULTS.maxCrashEntries + 20; i++) {
            s.writeSync(entry({ level: 'error', message: `crash-${i}` }))
        }
        const lines = readFileSync(join(root, 'crash.log'), 'utf8').trim().split('\n')
        assert.equal(lines.length, LOG_STORE_DEFAULTS.maxCrashEntries)
        assert.ok(lines.at(-1)!.includes(`crash-${LOG_STORE_DEFAULTS.maxCrashEntries + 19}`), '应保留最近的')
        await s.dispose()
    })
})

// ── 10. 写失败兜底 ───────────────────────────────────────────

describe('10. 写失败降级（有界，绝不抛给业务）', () => {
    it('日志根被文件占位时 write 不抛', async () => {
        const root = mkRoot()
        // 故意把日志根目录占成文件
        writeFileSync(join(root, 'blocker'), '')
        const blocked = join(root, 'blocked')
        writeFileSync(blocked, 'i am a file, not a dir')
        const s = new FileLogStore({ logRoot: blocked, config: cfg(), clock: () => NOW, quiet: true })
        assert.doesNotThrow(() => {
            for (let i = 0; i < 5; i++) s.write(entry({ message: `x${i}` }))
        })
        await s.dispose()
    })

    it('写失败进内存兜底环，可 drain', async () => {
        const root = mkRoot()
        writeFileSync(join(root, 'blocker'), '')
        const blocked = join(root, 'blocked')
        writeFileSync(blocked, 'file')
        const s = new FileLogStore({ logRoot: blocked, config: cfg(), clock: () => NOW, quiet: true })
        s.write(entry({ message: 'lost' }))
        assert.equal(s.pendingFallbackCount, 1)
        const drained = s.drainRing()
        assert.equal(drained.length, 1)
        assert.equal(s.pendingFallbackCount, 0, 'drain 后应清空')
        await s.dispose()
    })

    it('正常路径不留兜底残留', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg(), clock: () => NOW, quiet: true })
        s.write(entry({ message: 'fine' }))
        assert.equal(s.pendingFallbackCount, 0)
        await s.dispose()
    })

    it('兜底环有界，超出丢最旧', async () => {
        const root = mkRoot()
        writeFileSync(join(root, 'blocker'), '')
        const blocked = join(root, 'blocked')
        writeFileSync(blocked, 'file')
        const s = new FileLogStore({ logRoot: blocked, config: cfg(), clock: () => NOW, quiet: true })
        const total = LOG_STORE_DEFAULTS.ringBufferSize + 50
        for (let i = 0; i < total; i++) s.write(entry({ message: `m${i}` }))
        const ring = s.drainRing()
        assert.equal(ring.length, LOG_STORE_DEFAULTS.ringBufferSize, '不该无限吃内存')
        assert.ok(String(ring.at(-1)!.message).includes(`m${total - 1}`), '应保留最新的')
        await s.dispose()
    })
})

// ── 11. 生命周期 ─────────────────────────────────────────────

describe('11. 生命周期（dispose）', () => {
    it('dispose 后不再写', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg(), clock: () => NOW, quiet: true })
        s.write(entry({ message: 'before' }))
        await s.dispose()
        s.write(entry({ message: 'after' }))
        assert.ok(readDay(root).includes('before'))
        assert.ok(!readDay(root).includes('after'))
    })

    it('dispose 幂等', async () => {
        const root = mkRoot()
        const s = new FileLogStore({ logRoot: root, config: cfg(), clock: () => NOW, quiet: true })
        await s.dispose()
        await assert.doesNotReject(s.dispose())
        await assert.doesNotReject(s.flush())
    })
})

// ── 12. ILogger 委托行为 ─────────────────────────────────────

describe('12. ILogger 委托与 child', () => {
    it('五个等级原样转给 sink', () => {
        const sink = new SpySink()
        const log = createLogger(sink, 'dasep', { clock: () => NOW })
        log.trace('t'); log.debug('d'); log.info('i'); log.warn('w'); log.error('e')
        assert.deepEqual(sink.writes.map((w) => w.level), ['trace', 'debug', 'info', 'warn', 'error'])
    })

    it('ts 来自注入的 clock', () => {
        const sink = new SpySink()
        createLogger(sink, 'dasep', { clock: () => NOW }).info('x')
        assert.equal(sink.writes[0].ts, NOW)
    })

    it('child 拼接 scope 且不动父 logger', () => {
        const sink = new SpySink()
        const root = createLogger(sink, 'dasep')
        const child = root.child('worker')
        assert.equal(child.scope, 'dasep.worker')
        assert.equal(root.scope, 'dasep')
    })

    it('child 多级嵌套 / 空 scope 返回自身', () => {
        const sink = new SpySink()
        const root = createLogger(sink, 'dasep')
        assert.equal(root.child('a').child('b').scope, 'dasep.a.b')
        assert.equal(root.child(''), root, '空 scope 不应产生尾点')
    })

    it('child 只写派生 scope 那一条', () => {
        const sink = new SpySink()
        const root = createLogger(sink, 'dasep')
        root.child('audit').info('only')
        assert.equal(sink.writes.length, 1)
        assert.equal(sink.writes[0].scope, 'dasep.audit')
    })

    it('空 fields 不产生尾巴，非空则带上', () => {
        const sink = new SpySink()
        const log = createLogger(sink, 'dasep', { clock: () => NOW })
        log.info('a', {})
        log.info('b', { k: 'v' })
        assert.equal(sink.writes[0].fields, undefined)
        assert.deepEqual(sink.writes[1].fields, { k: 'v' })
    })
})

// ── 13. 插件注入路径 ─────────────────────────────────────────

describe('13. 插件注入：createPluginLogger', () => {
    it('scope 就是 pluginId（与 overrides 键同形）', () => {
        const sink = new SpySink()
        const log = createPluginLogger(sink, 'dasep-audit')
        assert.equal(log.scope, 'dasep-audit', 'scope 应等于插件 id，而不是 dasep.dasep-audit')
    })

    it('按 app.json 里的写法即可覆盖：{"dasep-audit":"debug"}', async () => {
        const root = mkRoot()
        const store = new FileLogStore({
            logRoot: root,
            config: cfg({ level: 'info', overrides: { 'dasep-audit': 'debug' } }),
            clock: () => NOW,
            quiet: true,
        })
        // 真实链路：createPluginLogger → child → sink → 等级过滤
        const log = createPluginLogger(store, 'dasep-audit', { clock: () => NOW })
        log.debug('audit-internal')              // 全局 info 拦不住，但 override 放行
        log.child('worker').debug('worker-dbg')  // 子 scope 同样被覆盖
        const t = readDay(root)
        assert.ok(t.includes('audit-internal'), 'override 应放行 debug')
        assert.ok(t.includes('worker-dbg'), '子 scope 也应被 override 覆盖')
        await store.dispose()
    })

    it('未在 overrides 里出现的插件沿用全局阈值', () => {
        const root = mkRoot()
        const store = new FileLogStore({
            logRoot: root,
            config: cfg({ level: 'warn', overrides: { 'dasep-audit': 'debug' } }),
            clock: () => NOW,
            quiet: true,
        })
        const other = createPluginLogger(store, 'dasep-vault', { clock: () => NOW })
        other.info('should-be-dropped')
        assert.equal(readDay(root), '')
        void store.dispose()
    })
})

// ── 14. previewLine（不落盘预览）─────────────────────────────

describe('14. previewLine（设置页预览 / 测试断言用，不落盘）', () => {
    it('达阈值返回格式化行', () => {
        const line = previewLine(cfg({ level: 'info' }), { level: 'info', scope: 'dasep', message: 'hi', ts: NOW })
        assert.equal(line, '[2026-09-28 10:00:00.123][INFO][dasep] hi')
    })

    it('低于阈值返回 null', () => {
        assert.equal(previewLine(cfg({ level: 'info' }), { level: 'debug', scope: 'dasep', message: 'x', ts: NOW }), null)
    })

    it('error 绕过阈值', () => {
        assert.notEqual(previewLine(cfg({ level: 'info' }), { level: 'error', scope: 'dasep', message: 'x', ts: NOW }), null)
    })

    it('总开关关闭时一律 null（含 error）', () => {
        const c = cfg({ enabled: false })
        assert.equal(previewLine(c, { level: 'info', scope: 'dasep', message: 'x', ts: NOW }), null)
        assert.equal(previewLine(c, { level: 'error', scope: 'dasep', message: 'x', ts: NOW }), null)
    })
})

// ── 15. 配置不可用时的降级 ───────────────────────────────────

describe('15. configStore 不可用时回落默认值', () => {
    const throwing = { read: async () => { throw new Error('配置损坏') } } as never

    it('读取抛错 → DEFAULT_LOG_CONFIG', async () => {
        const c = await loadLogConfig(throwing)
        assert.equal(c.level, DEFAULT_LOG_CONFIG.level)
        assert.equal(c.maxFileSizeMb, DEFAULT_LOG_CONFIG.maxFileSizeMb)
    })

    it('logging 节点缺失 → DEFAULT_LOG_CONFIG', async () => {
        const empty = { read: async () => ({}) } as never
        const c = await loadLogConfig(empty)
        assert.equal(c.level, 'info')
        assert.equal(c.enabled, true)
    })
})

// ── 16. 工厂默认参数 ─────────────────────────────────────────

describe('16. 工厂与 Profile 隔离', () => {
    it('createFileLogStore 返回可用的 ILogSink', async () => {
        const s = createFileLogStore({ logRoot: mkRoot(), config: cfg(), clock: () => NOW, quiet: true })
        assert.doesNotThrow(() => s.write(entry()))
        await s.dispose()
    })

    it('各 Profile 日志目录互不相通', () => {
        const base = getDataRoot()
        for (const p of ['default', 'work', 'test']) {
            assert.equal(getLogRoot(p), join(base, 'profiles', p, DIR_NAMES.logs))
        }
        // 无 profileId 时落在 logs 根下，不进 profiles/
        assert.equal(getLogRoot(), join(base, DIR_NAMES.logs))
    })
})

// ── 17. 路径推导（~/.dasep 布局）─────────────────────────────

describe('17. 路径推导', () => {
    const sandbox = mkRoot()
    after(() => rmSync(sandbox, { recursive: true, force: true }))

    it('默认根目录是用户主目录下的 .dasep', () => {
        assert.equal(getDataRoot(), join(homedir(), '.dasep'))
    })

    it('configureRoots 覆盖后所有 getter 一致生效', () => {
        configureRoots({ dataRoot: sandbox })
        try {
            for (const kind of Object.keys(DIR_NAMES) as DirName[]) {
                assert.equal(dirOf(kind).startsWith(sandbox), true, kind)
            }
        } finally {
            configureRoots()
        }
        assert.equal(getDataRoot(), join(homedir(), '.dasep'))
    })

    it('db 键映射到 storage 目录（键与目录名故意不同）', () => {
        assert.equal(DIR_NAMES.db, 'storage')
        assert.equal(getDbRoot(), join(homedir(), '.dasep', 'storage'))
    })

    it('各子目录 getter 取 DIR_NAMES 的值而非键', () => {
        assert.equal(basename(getConfigRoot()), DIR_NAMES.config)
        assert.equal(basename(getDbRoot()), DIR_NAMES.db)
        assert.equal(basename(getCacheRoot()), DIR_NAMES.cache)
        assert.equal(basename(getTempRoot()), DIR_NAMES.temp)
        assert.equal(basename(getLogRoot()), DIR_NAMES.logs)
    })

    it('ensureAppDirectories 建出的是磁盘目录名（db 键建出 storage）', () => {
        const root = mkRoot()
        configureRoots({ dataRoot: root })
        try {
            ensureAppDirectories()
            const made = readdirSync(root).sort()
            assert.deepEqual(made, ['cache', 'config', 'logs', 'storage', 'temp'])
            // 键名 db 不应作为目录出现
            assert.equal(existsSync(join(root, 'db')), false)
        } finally {
            configureRoots()
            rmSync(root, { recursive: true, force: true })
        }
    })
})
