/**
 * 契约改动的**单一变更记录**（用户 2026-11-18 明确要求）。
 *
 * 用户口径：
 *   - 不管改多少次，history 里**只多出一个文件**（不再每次保存一份完整副本）；
 *   - 那个文件里只放**改动过的节点**（改后的内容），不放整份契约；
 *   - 内容没变化就不保存（不写盘、不占版本号）。
 *
 * 因此：
 *   - `history/changes.json` 是唯一由「就地改写」产生的文件，结构是
 *     `{ contract: <系统 id>, updatedAt, changes: [ {at, kind, from, to, added, removed, changed} ] }`，
 *     数组只保留最近 `KEEP_ENTRIES` 条；
 *   - `v-<版本>.json` 仍由**导入**产生（一次导入一份原始草稿上传，天然有限，不属于"每改一次多一个"）；
 *   - 不再生成 `<版本>.json` 这类整份快照。
 *
 * 代价（必须说清）：没有整份快照，就不能一键整体回滚到上一版；能回滚的只有**节点级**
 * ——`changes.json` 里留着改后的节点，需要时按节点写回。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep.business.forge')
const WHERE = { file: 'dasep-business/backend/src/openapi-forge/contract-history.ts', fn: 'recordChange' }

/** 变更记录保留条数（一条 = 一次保存）。 */
export const KEEP_ENTRIES = 500
/** 变更记录文件名（history 下只这一个）。 */
export const CHANGES_FILE = 'changes.json'

const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'options', 'head', 'trace'])

type Json = Record<string, unknown>

export interface SpecDelta {
  /** 新增的 `METHOD path`（改后才存在） */
  added: string[]
  /** 删除的 `METHOD path` */
  removed: string[]
  /** 改动过的节点：`path` → `method` → **改后的节点内容**；文档级键用 `#<key>` 当 path */
  changed: Record<string, Record<string, unknown>>
}

function isObj(v: unknown): v is Json {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function opsOf(spec: Json | undefined): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {}
  const paths = isObj(spec) ? spec.paths : undefined
  if (!isObj(paths)) return out
  for (const [path, item] of Object.entries(paths)) {
    if (!isObj(item)) continue
    for (const [method, node] of Object.entries(item)) {
      if (!HTTP_METHODS.has(method.toLowerCase())) continue
      out[`${method.toUpperCase()} ${path}`] = node as Record<string, unknown>
    }
  }
  return out
}

/**
 * 只算出**改动过的节点**：新增 / 删除 / 内容变了的 op，外加文档级键（`x-i18n` 之外的
 * `x-dasep-view-order`、`x-dasep-view-hidden` 等）的变化。改后的内容照原样存。
 */
export function specDelta(before: Json | undefined, after: Json): SpecDelta {
  const a = opsOf(before)
  const b = opsOf(after)
  const delta: SpecDelta = { added: [], removed: [], changed: {} }
  for (const key of Object.keys(b)) {
    if (!(key in a)) delta.added.push(key)
  }
  for (const key of Object.keys(a)) {
    if (!(key in b)) delta.removed.push(key)
  }
  for (const key of Object.keys(b)) {
    if (!(key in a)) continue
    if (JSON.stringify(a[key]) === JSON.stringify(b[key])) continue
    const [method, ...rest] = key.split(' ')
    const path = rest.join(' ')
    delta.changed[path] = { ...(delta.changed[path] ?? {}), [method]: b[key] }
  }
  // 文档级键（paths 之外的顶层键）：整键变了就记改后的值
  if (isObj(before)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])
    for (const key of keys) {
      if (key === 'paths') continue
      if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue
      delta.changed[`#${key}`] = { value: after[key] }
    }
  }
  return delta
}

/** 一份 delta 是否真的空（空就不写记录）。 */
export function isEmptyDelta(delta: SpecDelta): boolean {
  return delta.added.length === 0 && delta.removed.length === 0 && Object.keys(delta.changed).length === 0
}

export interface ChangeInput {
  contract: string
  kind: 'viewLayout' | 'contractSource'
  from: string
  to: string
  delta: SpecDelta
}

/**
 * 把一次改动追加进 `history/changes.json`（只这一个文件，超长自动裁掉最老的）。
 * @returns 记录文件路径
 */
export function recordChange(historyDir: string, input: ChangeInput): string {
  mkdirSync(historyDir, { recursive: true })
  const file = join(historyDir, CHANGES_FILE)
  let doc: { contract?: string; updatedAt?: string; changes?: unknown[] } = {}
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (isObj(parsed)) doc = parsed as typeof doc
    } catch (error) {
      // 记录文件坏了：不阻塞保存，直接用本次记录重建
      logCatch(log(), { ...WHERE, fn: 'recordChange#read' }, error, { file })
      doc = {}
    }
  }
  const changes = Array.isArray(doc.changes) ? doc.changes : []
  changes.push({
    at: new Date().toISOString(),
    kind: input.kind,
    from: input.from,
    to: input.to,
    added: input.delta.added,
    removed: input.delta.removed,
    changed: input.delta.changed,
  })
  const kept = changes.slice(-KEEP_ENTRIES)
  writeFileSync(
    file,
    `${JSON.stringify({ contract: input.contract, updatedAt: new Date().toISOString(), changes: kept }, null, 2)}\n`,
    'utf8',
  )
  return file
}

/**
 * 清理**旧的整份快照备份**（`<版本>.json`，不以 `v-` 开头）——它们是被这次口径替换掉的产物。
 * 只删我们自己生成的这类文件；`v-*.json`（导入留档）与 changes.json 不动。
 *
 * @returns 删掉的文件名
 */
export function dropSnapshotBackups(historyDir: string): string[] {
  let names: string[]
  try {
    names = readdirSync(historyDir)
  } catch {
    return []
  }
  const dropped: string[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    if (name.startsWith('v-') || name === CHANGES_FILE) continue
    try {
      const full = join(historyDir, name)
      if (!statSync(full).isFile()) continue
      unlinkSync(full)
      dropped.push(name)
    } catch (error) {
      logCatch(log(), { ...WHERE, fn: 'dropSnapshotBackups' }, error, { name })
    }
  }
  return dropped
}
