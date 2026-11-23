/**
 * 本地默认审批策略（`config/business-approval.json`）的加载与编译。
 *
 * 跑法：`pnpm build:common && node --test tests/business-approval-config.test.ts`
 *
 * 守的是三件事：
 *   1. 仓库模板能编译成**与云端同形**的 `ApprovalPolicyDto`（写类建单、只读放行）；
 *   2. 本地「自己审自己」是 `user:current`（建单），**不是** `user:self`（同轮确认）；
 *   3. 读文件永不抛：坏 JSON / 缺文件 / 结构不符一律降级，且降级后写类**仍然建单**。
 */

import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

import {
    LOCAL_SELF_APPROVER,
    SELF_CONFIRM_APPROVER,
    builtinBusinessApprovalConfig,
    businessApprovalPolicy,
    approvalOverridesPath,
    compileApprovalPolicy,
    configureRoots,
    decideApproval,
    getDataRoot,
    loadApprovalOverrides,
    loadBusinessApprovalConfig,
    normalizeBusinessApprovalConfig,
    removeApprovalOverrides,
    resetApprovalOverridesCache,
    resetBusinessApprovalConfigCache,
    saveApprovalOverrides,
    selfConfirmOf,
} from '@dasep-ai/common'

/** 仓库根的 `config/business-approval.json`（真源模板）。 */
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const templatePath = join(repo, 'config', 'business-approval.json')

const dirs: string[] = []
after(() => {
    for (const d of dirs) {
        try {
            rmSync(d, { recursive: true, force: true })
        } catch {
            /* 临时目录清理失败不影响结论 */
        }
    }
    resetBusinessApprovalConfigCache()
})

/** 在临时目录写一份策略文件，返回路径。 */
function tempConfig(content: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-cfg-'))
    dirs.push(dir)
    const file = join(dir, 'business-approval.json')
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8')
    return file
}

/** 目录反查桩：`toolId` → verb / risk。 */
function catalogOf(entries: Record<string, { verb: 'query' | 'create' | 'update' | 'delete' | 'export' | 'approve' | 'exec'; risk: 'low' | 'medium' | 'high' }>) {
    return {
        lookupOperation(toolId: string) {
            const hit = entries[toolId]
            if (hit === undefined) return undefined
            return { connectorId: toolId.split('.')[0] ?? 'sys', action: toolId, verb: hit.verb, risk: hit.risk }
        },
    }
}

describe('1. 仓库模板可编译成契约同形的策略', () => {
    const raw = JSON.parse(readFileSync(templatePath, 'utf8'))
    const config = normalizeBusinessApprovalConfig(raw)
    it('模板结构合法（归一化不为 null）', () => {
        assert.notEqual(config, null, 'config/business-approval.json 结构不符，加载器会降级')
    })

    it('编译产物带头部与 version 戳', () => {
        assert.notEqual(config, null)
        const policy = compileApprovalPolicy(config!, { revision: 'catalog-r1', fetchedAt: '2026-11-23T00:00:00.000Z' })
        assert.equal(policy.merchantId, 'local')
        assert.equal(policy.userId, 'local-user')
        assert.equal(policy.revision, 'catalog-r1')
        assert.ok(policy.policyRevision !== undefined && policy.policyRevision.startsWith('local-policy-'))
        assert.equal(policy.defaultAction, 'pass', '默认动作不能是 approve（会死锁）')
        assert.deepEqual(policy.notify, { channels: ['desktop'], remindAfter: '2h' })
    })

    it('写类默认建单、只读默认放行', () => {
        assert.notEqual(config, null)
        const policy = compileApprovalPolicy(config!)
        const hits = policy.rules.map((r) => `${r.action}:${r.match.verb?.join(',')}`)
        assert.ok(policy.rules.every((r) => r.action === 'approve' || r.action === 'pass'), `不应出现其它动作: ${hits.join(' | ')}`)
        for (const verb of ['create', 'update', 'delete'] as const) {
            const rule = policy.rules.find((r) => r.ruleId === `local-default-${verb}`)
            assert.equal(rule?.action, 'approve', `${verb} 应默认建单`)
            assert.equal(rule?.approver?.resolve, LOCAL_SELF_APPROVER, `${verb} 的审核人应是本人（建单）`)
        }
        assert.equal(policy.rules.find((r) => r.ruleId === 'local-default-query'), undefined, 'query=pass 不该生成规则')
        assert.equal(policy.rules.find((r) => r.ruleId === 'local-default-export'), undefined, 'export=pass 不该生成规则')
    })
})

describe('2. 判定：同一份策略喂给 decideApproval', () => {
    const policy = businessApprovalPolicy({ file: templatePath, revision: 'catalog-r1', fetchedAt: '2026-11-23T00:00:00.000Z' })
    const catalog = catalogOf({
        'sys.orders.list': { verb: 'query', risk: 'low' },
        'sys.orders.update': { verb: 'update', risk: 'medium' },
        'sys.orders.delete': { verb: 'delete', risk: 'high' },
        'sys.orders.create': { verb: 'create', risk: 'medium' },
        'sys.orders.export': { verb: 'export', risk: 'high' },
        'sys.orders.export-low': { verb: 'export', risk: 'low' },
    })

    it('只读放行', () => {
        const v = decideApproval(policy, { subject: { kind: 'operation', toolId: 'sys.orders.list' }, catalog })
        assert.equal(v.action, 'pass')
        assert.equal(v.rule, undefined)
    })

    it('修改 / 删除建单，审核人 = 本人', () => {
        for (const toolId of ['sys.orders.update', 'sys.orders.delete']) {
            const v = decideApproval(policy, { subject: { kind: 'operation', toolId }, catalog })
            assert.equal(v.action, 'approve', toolId)
            assert.equal(v.rule?.approver?.resolve, LOCAL_SELF_APPROVER, toolId)
        }
    })

    it('高风险导出建单、低风险导出放行（rules 覆盖 defaults）', () => {
        const high = decideApproval(policy, { subject: { kind: 'operation', toolId: 'sys.orders.export' }, catalog })
        assert.equal(high.action, 'approve')
        assert.equal(high.rule?.ruleId, 'local-export-high-approve')
        const low = decideApproval(policy, { subject: { kind: 'operation', toolId: 'sys.orders.export-low' }, catalog })
        assert.equal(low.action, 'pass')
    })

    it('中风险导出同样建单（规则 match.risk = medium + high）', () => {
        // 2026-11-23：模板原写 `risk: ['high']`，而导出的默认风险是 low
        // ⇒ 这条规则在真实目录里**永不命中**，等于一句写在配置文件里的谎话。
        // 现在改成 medium + high：契约把导出标为中/高风险时才拦（默认仍放行，不是无脑全拦）。
        const medium = catalogOf({ 'sys.orders.export-mid': { verb: 'export', risk: 'medium' } })
        const v = decideApproval(policy, { subject: { kind: 'operation', toolId: 'sys.orders.export-mid' }, catalog: medium })
        assert.equal(v.action, 'approve')
        assert.equal(v.rule?.ruleId, 'local-export-high-approve')
        assert.equal(v.rule?.approver?.resolve, LOCAL_SELF_APPROVER)
    })

    it('目录 risk 与 defaults 的标注不一致时，规则仍命中（防「静默放行」回归）', () => {
        // 2026-11-20 踩过：`defaults.update.risk='medium'` 曾进 match，而目录写类一律 high
        // ⇒ 规则不命中 ⇒ defaultAction=pass ⇒ 修改**直接被放行**。风险等级只是标注，不参与命中。
        const catalogHigh = catalogOf({ 'sys.orders.update': { verb: 'update', risk: 'high' } })
        const v = decideApproval(policy, { subject: { kind: 'operation', toolId: 'sys.orders.update' }, catalog: catalogHigh })
        assert.equal(v.action, 'approve', '写类无论目录给什么风险等级都必须走审')
        assert.equal(v.rule?.ruleId, 'local-default-update')
        assert.equal(policy.rules.find((r) => r.ruleId === 'local-default-update')?.match.risk, undefined, 'match 不该带 risk')
    })

    it('目录缺失（无 catalog ref）时 L4 不命中 ⇒ 退 defaultAction=pass，不瞎拦', () => {
        const v = decideApproval(policy, { subject: { kind: 'operation', toolId: 'sys.unknown.delete' } })
        assert.equal(v.action, 'pass')
    })
})

describe('3. 本地「自己审自己」必须建单，不能降级成同轮确认', () => {
    const config = builtinBusinessApprovalConfig()
    it('审核人约定值是 user:current，而不是 self-confirm 的 user:self', () => {
        assert.equal(config.approvers['self']?.resolve, LOCAL_SELF_APPROVER)
        assert.notEqual(LOCAL_SELF_APPROVER, SELF_CONFIRM_APPROVER)
    })

    it('修改（即使规则写成本人）也不会走同轮确认', () => {
        const policy = compileApprovalPolicy(config)
        const rule = policy.rules.find((r) => r.ruleId === 'local-default-update')
        assert.notEqual(rule, undefined)
        const target = selfConfirmOf(rule!, { kind: 'operation', toolId: 'sys.orders.update' }, { id: 'R-1', patch: {} }, 'update')
        assert.equal(target, undefined, 'update 被 FORCED_APPROVE_VERBS 强制回落到审批单')
    })

    it('防回归：若有人把 update 写成 user:self，仍被强制回落到审批单', () => {
        const selfRule = {
            action: 'approve',
            rule: { approver: { resolve: SELF_CONFIRM_APPROVER }, match: { verb: ['update'] } },
        }
        assert.equal(selfConfirmOf(selfRule, { kind: 'operation', toolId: 'sys.orders.update' }, { id: 'R-1' }, 'update'), undefined)
        // 对照：新增仍可走同轮确认（证明上面那条是 verb 强制的，不是策略写法凑巧）
        assert.notEqual(selfConfirmOf({ ...selfRule, rule: { approver: { resolve: SELF_CONFIRM_APPROVER }, match: { verb: ['create'] } } }, { kind: 'operation', toolId: 'sys.orders.create' }, { title: 'X' }, 'create'), undefined)
    })
})

describe('4. 读文件：mtime 热更 / 坏文件降级 / 永不抛', () => {
    it('改文件后下一次读取即生效（不需要重启）', () => {
        const file = tempConfig({
            version: 1,
            identity: { merchantId: 'local', departmentId: 'local', userId: 'local-user' },
            approvers: { self: { resolve: LOCAL_SELF_APPROVER, timeout: '24h', onTimeout: 'reject' } },
            defaults: { update: { decision: 'pass', risk: 'medium' } },
            rules: [],
            fallback: { unlistedWriteLike: 'approve' },
        })
        const first = loadBusinessApprovalConfig({ file, refresh: true })
        assert.equal(first.defaults.update?.decision, 'pass')

        // 改内容 + 把 mtime 明确推进一秒（同一毫秒内写入时 mtime 可能不变，真实手改不会）
        const next = JSON.parse(readFileSync(file, 'utf8'))
        next.defaults.update = { decision: 'approve', approver: 'self', risk: 'medium' }
        writeFileSync(file, JSON.stringify(next, null, 2), 'utf8')
        const stamp = new Date(Date.now() + 1000)
        utimesSync(file, stamp, stamp)

        const second = loadBusinessApprovalConfig({ file })
        assert.equal(second.defaults.update?.decision, 'approve', '手改未生效（mtime 缓存没失效）')
    })

    it('坏 JSON → 降级到内置默认，写类仍建单', () => {
        const file = tempConfig('{ broken')
        const config = loadBusinessApprovalConfig({ file, refresh: true })
        assert.equal(config.defaults.update?.decision, 'approve')
        assert.equal(config.identity.merchantId, 'local')
    })

    it('缺文件 → 降级，不抛', () => {
        const config = loadBusinessApprovalConfig({ file: join(tmpdir(), 'dasep-not-there-xyz.json'), refresh: true })
        assert.equal(config.defaults.delete?.decision, 'approve')
    })

    it('未知 version → 整份降级（不猜新字段语义）', () => {
        const file = tempConfig({ version: 2, identity: { merchantId: 'x', departmentId: 'x', userId: 'x' } })
        const config = loadBusinessApprovalConfig({ file, refresh: true })
        assert.equal(config.version, 1)
        assert.equal(config.identity.merchantId, 'local')
    })

    it('approve 指向不存在的审核人 → 整份降级（否则建单必 fail-closed）', () => {
        const file = tempConfig({
            version: 1,
            identity: { merchantId: 'local', departmentId: 'local', userId: 'local-user' },
            approvers: { boss: { resolve: 'role:admin', timeout: '24h', onTimeout: 'reject' } },
            defaults: { delete: { decision: 'approve', approver: 'ghost', risk: 'high' } },
            rules: [],
            fallback: { unlistedWriteLike: 'approve' },
        })
        const config = loadBusinessApprovalConfig({ file, refresh: true })
        assert.equal(config.defaults.delete?.approver, 'self', '应降级到内置默认（approver=self）')
    })
})

describe('5. 兜底与放宽：删掉的 verb 仍然建单，显式 pass 才能放宽', () => {
    it('defaults 没有 exec ⇒ 兜底规则仍判 approve', () => {
        const file = tempConfig({
            version: 1,
            identity: { merchantId: 'local', departmentId: 'local', userId: 'local-user' },
            approvers: { self: { resolve: LOCAL_SELF_APPROVER, timeout: '24h', onTimeout: 'reject' } },
            defaults: { query: { decision: 'pass' }, update: { decision: 'approve', approver: 'self' } },
            rules: [],
            fallback: { unlistedWriteLike: 'approve' },
        })
        const policy = businessApprovalPolicy({ file, revision: 'r1' })
        const fallback = policy.rules.find((r) => r.ruleId === 'local-fallback-write-like')
        assert.notEqual(fallback, undefined)
        assert.equal(fallback?.action, 'approve')
        assert.ok(fallback?.match.verb?.includes('exec'), '兜底应覆盖未配置的写类 verb')
        assert.ok(fallback?.match.verb?.includes('delete'))
        assert.equal(fallback?.match.verb?.includes('query'), false, '兜底不该覆盖只读')
    })

    it('rules 里显式 pass 可以放宽某条默认（短路在前）', () => {
        const policy = compileApprovalPolicy({
            ...builtinBusinessApprovalConfig(),
            rules: [{
                ruleId: 'allow-import-low',
                level: 'tenant',
                match: { layer: 'L3', action: 'orders.import', params: { 'rows|lte': 10 } },
                action: 'pass',
                reason: '小批量导入免审',
            }],
        })
        const v = decideApproval(policy, {
            subject: { kind: 'operation', toolId: 'sys.orders.import' },
            args: { rows: 5 },
            catalog: { lookupOperation: () => ({ connectorId: 'sys', action: 'orders.import', verb: 'create', risk: 'medium' }) },
        })
        assert.equal(v.action, 'pass')
        assert.equal(v.rule?.ruleId, 'allow-import-low')
    })
})

describe('7. 系统 / 表单级自定义档位（四档：默认 / 强制审核 / 不审核 / 直接拒绝）', () => {
    const catalog = catalogOf({
        'sys.orders.update': { verb: 'update', risk: 'medium' },
        'sys.orders.delete': { verb: 'delete', risk: 'high' },
        'sys.orders.export': { verb: 'export', risk: 'high' },
        'sys.orders.list': { verb: 'query', risk: 'low' },
    })

    it('「不审核」压过默认的建单', () => {
        const policy = businessApprovalPolicy({ file: templatePath, overrides: [{ toolId: 'sys.orders.update', effect: 'pass' }] })
        const v = decideApproval(policy, { subject: { kind: 'operation', toolId: 'sys.orders.update' }, catalog })
        assert.equal(v.action, 'pass')
        assert.equal(v.rule?.ruleId, 'local-override:sys.orders.update', '必须是自定义规则命中（第一条）')
    })

    it('「强制审核」压过默认的放行（用导出验证）', () => {
        const policy = businessApprovalPolicy({ file: templatePath, overrides: [{ toolId: 'sys.orders.export', effect: 'approve' }] })
        const v = decideApproval(policy, { subject: { kind: 'operation', toolId: 'sys.orders.export' }, catalog })
        assert.equal(v.action, 'approve')
        assert.equal(v.rule?.approver?.resolve, LOCAL_SELF_APPROVER, '本地自定义审核人也是本人')
    })

    it('自定义档位排在 config rules 之前（压过导出高风险规则）', () => {
        const policy = businessApprovalPolicy({ file: templatePath, overrides: [{ toolId: 'sys.orders.export', effect: 'pass' }] })
        const v = decideApproval(policy, { subject: { kind: 'operation', toolId: 'sys.orders.export' }, catalog })
        assert.equal(v.action, 'pass')
        assert.equal(v.rule?.ruleId, 'local-override:sys.orders.export')
    })

    it('「直接拒绝」= block 且 mandatory', () => {
        const policy = businessApprovalPolicy({ file: templatePath, overrides: [{ toolId: 'sys.orders.delete', effect: 'block' }] })
        const v = decideApproval(policy, { subject: { kind: 'operation', toolId: 'sys.orders.delete' }, catalog })
        assert.equal(v.action, 'block')
        assert.equal(v.rule?.mandatory, true)
    })

    it('只影响被设的那个按钮，别的写类照旧建单', () => {
        const policy = businessApprovalPolicy({ file: templatePath, overrides: [{ toolId: 'sys.orders.update', effect: 'pass' }] })
        const other = decideApproval(policy, { subject: { kind: 'operation', toolId: 'sys.orders.delete' }, catalog })
        assert.equal(other.action, 'approve')
        assert.equal(other.rule?.ruleId, 'local-default-delete')
    })

    it('超集写操作一次性生效（一个系统多个按钮）', () => {
        const policy = businessApprovalPolicy({
            file: templatePath,
            overrides: [
                { toolId: 'sys.orders.update', effect: 'pass' },
                { toolId: 'sys.orders.delete', effect: 'block' },
            ],
        })
        assert.equal(decideApproval(policy, { subject: { kind: 'operation', toolId: 'sys.orders.update' }, catalog }).action, 'pass')
        assert.equal(decideApproval(policy, { subject: { kind: 'operation', toolId: 'sys.orders.delete' }, catalog }).action, 'block')
    })

    it('档位进 policyRevision（改档位 = 换版本，热更才能被发现）', () => {
        const base = businessApprovalPolicy({ file: templatePath })
        const one = businessApprovalPolicy({ file: templatePath, overrides: [{ toolId: 'sys.orders.update', effect: 'pass' }] })
        assert.notEqual(base.policyRevision, one.policyRevision)
        assert.ok(one.policyRevision.startsWith(base.policyRevision), '自定义哈希应追加在默认版本之后')
    })
})

describe('8. 未配置的写类必须审核（catch-all），查询 / 查看 / 导出不被拦', () => {
    const file = tempConfig({
        version: 1,
        identity: { merchantId: 'local', departmentId: 'local', userId: 'local-user' },
        approvers: { self: { resolve: LOCAL_SELF_APPROVER, timeout: '24h', onTimeout: 'reject' } },
        // 只写了 query（pass）+ delete（approve），create / update / exec 都没写
        defaults: { query: { decision: 'pass' }, delete: { decision: 'approve', approver: 'self' } },
        rules: [],
        fallback: { unlistedWriteLike: 'approve' },
    })
    const policy = businessApprovalPolicy({ file })

    it('defaults 里漏写的写类被 catch-all 兜住（create / update）', () => {
        const rule = policy.rules.find((r) => r.ruleId === 'local-catch-all-write')
        assert.notEqual(rule, undefined, '漏写的写类必须有一条兜底规则')
        assert.equal(rule?.action, 'approve')
        assert.ok(rule?.match.verb?.includes('create'))
        assert.ok(rule?.match.verb?.includes('update'))
    })

    it('catch-all 永不覆盖 query / export', () => {
        const rule = policy.rules.find((r) => r.ruleId === 'local-catch-all-write')
        assert.equal(rule?.match.verb?.includes('query'), false)
        assert.equal(rule?.match.verb?.includes('export'), false)
    })

    it('显式写了 pass 的 verb 不会被 catch-all 抢走', () => {
        assert.equal(policy.rules.find((r) => r.ruleId === 'local-catch-all-write')?.match.verb?.includes('query'), false)
        const v = decideApproval(policy, {
            subject: { kind: 'operation', toolId: 'sys.orders.list' },
            catalog: catalogOf({ 'sys.orders.list': { verb: 'query', risk: 'low' } }),
        })
        assert.equal(v.action, 'pass')
    })

    it('defaults 全写时不会多出 catch-all 规则', () => {
        const full = businessApprovalPolicy({ file: templatePath })
        assert.equal(full.rules.find((r) => r.ruleId === 'local-catch-all-write')?.match.verb?.includes('create'), undefined)
    })
})

describe('9. 自定义档位文件：一系统一 JSON、mtime 热改、坏文件整体忽略', () => {
    it('写进去 → 读回来 → 手改文件后热更', () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-ov-'))
        dirs.push(dir)
        const prevRoot = getDataRoot()
        configureRoots({ dataRoot: dir })
        try {
            resetApprovalOverridesCache()
            saveApprovalOverrides('sys-a', { 'sys-a.orders.delete': 'block' })
            const loaded = loadApprovalOverrides('sys-a', { refresh: true })
            assert.equal(loaded?.systemId, 'sys-a')
            assert.equal(loaded?.ops['sys-a.orders.delete'], 'block')
            assert.equal(loaded?.ops['sys-a.orders.update'], undefined, '没设的键不该被写');

            // 手改文件（模拟用户直接编辑），mtime 推进 1 秒
            const p = approvalOverridesPath('sys-a')
            writeFileSync(p, JSON.stringify({ version: 1, systemId: 'sys-a', ops: { 'sys-a.orders.update': 'pass' } }), 'utf8')
            const stamp = new Date(Date.now() + 1000)
            utimesSync(p, stamp, stamp)
            const again = loadApprovalOverrides('sys-a')
            assert.equal(again?.ops['sys-a.orders.update'], 'pass', '手改没生效（mtime 缓存没失效）')
            assert.equal(again?.ops['sys-a.orders.delete'], undefined, '整份文件替换语义：旧键应消失')

            // 不同系统互不影响
            assert.equal(loadApprovalOverrides('sys-b', { refresh: true }), undefined)
        } finally {
            configureRoots({ dataRoot: prevRoot })
            resetApprovalOverridesCache()
        }
    })

    it('坏文件 → 整个系统当没配置（不抛、不半信半疑）', () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-ov-bad-'))
        dirs.push(dir)
        const prevRoot = getDataRoot()
        configureRoots({ dataRoot: dir })
        try {
            resetApprovalOverridesCache()
            const p = approvalOverridesPath('sys-bad')
            // 目录可能不存在：save 一次建目录再写坏内容
            saveApprovalOverrides('sys-bad', {})
            writeFileSync(p, '{ not json', 'utf8')
            assert.equal(loadApprovalOverrides('sys-bad', { refresh: true }), undefined)
        } finally {
            configureRoots({ dataRoot: prevRoot })
            resetApprovalOverridesCache()
        }
    })

    it('非法档位不许落盘（否则会静默变成"跟随默认"）', () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-ov-invalid-'))
        dirs.push(dir)
        const prevRoot = getDataRoot()
        configureRoots({ dataRoot: dir })
        try {
            resetApprovalOverridesCache()
            assert.throws(() => saveApprovalOverrides('sys-c', { 'sys-c.orders.update': 'allow' as unknown as 'pass' }))
        } finally {
            configureRoots({ dataRoot: prevRoot })
            resetApprovalOverridesCache()
        }
    })

    it('删系统时同步删掉档位文件（同名系统重建不能"复活旧档位"）', () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-approval-ov-del-'))
        dirs.push(dir)
        const prevRoot = getDataRoot()
        configureRoots({ dataRoot: dir })
        try {
            resetApprovalOverridesCache()
            saveApprovalOverrides('sys-del', { 'sys-del.orders.delete': 'block' })
            assert.equal(removeApprovalOverrides('sys-del'), true, '文件存在时应删掉并回 true')
            assert.equal(loadApprovalOverrides('sys-del', { refresh: true }), undefined)
            assert.equal(removeApprovalOverrides('sys-del'), false, '没有文件时回 false（不算错）')
        } finally {
            configureRoots({ dataRoot: prevRoot })
            resetApprovalOverridesCache()
        }
    })
})

describe('6. 版本戳：同内容恒等，便于热更与追溯', () => {
    it('同一份配置两次编译的 policyRevision 相同', () => {
        const a = businessApprovalPolicy({ file: templatePath, revision: 'catalog-r1', fetchedAt: '2026-11-23T00:00:00.000Z' })
        resetBusinessApprovalConfigCache()
        const b = businessApprovalPolicy({ file: templatePath, revision: 'catalog-r1', fetchedAt: '2026-11-23T00:00:00.000Z' })
        assert.equal(a.policyRevision, b.policyRevision)
        assert.equal(a.revision, b.revision)
    })

    it('配置里显式 policyRevision 优先于内容哈希', () => {
        const file = tempConfig({
            version: 1,
            policyRevision: 'local-policy-pinned',
            identity: { merchantId: 'local', departmentId: 'local', userId: 'local-user' },
            approvers: { self: { resolve: LOCAL_SELF_APPROVER, timeout: '24h', onTimeout: 'reject' } },
            defaults: {},
            rules: [],
            fallback: { unlistedWriteLike: 'approve' },
        })
        const policy = businessApprovalPolicy({ file })
        assert.equal(policy.policyRevision, 'local-policy-pinned')
    })
})
