/**
 * 契约**整份源码**的读写（给「设置 · 业务系统 → 显示设置 → 契约源码」页签用）。
 *
 * 为什么要有这一层（用户 2026-11-18 要求）：
 * 显示设置只能调列顺序 / 列名 / 表单名，够不到「多一个接口、少一个接口」这类结构改动。
 * 而契约本身就是一份 JSON 文件，最直接的编辑方式就是**让它可编辑**：整份文本贴进去、
 * 整体保存，版本号与 `spec_hash` 照旧前移，旧版本进 `history/`，与设置页那套完全一致。
 *
 * 边界（刻意保守）：
 * - 只接受**顶层是契约外壳**（`{systemId,version,specHash,lastCommittedAt?,spec}`）或
 *   **裸 OpenAPI 文档**（含 `openapi` + `paths`）两种形状，别的东西一律报「不是 OpenAPI 文档」；
 * - 编辑的是**正式文件**（`contracts/<系统>/contract.json`），不是 draft；
 * - 保存前一定做 shape 校验，校验不过**不落盘、不消耗版本号**；
 * - 不猜内容：不自动补 `x-*`、不改任何字段，用户写什么存什么（只有版本号 / hash 是重算的）。
 *
 * ⚠️ 只吃 `BusinessSystemStore` + 文件系统，不碰 DSH，便于 node 冒烟。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { stableSpecHash } from './contract-import.ts'
import { recordChange, specDelta } from './contract-history.ts'
import type { BusinessSystemOpenApiRow, BusinessSystemStore } from './schema.ts'
import { pickCurrentCommit } from './schema.ts'

const log = () => getDefaultLogger('dasep.business.forge')
const WHERE = { file: 'dasep-business/backend/src/openapi-forge/contract-source.ts', fn: 'readContractSource' }

/** 读出来的整份源码 + 契约行信息（给编辑器首屏）。 */
export interface ContractSourceDto {
  systemId: string
  /** 正式文件绝对路径 */
  path: string
  /** 当前版本号（契约行上的） */
  version: string
  /** 文件原始文本（含外壳，用户看到的与磁盘完全一致） */
  text: string
  /** 当前端点（path×method）数量，用来在页面上给个提示 */
  endpoints: number
}

export interface ContractSourceSaveResult {
  ok: true
  version: string
  specHash: string
  endpoints: number
  /** 保存前的旧版本号（已进 history/） */
  previous: string
  /** 内容与磁盘完全一致：没有写盘、没有留档、没有新版本号 */
  unchanged?: true
}

const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'options', 'head', 'trace'])

/** 认路径里的 op 数（只数 method 键，不数 `x-*` 与 `parameters`）。 */
function countEndpoints(doc: Record<string, unknown>): number {
  const paths = doc.paths
  if (paths === null || typeof paths !== 'object' || Array.isArray(paths)) return 0
  let n = 0
  for (const item of Object.values(paths as Record<string, unknown>)) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    for (const key of Object.keys(item as Record<string, unknown>)) {
      if (HTTP_METHODS.has(key.toLowerCase())) n += 1
    }
  }
  return n
}

/** 从「外壳 / 裸文档」里取出 spec 与外壳（两者之一必有一个非空）。 */
function shapeOf(raw: unknown): { spec: Record<string, unknown>; shell?: Record<string, unknown> } | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const doc = raw as Record<string, unknown>
  const inner = doc.spec
  if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
    const spec = inner as Record<string, unknown>
    if (spec.paths !== undefined || spec.openapi !== undefined) return { spec, shell: doc }
    return undefined
  }
  if (doc.paths !== undefined || doc.openapi !== undefined) return { spec: doc }
  return undefined
}

/**
 * 找到该系统「当前」的契约行。
 *
 * 一个系统会有多条已提交行（每次导入一条，全部指向同一份 contract.json），
 * 一律取**最新那条**（`updated_at` → `id`，见 `pickCurrentCommit`），
 * 以免界面上的版本号、接口数取到旧行（用户 2026-11-18 实报过）。
 */
async function committedRow(store: BusinessSystemStore, systemId: string): Promise<BusinessSystemOpenApiRow> {
  const rows = await store.listOpenApi(systemId)
  const committed = rows.filter((r) => r.status === 'committed')
  const row =
    pickCurrentCommit(committed, { requireFile: true, exists: existsSync }) ??
    pickCurrentCommit(rows, { requireFile: true, exists: existsSync }) ??
    pickCurrentCommit(committed) ??
    pickCurrentCommit(rows)
  if (row === undefined) throw new Error(`系统 ${systemId} 还没有已提交的契约文件，先去「系统接入 → 契约」导入一份`)
  return row
}

/** 读整份源码（编辑器首屏：文件原文 + 路径 + 版本 + 端点统计）。 */
export async function readContractSource(
  store: BusinessSystemStore,
  args: { systemId: string },
): Promise<ContractSourceDto> {
  const row = await committedRow(store, args.systemId)
  const text = readFileSync(row.committed_path, 'utf8')
  let endpoints = 0
  try {
    const shape = shapeOf(JSON.parse(text))
    endpoints = shape === undefined ? 0 : countEndpoints(shape.spec)
  } catch {
    // 文件本身坏了也要能打开看清问题（编辑器会当场报 JSON 错），这里不拦
  }
  return {
    systemId: args.systemId,
    path: row.committed_path,
    version: row.version,
    text,
    endpoints,
  }
}

/**
 * 整体保存：校验 → 留档 → 重算 hash/版本 → 写盘 → 同步 DB 行。
 *
 * ★ 校验不过时抛错且**不写任何东西**（不消耗版本号、不进 history）——
 *   宁可让用户改对再存，也不要留下半份坏契约。
 */
export async function saveContractSource(
  store: BusinessSystemStore,
  args: { systemId: string; text: string },
): Promise<ContractSourceSaveResult> {
  const row = await committedRow(store, args.systemId)
  const text = String(args.text ?? '')
  if (text.trim() === '') throw new Error('内容为空：先把契约源码贴进来')

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  const shape = shapeOf(parsed)
  if (shape === undefined) {
    throw new Error('这份内容不是 OpenAPI 文档：需要顶层含 "paths"（或外壳里的 "spec" 含 paths）')
  }
  const paths = shape.spec.paths
  if (paths === null || typeof paths !== 'object' || Array.isArray(paths)) throw new Error('paths 必须是对象')
  for (const [path, item] of Object.entries(paths as Record<string, unknown>)) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error(`path「${path}」必须是对象`)
  }

  const endpoints = countEndpoints(shape.spec)
  if (endpoints === 0) throw new Error('这份契约里一个接口都没有（paths 下没有任何 GET/POST/… 操作）')

  // 内容跟磁盘一模一样：不留档、不占版本号，直接告诉前端"没变化"
  let diskSpec: Record<string, unknown> | undefined
  try {
    diskSpec = shapeOf(JSON.parse(readFileSync(row.committed_path, 'utf8')))?.spec
  } catch {
    diskSpec = undefined
  }
  if (
    diskSpec !== undefined &&
    stableSpecHash(diskSpec) === stableSpecHash(shape.spec) &&
    countEndpoints(diskSpec) === endpoints
  ) {
    return { ok: true, version: row.version, specHash: row.spec_hash, endpoints, previous: row.version, unchanged: true }
  }

  const specHash = stableSpecHash(shape.spec)
  const version = nextVersion(row.version)
  const previous = row.version

  // 改动记录：history/ 下只此一个 changes.json，且**只记改过的节点**（不放整份副本）

  // 外壳保留用户写的其余键，但版本/hash/提交时间由这里重算（否则界面与文件对不上）
  const shell = shape.shell ?? {
    systemId: args.systemId,
    mergedVersions: [previous, version],
    spec: shape.spec,
  }
  const next = {
    ...shell,
    version,
    specHash,
    committedAt: new Date().toISOString(),
    spec: shape.spec,
  }
  writeFileSync(row.committed_path, `${JSON.stringify(next, null, 2)}\n`, 'utf8')

  try {
    recordChange(join(dirname(row.committed_path), 'history'), {
      contract: args.systemId,
      kind: 'contractSource',
      from: previous,
      to: version,
      delta: specDelta(diskSpec, shape.spec),
    })
  } catch (error) {
    // 记录失败不该毁掉一次已成功的保存
    logCatch(log(), { ...WHERE, fn: 'saveContractSource#history' }, error, { systemId: args.systemId })
  }
  try {
    await store.updateCommittedOpenApi(row.id, { version, specHash, endpoints })
    // 改写后这一行就是「当前契约」，其余已提交行退成 superseded（文件与历史都不动）
    await store.supersedeOtherCommits(args.systemId, row.id)
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'saveContractSource#db' }, error, { contractId: row.id })
  }

  log().info('契约源码已整体写回', {
    ...WHERE,
    fn: 'saveContractSource',
    fields: { systemId: args.systemId, endpoints, previous, version },
  })
  return { ok: true, version, specHash, endpoints, previous }
}

/** 新版本号：`v` + 时间戳 base36（与导入 / 显示设置同风格）。 */
function nextVersion(prev: string): string {
  const candidate = `v${Date.now().toString(36)}`
  return candidate === prev ? `${candidate}${Math.floor(Math.random() * 36).toString(36)}` : candidate
}
