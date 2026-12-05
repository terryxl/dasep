/**
 * 员工/团队「孤儿目录」GC（2026-12-04 治本）。
 *
 * 背景：反复建团队/建员工 + DB 备份回滚，导致 teams/employees/workspaces employee-* 下
 * 堆了上千个「DB 里已无此 id」的死目录，从没有任何入口回收。治本 = 以 DB 活体 id 为
 * 白名单的 GC。这里锁定最关键的安全口径：**宁可漏删，绝不误删活体/团队根/新目录/有内容的目录**。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  extractOrphanId,
  isSafeStateContent,
  classifyOrphanEntry,
  collectOrphanDeletes,
  readOrphanGcMode,
  runEmployeeOrphanGc,
  DEFAULT_ORPHAN_MIN_AGE_MS,
  type OrphanEntry,
  type OrphanGcConfig,
} from '../dasep-modules/dasep-employee/backend/dist/employee-orphan-gc.js'

const UUID = 'e38be911-9ff2-49d1-874c-3004780eb470'
const UUID_LIVE = '350a7543-095e-48c9-87b5-3ae8660db844'
const UUID_FRESH = 'd7b8bc74-50bb-437d-add6-0cfb0232bf1d'

const NOW = 1_800_000_000_000
const OLD = NOW - 10 * 24 * 60 * 60 * 1000 // 10 天前

function cfg(over: Partial<OrphanGcConfig> = {}): OrphanGcConfig {
  return { nowMs: NOW, minAgeMs: DEFAULT_ORPHAN_MIN_AGE_MS, maxDeletes: 2000, liveIds: new Set([UUID_LIVE]), ...over }
}

function entry(over: Partial<OrphanEntry> = {}): OrphanEntry {
  return { name: UUID, isDir: true, mtimeMs: OLD, safeContent: true, ...over }
}

// ── 命名规则：严格防误删 ────────────────────────────────────────────────
test('extractOrphanId：状态根只认 UUID，workspaces 根只认 employee-<UUID>', () => {
  assert.equal(extractOrphanId('team-state', UUID), UUID)
  assert.equal(extractOrphanId('employee-state', UUID), UUID)
  assert.equal(extractOrphanId('employee-workspace', `employee-${UUID}`), UUID)
  // 团队根（按名字命名，可能手配到真实项目盘）、备份、骨架、中文名、普通文件一律不碰
  for (const bad of ['team-云栖软件交付团队', `team-${UUID}.bak-20261204`, 'inbox', 'work', 'deliverables', 'archive', 'WORKSPACE.md', 'SELF.md', '../etc', 'a/b', '']) {
    assert.equal(extractOrphanId('employee-workspace', bad), null, `workspaces 根不该认 ${bad}`)
  }
  for (const bad of ['team-云栖软件交付团队', 'not-a-uuid', `${UUID}.bak`, 'README.md', '..', '']) {
    assert.equal(extractOrphanId('team-state', bad), null, `team-state 根不该认 ${bad}`)
  }
  assert.equal(extractOrphanId('employee-workspace', 'employee-not-a-uuid'), null)
  assert.equal(extractOrphanId('employee-workspace', `employee-${UUID}-extra`), null)
})

// ── 内容安全：有子目录/杂项文件绝不 GC ───────────────────────────────────
test('isSafeStateContent：空 / 纯状态文件可删，子目录与非状态文件必须拦下', () => {
  assert.equal(isSafeStateContent([]), true)
  assert.equal(isSafeStateContent([{ name: 'TEAM.md', isDir: false }]), true)
  assert.equal(isSafeStateContent([{ name: 'SELF.md', isDir: false }, { name: 'SELF.manual-lock.json', isDir: false }]), true)
  assert.equal(isSafeStateContent([{ name: `${UUID}.md`, isDir: false }]), true)
  assert.equal(isSafeStateContent([{ name: 'src', isDir: true }]), false)        // 子目录（工程产物）
  assert.equal(isSafeStateContent([{ name: 'index.html', isDir: false }]), false) // 杂项文件
  assert.equal(isSafeStateContent([{ name: 'package.json', isDir: false }]), false)
})

// ── 单条判据 ────────────────────────────────────────────────────────────
test('classifyOrphanEntry：活体/坏名/文件/太新/内容不安全全部 keep，只有死 id 且安全才 delete', () => {
  assert.equal(classifyOrphanEntry('employee-state', entry(), cfg()), 'delete')
  assert.equal(classifyOrphanEntry('employee-state', entry({ name: UUID_LIVE }), cfg()), 'keep-live')
  assert.equal(classifyOrphanEntry('employee-state', entry({ name: 'team-中文' }), cfg()), 'keep-bad-name')
  assert.equal(classifyOrphanEntry('employee-state', entry({ isDir: false }), cfg()), 'keep-not-dir')
  assert.equal(classifyOrphanEntry('employee-state', entry({ mtimeMs: NOW - 1000 }), cfg()), 'keep-too-fresh')
  assert.equal(classifyOrphanEntry('employee-state', entry({ safeContent: false }), cfg()), 'keep-unsafe-content')
})

// ── 单次上限 + verdict 统计 ─────────────────────────────────────────────
test('collectOrphanDeletes：单次上限生效，超出记 keep-over-limit', () => {
  const entries = [UUID, UUID_FRESH, 'aaaa1111-1111-1111-1111-111111111111'].map((n, i) => entry({ name: n, mtimeMs: OLD - i }))
  const plan = collectOrphanDeletes('team-state', entries, cfg({ maxDeletes: 2 }))
  assert.equal(plan.names.length, 2)
  assert.equal(plan.verdicts['keep-over-limit'], 1)
  assert.equal(plan.verdicts['delete'], 2)
  assert.equal(plan.verdicts['keep-over-limit'] + plan.verdicts['delete'], 3)
})

// ── 开关解析 ────────────────────────────────────────────────────────────
test('readOrphanGcMode：默认 clean，off/report 显式切换', () => {
  assert.equal(readOrphanGcMode({}), 'clean')
  assert.equal(readOrphanGcMode({ DASEP_EMPLOYEE_ORPHAN_GC: 'off' }), 'off')
  assert.equal(readOrphanGcMode({ DASEP_EMPLOYEE_ORPHAN_GC: 'REPORT' }), 'report')
  assert.equal(readOrphanGcMode({ DASEP_EMPLOYEE_ORPHAN_GC: 'garbage' }), 'clean')
})

// ── IO 层：db stub（只验 abort / mode 分支，不触碰真实 ~/.dasep 目录）──────
function fakeDb(opts: { teams?: string[]; employees?: string[]; fail?: boolean } = {}): {
  query: (sql: string) => Promise<{ id: string }[]>
} {
  const teams = opts.teams ?? [UUID_LIVE]
  const employees = opts.employees ?? [UUID_LIVE]
  return {
    query: async (sql: string) => {
      if (opts.fail) throw new Error('DB 未就绪')
      if (sql.includes('dasep_team')) return teams.map((id) => ({ id }))
      return employees.map((id) => ({ id }))
    },
  }
}

test('runEmployeeOrphanGc：DB 查询失败 → 整轮 abort，一个目录都不删', async () => {
  const r = await runEmployeeOrphanGc(fakeDb({ fail: true }) as never, { mode: 'clean' })
  assert.equal(r.aborted, true)
  assert.match(r.abortReason, /白名单查询失败/)
  assert.equal(r.deleted, 0)
})

test('runEmployeeOrphanGc：员工白名单为空 → 视为 DB 未就绪整轮 abort', async () => {
  const r = await runEmployeeOrphanGc(fakeDb({ employees: [], teams: [UUID_LIVE] }) as never, { mode: 'clean' })
  assert.equal(r.aborted, true)
  assert.match(r.abortReason, /未就绪/)
  assert.equal(r.deleted, 0)
})

test('runEmployeeOrphanGc：mode=off 直接跳过', async () => {
  const r = await runEmployeeOrphanGc(fakeDb() as never, { mode: 'off' })
  assert.equal(r.mode, 'off')
  assert.equal(r.deleted, 0)
  assert.equal(r.roots.length, 0)
})

test('runEmployeeOrphanGc：team 白名单为空 → 只跳过 teams 根，不整轮 abort', async () => {
  const r = await runEmployeeOrphanGc(fakeDb({ teams: [], employees: [UUID_LIVE] }) as never, { mode: 'report' })
  assert.equal(r.aborted, false)
  assert.equal(r.roots.filter((x) => x.kind === 'team-state')[0]!.scanned, 0)
  assert.ok(r.warnings.some((w) => w.includes('跳过 teams 根')))
})

// ── 组合：孤儿 + 活体 + 团队根 + 新目录 + 不安全内容混在一个根里 ─────────
test('组合：workspaces 根里只删「死 id、够老、内容安全」的那一个', () => {
  const wsEntries: OrphanEntry[] = [
    { ...entry(), name: `employee-${UUID_LIVE}` },                                    // 活体
    { ...entry(), name: `employee-${UUID}` },                                        // 该删
    { ...entry(), name: `employee-${UUID_FRESH}`, mtimeMs: NOW - 60_000 },          // 太新
    { ...entry(), name: 'employee-aaaa2222-2222-2222-2222-222222222222', safeContent: false }, // 内容不安全
    { ...entry(), name: 'team-云栖软件交付团队' },                                    // 团队根，绝不能碰
    { ...entry(), name: `team-${UUID}.bak-20261204` },                              // 备份，绝不能碰
  ]
  const plan = collectOrphanDeletes('employee-workspace', wsEntries, cfg())
  assert.deepEqual(plan.names, [`employee-${UUID}`])
  assert.equal(plan.verdicts['keep-live'], 1)
  assert.equal(plan.verdicts['keep-too-fresh'], 1)
  assert.equal(plan.verdicts['keep-unsafe-content'], 1)
  assert.equal(plan.verdicts['keep-bad-name'], 2) // team 根 + 备份
})

test('真实 fs：空目录 / 纯 md 目录 → safe；含 index.html 或子目录 → unsafe', () => {
  const root = mkdtempSync(join(tmpdir(), 'dasep-gc-'))
  try {
    const empty = join(root, 'empty'); mkdirSync(empty)
    const pure = join(root, 'pure'); mkdirSync(pure); writeFileSync(join(pure, 'SELF.md'), 'x')
    const mixed = join(root, 'mixed'); mkdirSync(mixed); writeFileSync(join(mixed, 'index.html'), 'x')
    const nested = join(root, 'nested'); mkdirSync(nested); mkdirSync(join(nested, 'src'))
    const scan = (p: string) => isSafeStateContent(
      readdirSync(p, { withFileTypes: true }).map((d) => ({ name: String(d.name), isDir: d.isDirectory() })),
    )
    assert.equal(existsSync(empty), true)
    assert.equal(scan(empty), true)
    assert.equal(scan(pure), true)
    assert.equal(scan(mixed), false)
    assert.equal(scan(nested), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// mtime 保护：刚建的目录（mtime≈now）在 24h 宽限内不删
test('mtime 宽限：mtime 距今 < 24h 的孤儿不删，=24h 边界可删', () => {
  const c = cfg()
  assert.equal(classifyOrphanEntry('employee-state', entry({ mtimeMs: NOW - c.minAgeMs + 1 }), c), 'keep-too-fresh')
  assert.equal(classifyOrphanEntry('employee-state', entry({ mtimeMs: NOW - c.minAgeMs }), c), 'delete')
  assert.equal(classifyOrphanEntry('employee-state', entry({ mtimeMs: NOW - c.minAgeMs - 1 }), c), 'delete')
})
