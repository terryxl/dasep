/**
 * 员工 / 团队「孤儿目录」GC（2026-12-04 治本）。
 *
 * ## 问题
 * 每次 provisionTeam / 建员工都用 randomUUID 生成一套全新 id，三处目录随之产生：
 * ```
 * <资源根>/employee/teams/<teamId>/          TEAM.md + 成员 <employeeId>.md
 * <资源根>/employee/employees/<employeeId>/  SELF.md
 * <资源根>/workspaces/employee-<employeeId>/ 单聊 cwd（可空）
 * ```
 * 正常删除链路已经会把它们清掉：`employee/remove` → `removeEmployeeStateDir` +
 * `purgeEmployee`（清 workspaces + 群内成员记忆）；`teamRemove` → `removeTeamStateDir` +
 * `purgeTeam`。**缺口在删除 RPC 之外**：数据库被备份回滚 / 重置 / 手工改库后，旧 id
 * 从没走过删除 RPC，这些目录就成了「没有活体、也没有任何入口能再删」的永久孤儿。
 * 实测曾出现 teams 479 / employees 426 / workspaces employee-* 133，而 DB 只有 1 团队 6 员工。
 *
 * ## 治本：以 DB 活体 id 为白名单的 GC（启动时跑一次）
 * 一个 teamId / employeeId 唯一对应一个目录这条设计不变；GC 只回收「DB 里已经不存在」
 * 那批死 id 留下的空壳。删除当下清不掉、或 DB 重置产生的残留，重启后自动收敛。
 *
 * ## 安全闸（层层收窄，任何一条不满足都不删）
 * 1. **白名单非空**：`dasep_employee` 查不到任何 id（内置 Lead 一定存在，空 = DB 没就绪）
 *    → 整轮 abort，一个目录都不删；`dasep_team` 为空 → 跳过 teams 根。
 * 2. **命名严格**：只认 UUID 目录（`team-state` / `employee-state` 根）或
 *    `employee-<UUID>`（`workspaces` 根）。`team-*` 团队根、`.bak-*` 备份、骨架目录、
 *    中文名/手配目录、任何文件一律不碰（团队根按名字命名、可能手配到真实项目盘，绝不 GC）。
 * 3. **时间宽限**：mtime 距今 < 24h 的目录跳过，防「目录刚建、DB 事务还没提交」的竞态误删。
 * 4. **内容安全**：目录内有子目录或任何非状态文件（非 `*.md` / `*.manual-lock.json`）→ 跳过并
 *    warn，交人工确认。空目录 / 纯状态文件的孤儿才删。
 * 5. **单次上限**：默认 2000，超出的留下轮（下次启动再收敛）。
 * 6. **路径二次校验**：删前 resolve 后必须仍是指定的一级子目录，防穿越。
 * 7. **逐条日志**：每个删除 / 跳过都留痕，可审计。
 *
 * ## 开关（环境变量，不引入 config.yml 顶层键，避免动 DesktopConfig schema）
 * - `DASEP_EMPLOYEE_ORPHAN_GC=off`    不跑
 * - `DASEP_EMPLOYEE_ORPHAN_GC=report` 只扫描报告、不删（用于验收 / 观察历史残留）
 * - 未设置 / 其它值                   clean（默认，治本：自动回收）
 *
 * 纯判据（extractOrphanId / classifyOrphanEntry / collectOrphanDeletes /
 * isSafeStateContent）零 IO、可单测；IO 与删除都在 runEmployeeOrphanGc 里。
 */
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { getDefaultLogger, type IAppDb } from '@dasep-ai/common'
import { employeeStateRoot } from './resource-root.ts'
import { workspacesRoot } from './workspace-defaults.ts'

const log = () => getDefaultLogger('dasep-employee.orphan-gc')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-orphan-gc.ts' }

/** UUID（大小写不敏感；实测历史目录 100% 是标准 v4 形式）。 */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

/** 三处根：各自有命名规则与对应白名单。 */
export type OrphanRootKind = 'team-state' | 'employee-state' | 'employee-workspace'

/** 单个目录项的观测值（IO 层采集好再喂纯判据，保证判据零 IO）。 */
export interface OrphanEntry {
    readonly name: string
    readonly isDir: boolean
    readonly mtimeMs: number
    /** 目录内容是否「空 / 仅状态文件」；有子目录或杂项文件 = false。 */
    readonly safeContent: boolean
}

export interface OrphanGcConfig {
    readonly nowMs: number
    /** mtime 宽限：距今小于此值的目录不删（默认 24h）。 */
    readonly minAgeMs: number
    /** 单次删除上限（三个根合计），超出留下轮。 */
    readonly maxDeletes: number
    /** 该根对应的活体 id 白名单。 */
    readonly liveIds: ReadonlySet<string>
}

export type OrphanVerdict =
    | 'delete'
    | 'keep-live'
    | 'keep-bad-name'
    | 'keep-not-dir'
    | 'keep-too-fresh'
    | 'keep-unsafe-content'
    | 'keep-over-limit'

export const DEFAULT_ORPHAN_MIN_AGE_MS = 24 * 60 * 60 * 1000
export const DEFAULT_ORPHAN_MAX_DELETES = 2000

/**
 * 从目录名解析它代表的实体 id；不符合该根的命名规则 → null（一律不删）。
 * - team-state / employee-state：目录名就是 UUID
 * - employee-workspace：`employee-<UUID>`，其余（team-*、.bak-*、骨架…）一律 null
 */
export function extractOrphanId(kind: OrphanRootKind, name: string): string | null {
    if (kind === 'employee-workspace') {
        if (!name.startsWith('employee-')) return null
        const id = name.slice('employee-'.length)
        return UUID_RE.test(id) ? id : null
    }
    return UUID_RE.test(name) ? name : null
}

/**
 * 状态目录内容是否安全可删：空目录，或只含状态 md / 人工锁 sidecar。
 * 出现子目录或任何其它文件 → false（可能是用户数据 / 产物，交人工确认，绝不 GC）。
 */
export function isSafeStateContent(entries: readonly { name: string; isDir: boolean }[]): boolean {
    for (const e of entries) {
        if (e.isDir) return false
        if (/\.md$/i.test(e.name) || /\.manual-lock\.json$/i.test(e.name)) continue
        return false
    }
    return true
}

/** 单个目录项的判定（纯函数，无 IO、无时钟读取）。 */
export function classifyOrphanEntry(
    kind: OrphanRootKind,
    entry: OrphanEntry,
    config: OrphanGcConfig,
): OrphanVerdict {
    if (!entry.isDir) return 'keep-not-dir'
    const id = extractOrphanId(kind, entry.name)
    if (id === null) return 'keep-bad-name'
    if (config.liveIds.has(id)) return 'keep-live'
    if (config.nowMs - entry.mtimeMs < config.minAgeMs) return 'keep-too-fresh'
    if (!entry.safeContent) return 'keep-unsafe-content'
    return 'delete'
}

/** 一个根的删除清单（含 over-limit 截断，按名字排序保证确定性）。 */
export function collectOrphanDeletes(
    kind: OrphanRootKind,
    entries: readonly OrphanEntry[],
    config: OrphanGcConfig,
    alreadyQueued = 0,
): { names: string[]; verdicts: Record<OrphanVerdict, number> } {
    const verdicts: Record<OrphanVerdict, number> = {
        delete: 0,
        'keep-live': 0,
        'keep-bad-name': 0,
        'keep-not-dir': 0,
        'keep-too-fresh': 0,
        'keep-unsafe-content': 0,
        'keep-over-limit': 0,
    }
    const names: string[] = []
    const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of sorted) {
        const v = classifyOrphanEntry(kind, entry, config)
        if (v === 'delete' && alreadyQueued + names.length >= config.maxDeletes) {
            verdicts['keep-over-limit'] += 1
            continue
        }
        verdicts[v] += 1
        if (v === 'delete') names.push(entry.name)
    }
    return { names, verdicts }
}

// ── IO 层 ────────────────────────────────────────────────────────────────

export type OrphanGcMode = 'clean' | 'report' | 'off'

/** 读开关（抽出来便于测试；未设置 = clean）。 */
export function readOrphanGcMode(env: NodeJS.ProcessEnv = process.env): OrphanGcMode {
    const v = (env.DASEP_EMPLOYEE_ORPHAN_GC ?? '').trim().toLowerCase()
    if (v === 'off') return 'off'
    if (v === 'report') return 'report'
    return 'clean'
}

export interface OrphanGcRootReport {
    readonly kind: OrphanRootKind
    readonly root: string
    readonly scanned: number
    readonly deleted: number
    readonly verdicts: Record<OrphanVerdict, number>
}

export interface OrphanGcReport {
    readonly mode: OrphanGcMode
    readonly aborted: boolean
    readonly abortReason: string
    readonly roots: OrphanGcRootReport[]
    readonly deleted: number
    readonly warnings: string[]
}

export interface OrphanGcOptions {
    readonly nowMs?: number
    readonly minAgeMs?: number
    readonly maxDeletes?: number
    readonly mode?: OrphanGcMode
    readonly env?: NodeJS.ProcessEnv
}

function emptyVerdicts(): Record<OrphanVerdict, number> {
    return {
        delete: 0,
        'keep-live': 0,
        'keep-bad-name': 0,
        'keep-not-dir': 0,
        'keep-too-fresh': 0,
        'keep-unsafe-content': 0,
        'keep-over-limit': 0,
    }
}

/** 采集一个根下所有一级目录项（含 mtime 与内容安全判定）；根不存在 → 空数组。 */
function readRootEntries(root: string): OrphanEntry[] {
    const out: OrphanEntry[] = []
    if (!existsSync(root)) return out
    // 立即映射成自定义结构：避开 readdirSync 的 Dirent 泛型重载（name 会被推断成 Buffer 泛型）。
    let items: { name: string; isDir: boolean }[]
    try {
        items = readdirSync(root, { withFileTypes: true }).map((d) => ({
            name: String(d.name),
            isDir: d.isDirectory(),
        }))
    } catch (err) {
        log().warn('GC 读取根目录失败（跳过该根）', { where: `${WHERE.file}#readRootEntries`, root, error: String(err) })
        return out
    }
    for (const it of items) {
        let mtimeMs = 0
        let safeContent = true
        try {
            mtimeMs = statSync(join(root, it.name)).mtimeMs
            if (it.isDir) {
                const inner = readdirSync(join(root, it.name), { withFileTypes: true })
                safeContent = isSafeStateContent(inner.map((x) => ({ name: String(x.name), isDir: x.isDirectory() })))
            }
        } catch (err) {
            // stat / 读内容失败 → 保守当作「不安全」，本轮不动它。
            log().warn('GC 读取目录项失败（本轮跳过该项）', { where: `${WHERE.file}#readRootEntries`, name: it.name, error: String(err) })
            safeContent = false
        }
        out.push({ name: it.name, isDir: it.isDir, mtimeMs, safeContent })
    }
    return out
}

/** 删前二次校验：resolve 后必须仍是 root 的一级子目录（防穿越 / 拼接异常）。 */
function isDirectChild(root: string, name: string): boolean {
    const target = resolve(root, name)
    const rel = relative(resolve(root), target)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && dirname(target) === resolve(root)
}

/**
 * 跑一轮 GC。启动装配完成后调用（此时 DB 已 open、内置 Lead 已就绪）。
 * 全程 fail-open：任何异常都只 warn 并返回报告，绝不 throw 阻断模块启动。
 */
export async function runEmployeeOrphanGc(db: IAppDb, options: OrphanGcOptions = {}): Promise<OrphanGcReport> {
    const mode = options.mode ?? readOrphanGcMode(options.env)
    const rootsReport: OrphanGcRootReport[] = []
    const warnings: string[] = []
    const base = { mode, aborted: false, abortReason: '', deleted: 0 }
    if (mode === 'off') {
        return { ...base, abortReason: '开关关闭（DASEP_EMPLOYEE_ORPHAN_GC=off）', roots: rootsReport, warnings }
    }

    const nowMs = options.nowMs ?? Date.now()
    const minAgeMs = options.minAgeMs ?? DEFAULT_ORPHAN_MIN_AGE_MS
    const maxDeletes = options.maxDeletes ?? DEFAULT_ORPHAN_MAX_DELETES

    // 1) 白名单：DB 是唯一真源。查失败 / 员工集为空 → 整轮 abort（一个都不删）。
    let teamIds: ReadonlySet<string>
    let employeeIds: ReadonlySet<string>
    try {
        const teamRows = await db.query<{ id: string }>('SELECT id FROM dasep_team')
        const employeeRows = await db.query<{ id: string }>('SELECT id FROM dasep_employee')
        teamIds = new Set(teamRows.map((r) => String(r.id)))
        employeeIds = new Set(employeeRows.map((r) => String(r.id)))
    } catch (err) {
        return {
            ...base,
            aborted: true,
            abortReason: `活体白名单查询失败，整轮跳过（不删任何目录）：${String(err)}`,
            roots: rootsReport,
            warnings,
        }
    }
    if (employeeIds.size === 0) {
        return {
            ...base,
            aborted: true,
            abortReason: 'dasep_employee 为空（内置 Lead 应恒存在）→ 视为 DB 未就绪，整轮跳过',
            roots: rootsReport,
            warnings,
        }
    }

    const stateRoot = employeeStateRoot()
    const roots: { kind: OrphanRootKind; root: string; liveIds: ReadonlySet<string>; skip: boolean }[] = [
        { kind: 'team-state', root: join(stateRoot, 'teams'), liveIds: teamIds, skip: teamIds.size === 0 },
        { kind: 'employee-state', root: join(stateRoot, 'employees'), liveIds: employeeIds, skip: false },
        { kind: 'employee-workspace', root: workspacesRoot(), liveIds: employeeIds, skip: false },
    ]

    let totalDeleted = 0
    for (const r of roots) {
        if (r.skip) {
            warnings.push('dasep_team 为空 → 跳过 teams 根（避免 DB 部分损坏时误删团队状态）')
            rootsReport.push({ kind: r.kind, root: r.root, scanned: 0, deleted: 0, verdicts: emptyVerdicts() })
            continue
        }
        const entries = readRootEntries(r.root)
        const config: OrphanGcConfig = { nowMs, minAgeMs, maxDeletes, liveIds: r.liveIds }
        const plan = collectOrphanDeletes(r.kind, entries, config, totalDeleted)
        let deletedHere = 0
        for (const name of plan.names) {
            if (!isDirectChild(r.root, name)) {
                warnings.push(`跳过非一级子目录：${name}`)
                continue
            }
            if (mode === 'report') continue // 只报告，不删
            try {
                rmSync(join(r.root, name), { recursive: true, force: true })
                deletedHere += 1
                totalDeleted += 1
                log().info('GC 回收孤儿目录', { where: `${WHERE.file}#runEmployeeOrphanGc`, kind: r.kind, name, id: extractOrphanId(r.kind, name) })
            } catch (err) {
                warnings.push(`删除失败：${r.kind}/${name}（${String(err)}）`)
                log().warn('GC 删除孤儿目录失败（不阻断）', { where: `${WHERE.file}#runEmployeeOrphanGc`, kind: r.kind, name, error: String(err) })
            }
        }
        // 内容不安全的孤儿要 warn，交人工确认（不自动删）。
        if (plan.verdicts['keep-unsafe-content'] > 0) {
            warnings.push(`${r.kind} 根有 ${plan.verdicts['keep-unsafe-content']} 个孤儿目录含非状态文件，已跳过待人工确认`)
        }
        if (plan.verdicts['keep-too-fresh'] > 0) {
            warnings.push(`${r.kind} 根有 ${plan.verdicts['keep-too-fresh']} 个孤儿目录在 24h 宽限内，本轮未删`)
        }
        rootsReport.push({
            kind: r.kind,
            root: r.root,
            scanned: entries.length,
            deleted: deletedHere,
            verdicts: plan.verdicts,
        })
    }

    const finalReport: OrphanGcReport = { ...base, roots: rootsReport, deleted: totalDeleted, warnings }
    log().info('孤儿目录 GC 完成', {
        where: `${WHERE.file}#runEmployeeOrphanGc`,
        fields: {
            mode,
            deleted: totalDeleted,
            roots: finalReport.roots.map((x) => ({ kind: x.kind, scanned: x.scanned, deleted: x.deleted })),
            warnings: warnings.length,
        },
    })
    return finalReport
}
