/**
 * 业务审批的**系统 / 表单级自定义档位**：`<数据根>/business/approval-overrides/<systemId>.json`。
 *
 * ## 为什么要独立于契约与全局默认
 *
 * 契约（OpenAPI）只描述"这个系统有哪些接口"，`config/business-approval.json` 只描述
 * "所有系统通用的默认口径"。而"**这张表单的这个按钮要不要审**"是**部署后的运营选择**，
 * 三个东西生命周期完全不同 ⇒ 谁也不该覆盖谁：
 *
 * - 契约变了（重新录制）→ 自定义档位**不该丢**（它是按 toolId 记的，接口还在就继续生效）；
 * - 默认口径改了 → 没有自定义的按钮跟随新默认，有自定义的保持不变；
 * - 都没配置 → 走默认（本地默认对写类是"建单"，见 `compileApprovalPolicy`）。
 *
 * ## 文件形状（一个系统一个文件，手改即生效）
 *
 * ```json
 * {
 *   "version": 1,
 *   "systemId": "yonyou-prod",
 *   "updatedAt": 1764000000000,
 *   "ops": {
 *     "yonyou-prod.voucher.delete": "approve",
 *     "yonyou-prod.voucher.create": "pass",
 *     "yonyou-prod.balance.update": "block"
 *   }
 * }
 * ```
 *
 * - 键 = **toolId**（能力 id `<systemId>.<resource>.<kind>`）：这就是"按钮"的稳定身份，
 *   和契约里的 method/path 无关，改路径不会让自定义失效；
 * - 值三档：`approve` / `pass` / `block`；**没有"跟随默认"这一档** —— 想跟随就把键删掉。
 * - 目录里出现哪个文件就收哪个：删文件 = 该系统的自定义整体撤销（回到全局默认）。
 *
 * ## 纪律
 *
 * - **按 mtime 缓存**、改完下一次判定即生效（与 `business-approval.json` 同款）；
 * - 任何失败（坏 JSON / 版本不符 / 读不到）→ **该文件整体忽略**（不是"全放行"：忽略后
 *   回到全局默认，写类仍会建单），并只提示一次；
 * - **只读本地形态**：SaaS 下策略以云端下发为准，这些文件不参与编译。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { getDataRoot } from '../paths/root.ts'
import { getDefaultLogger } from '../log/index.ts'
import type { ApprovalOverrideEffect, ApprovalOverrideEntry } from './business-approval-config.ts'

const WHERE = { file: 'dasep-common/src/permission-approval/business-approval-overrides.ts' }
const log = () => getDefaultLogger('dasep-permission')

/** 覆盖文件目录（相对 `getConfigRoot()`）。 */
export const APPROVAL_OVERRIDES_SUBDIR = 'business/approval-overrides'

/** 单系统覆盖文件的磁盘形状。 */
export interface ApprovalOverrideFile {
    version: 1
    systemId: string
    updatedAt: number
    ops: Record<string, ApprovalOverrideEffect>
}

const EFFECTS: readonly ApprovalOverrideEffect[] = ['approve', 'pass', 'block']

interface CacheEntry {
    mtimeMs: number
    file: ApprovalOverrideFile
}

/** 按**绝对路径**缓存（一个系统一份文件）。 */
let cache = new Map<string, CacheEntry>()
/** 已提示过的坏文件（按「路径:原因」去重，避免热刷新刷日志）。 */
let notified = new Set<string>()

/**
 * 覆盖目录绝对路径：**数据根下** `<数据根>/business/approval-overrides/`。
 *
 * 放数据根而不是 config：这是**运营状态**（谁把哪个按钮设了什么），不是"随发行版一起拷过去的
 * 配置模板"；`config/` 下的文件会被整批拷进 `.dasep` 当初始值，两者语义不同（用户 2026-11-23 定）。
 */
export function approvalOverridesDir(): string {
    return join(getDataRoot(), APPROVAL_OVERRIDES_SUBDIR)
}

/** systemId → 文件名（只做字符净化，不改语义；同一 systemId 恒映射到同一文件）。 */
export function approvalOverridesPath(systemId: string): string {
    const safe = systemId.trim().replace(/[^A-Za-z0-9._-]/g, '_').replace(/_{2,}/g, '_') || 'unknown'
    return join(approvalOverridesDir(), `${safe}.json`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 归一化：版本 1 + `ops` 里只留合法档位。结构不符返回 `null`（调用方整体忽略该文件）。 */
function normalizeOverrideFile(raw: unknown, fallbackSystemId: string): ApprovalOverrideFile | null {
    if (!isRecord(raw)) return null
    if (raw.version !== 1) return null
    const systemId = typeof raw.systemId === 'string' && raw.systemId.trim() !== '' ? raw.systemId.trim() : fallbackSystemId
    if (!isRecord(raw.ops)) return null
    const ops: Record<string, ApprovalOverrideEffect> = {}
    for (const [toolId, effect] of Object.entries(raw.ops)) {
        if (toolId.trim() === '') continue
        if (!EFFECTS.includes(effect as ApprovalOverrideEffect)) continue
        ops[toolId.trim()] = effect as ApprovalOverrideEffect
    }
    const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
    return { version: 1, systemId, updatedAt, ops }
}

/**
 * 读一个系统的自定义档位。文件不存在 / 坏掉 ⇒ `undefined`（调用方回到全局默认）。
 *
 * @param options.refresh 忽略 mtime 缓存强制重读
 */
export function loadApprovalOverrides(
    systemId: string,
    options: { refresh?: boolean } = {},
): ApprovalOverrideFile | undefined {
    return readOverrideAt(approvalOverridesPath(systemId), systemId, options)
}

/** 按**绝对路径**读（`loadAll` 用：文件名净化后可能不等于 systemId，不能靠反推路径）。 */
function readOverrideAt(
    path: string,
    systemIdGuess: string,
    options: { refresh?: boolean } = {},
): ApprovalOverrideFile | undefined {
    if (!existsSync(path)) return undefined
    try {
        const mtimeMs = statSync(path).mtimeMs
        const hit = cache.get(path)
        if (!options.refresh && hit !== undefined && hit.mtimeMs === mtimeMs) return hit.file
        const file = normalizeOverrideFile(JSON.parse(readFileSync(path, 'utf8')), systemIdGuess)
        if (file === null) {
            const key = `${path}:shape`
            if (!notified.has(key)) {
                notified.add(key)
                log().warn('审批自定义档位结构不符，该文件整体忽略（回到全局默认）', {
                    where: `${WHERE.file}#loadApprovalOverrides`,
                    fields: { path },
                })
            }
            return undefined
        }
        cache.set(path, { mtimeMs, file })
        return file
    } catch (err) {
        const key = `${path}:${(err as NodeJS.ErrnoException).code ?? 'read'}`
        if (!notified.has(key)) {
            notified.add(key)
            log().info('审批自定义档位读取失败，该文件整体忽略（回到全局默认）', {
                where: `${WHERE.file}#loadApprovalOverrides`,
                fields: { path, error: String(err) },
            })
        }
        return undefined
    }
}

/**
 * 收集**所有系统**的自定义档位，供编译期前置成规则。
 *
 * 每次判定都会调（文件通常只有几个，`readdir + stat` 足够轻；命中 mtime 缓存则不读盘）。
 * 顺序：按文件名排序（稳定），同 toolId 只在编译期取第一条。
 */
export function loadAllApprovalOverrides(options: { refresh?: boolean } = {}): ApprovalOverrideEntry[] {
    const dir = approvalOverridesDir()
    if (!existsSync(dir)) return []
    let names: string[]
    try {
        names = readdirSync(dir)
            .filter((name) => name.toLowerCase().endsWith('.json'))
            .sort()
    } catch {
        return []
    }
    const out: ApprovalOverrideEntry[] = []
    for (const name of names) {
        const path = join(dir, name)
        // 文件名是净化过的（`yonyou_prod`），文件里的 `systemId` 才是原始值 ——
        // 这里用文件名当兜底猜测，正常情况以文件内 `systemId` 为准。
        const file = readOverrideAt(path, basename(name, '.json'), options)
        if (file === undefined) continue
        for (const [toolId, effect] of Object.entries(file.ops)) out.push({ toolId, effect })
    }
    return out
}

/**
 * 写一个系统的自定义档位（**全量替换该文件**）。
 *
 * - `ops` 为空 ⇒ 删空内容（`ops: {}`），语义上等于"该系统全部跟随默认"；
 * - 只写合法档位；非法值直接抛（UI 不该发这种东西，出了就是 bug）。
 */
export function saveApprovalOverrides(
    systemId: string,
    ops: Readonly<Record<string, string>>,
): ApprovalOverrideFile {
    const id = systemId.trim()
    if (id === '') throw new Error('缺少 systemId')
    const clean: Record<string, ApprovalOverrideEffect> = {}
    for (const [toolId, effect] of Object.entries(ops)) {
        if (toolId.trim() === '') continue
        if (!EFFECTS.includes(effect as ApprovalOverrideEffect)) {
            throw new Error(`不支持的档位「${effect}」（只接受 approve / pass / block）`)
        }
        clean[toolId.trim()] = effect as ApprovalOverrideEffect
    }
    const file: ApprovalOverrideFile = { version: 1, systemId: id, updatedAt: Date.now(), ops: clean }
    const dir = approvalOverridesDir()
    mkdirSync(dir, { recursive: true })
    const path = approvalOverridesPath(id)
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, 'utf8')
    // 写后立刻让缓存与"已提示"状态失效（下一次判定必须读到新内容）
    cache.delete(path)
    notified = new Set([...notified].filter((key) => !key.startsWith(path)))
    log().info('已保存自定义审批档位', {
        where: 'dasep-common/src/permission-approval/business-approval-overrides.ts#saveApprovalOverrides',
        fields: { systemId: id, count: Object.keys(clean).length, path },
    })
    return file
}

/** 删掉一个系统的自定义档位文件（**系统被删除时同步清理**；没有文件不算错）。 */
export function removeApprovalOverrides(systemId: string): boolean {
    const id = systemId.trim()
    if (id === '') return false
    const path = approvalOverridesPath(id)
    let removed = false
    try {
        if (existsSync(path)) {
            unlinkSync(path)
            removed = true
        }
    } catch (error) {
        // 删不掉只能记一笔：残留文件在下次同名系统重建时会"复活旧档位"，所以要让人看见
        log().warn('删除自定义审批档位失败（可能残留旧档位）', {
            where: 'dasep-common/src/permission-approval/business-approval-overrides.ts#removeApprovalOverrides',
            fields: { systemId: id, path, error: String(error) },
        })
        return false
    }
    cache.delete(path)
    notified = new Set([...notified].filter((key) => !key.startsWith(path)))
    log().info('已删除自定义审批档位文件（随系统删除）', {
        where: 'dasep-common/src/permission-approval/business-approval-overrides.ts#removeApprovalOverrides',
        fields: { systemId: id, removed, path },
    })
    return removed
}

/** 清缓存（测试用；也让"手改文件后强制刷新"有一个统一入口）。 */
export function resetApprovalOverridesCache(): void {
    cache = new Map()
    notified = new Set()
}
