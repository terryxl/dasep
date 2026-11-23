/**
 * 契约提交（draft → committed）：把工作区里的 `contract/draft.json` 合并进系统的**唯一**正式契约
 * `~/.dasep/openapi-forge/contracts/<system>/contract.json`，并在 `dasep_business_system_openapi`
 * 里把这条登记改成 `committed`、其余已提交行退成 `superseded`。
 *
 * 为什么抽成独立模块（2026-11-18）：
 *  - 设置页的「提交」按钮（RPC `business/contractCommit`）和技能工具 `openapi_import_contract`
 *    走的是**同一条路**。以前只存在于 RPC handler 里，模型侧要生效只能让用户回设置页点一次；
 *    现在两处共用一个函数，口径不会分叉（合并策略、归档、去重、取最新，只有一份实现）。
 *  - `openapi_write_contract` 只落 draft 并登记 draft 行，真正的「导入/生效」是这里。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { forgeSystemContractFile, forgeSystemContractHistoryDir } from '@dasep-ai/storage'
import { getDefaultLogger } from '@dasep-ai/common'
import { hashContent } from './contract.ts'
import { submitRiskHints } from './contract-risk-hints.ts'
import { mergeOpenApiSpec } from './merge-spec.ts'
import type { BusinessSystemStore } from './schema.ts'

/** 路径段消毒（systemId / moduleScope 拼文件路径前先过一遍，防穿越）。 */
function safeSegment(input: string): string {
  const s = input.replace(/[^A-Za-z0-9_-]/g, '_').replace(/_{2,}/g, '_')
  return s === '' ? 'default' : s.slice(0, 64)
}

/** draft_path 相对 cwd 时解析成绝对路径（write_contract 在 DSH 进程 cwd 下写相对路径）。 */
export function resolveDraftPath(p: string): string {
  return isAbsolute(p) ? p : join(process.cwd(), p)
}

/** 合并后的正式契约指纹：对规范化 JSON 文本求 hash（与 write_contract 的 specHash 同源算法）。 */
function specHashOf(spec: Record<string, unknown>): string {
  return hashContent(`${JSON.stringify(spec, null, 2)}\n`)
}

/** history 目录里选一个不冲突的落点（同名加 -2 / -3 …，不覆盖已有归档）。 */
function uniqueArchivePath(dir: string, fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName
  const ext = dot > 0 ? fileName.slice(dot) : ''
  let candidate = join(dir, fileName)
  let n = 2
  while (existsSync(candidate)) {
    candidate = join(dir, `${stem}-${n}${ext}`)
    n += 1
  }
  return candidate
}

/** 读已有正式契约里的 mergedVersions（坏文件 / 没有 → 空数组）。 */
function readMergedVersions(canonicalPath: string): string[] {
  if (!existsSync(canonicalPath)) return []
  try {
    const parsed = JSON.parse(readFileSync(canonicalPath, 'utf8')) as { mergedVersions?: unknown }
    return Array.isArray(parsed.mergedVersions)
      ? parsed.mergedVersions.filter((v): v is string => typeof v === 'string')
      : []
  } catch {
    return []
  }
}

export interface ContractManifestLike {
  version?: string
  specHash?: string
  generatedAt?: string
  risk?: Record<string, number>
  coverage?: { ratio?: number; gaps?: number }
}

/** 读契约 manifest（draft 目录下 contract-manifest.json；缺文件返回 null）。 */
export function readManifest(draftDir: string): ContractManifestLike | null {
  try {
    return JSON.parse(readFileSync(join(draftDir, 'contract-manifest.json'), 'utf8')) as ContractManifestLike
  } catch {
    return null
  }
}

export interface CommitResult {
  ok: true
  committedPath: string
  version: string
  specHash: string
  /**
   * **软提示**（不阻断）：如"提交 / 申请类端点没声明 x-risk-level"。
   * 前端 / 模型侧只需原样展示，不要据此判定提交失败。
   */
  warnings: string[]
  merged: {
    mergedVersions: string[]
    repointedContracts: number
    supersededContracts: number
    archivePath: string
    [key: string]: unknown
  }
}

/**
 * 按契约关联 id 提交：draft.json 读出来 → 与已有正式契约合并 → 写唯一正式契约 → 台账置 committed。
 *
 * 失败一律 throw（调用方决定怎么报给人看）；成功返回这次合并的账目（版本、指纹、归档路径）。
 */
export async function commitDraftContract(
  store: BusinessSystemStore,
  contractId: number,
): Promise<CommitResult> {
  const row = await store.getOpenApi(contractId)
  if (row === null) throw new Error(`契约关联不存在: ${contractId}`)
  if (row.status !== 'draft') throw new Error(`该契约已是 ${row.status}，无需重复提交`)

  const draftDir = dirname(resolveDraftPath(row.draft_path))
  const manifest = readManifest(draftDir)
  const version = (manifest?.version ?? '').trim() || row.version || 'v1'
  const specHash = (manifest?.specHash ?? '').trim() || row.spec_hash

  const draftJsonPath = join(draftDir, 'draft.json')
  if (!existsSync(draftJsonPath)) {
    throw new Error(`找不到契约草稿（${draftJsonPath}）：请先重新生成契约（openapi_write_contract），再导入`)
  }
  let incoming: unknown
  try {
    incoming = JSON.parse(readFileSync(draftJsonPath, 'utf8'))
  } catch (err) {
    throw new Error(`draft.json 损坏：${err instanceof Error ? err.message : String(err)}`)
  }
  if (incoming === null || typeof incoming !== 'object' || Array.isArray(incoming)) {
    throw new Error('draft.json 不是 OpenAPI 对象（{openapi, info, paths, …}）')
  }
  const incomingSpec = incoming as Record<string, unknown>

  const canonicalPath = forgeSystemContractFile(row.system_id)
  const historyDir = forgeSystemContractHistoryDir(row.system_id)
  mkdirSync(historyDir, { recursive: true })

  // 已有正式契约 → 与本次导入合并（读坏了就当没有，坏文件会被下面归档进 history 不覆盖丢失）
  let baseSpec: Record<string, unknown> | undefined
  if (existsSync(canonicalPath)) {
    try {
      const parsed = JSON.parse(readFileSync(canonicalPath, 'utf8')) as { spec?: Record<string, unknown> }
      const doc = parsed.spec !== undefined && parsed.spec !== null ? parsed.spec : (parsed as Record<string, unknown>)
      if (doc !== null && typeof doc === 'object' && !Array.isArray(doc)) baseSpec = doc
    } catch {
      baseSpec = undefined
    }
  }
  const merged = mergeOpenApiSpec(baseSpec, incomingSpec)
  const mergedHash = specHashOf(merged.spec)

  // 本次导入的原始版本留档（同名不覆盖：加序号），同时把顶层旧版本文件收进 history
  const archivePath = uniqueArchivePath(historyDir, `v-${safeSegment(version)}.json`)
  writeFileSync(archivePath, `${JSON.stringify(incomingSpec, null, 2)}\n`, 'utf8')
  const keptPaths = new Set<string>([canonicalPath])
  const sysRows = await store.listOpenApi(row.system_id)
  for (const r of sysRows) {
    if (r.status === 'approved' && r.committed_path !== '') keptPaths.add(r.committed_path)
  }
  for (const f of readdirSync(dirname(canonicalPath))) {
    const full = join(dirname(canonicalPath), f)
    if (!f.endsWith('.json') || full === canonicalPath) continue
    if (keptPaths.has(full)) continue
    try {
      renameSync(full, uniqueArchivePath(historyDir, f))
    } catch {
      /* 归档失败不阻塞提交：文件留在原地即可 */
    }
  }

  const mergedVersions = readMergedVersions(canonicalPath)
  if (!mergedVersions.includes(version)) mergedVersions.push(version)
  const committed = {
    systemId: row.system_id,
    version,
    specHash: mergedHash,
    committedAt: new Date().toISOString(),
    /** 这份正式契约由哪些版本合并而来（审计用；文件本身只有一份）。 */
    mergedVersions,
    spec: merged.spec,
  }
  writeFileSync(canonicalPath, `${JSON.stringify(committed, null, 2)}\n`, 'utf8')
  await store.commitOpenApi(row.id, { version, committedPath: canonicalPath, specHash: mergedHash })
  const repointed = await store.repointCommittedOpenApi(row.system_id, canonicalPath)
  // 刚提交的这条就是「当前契约」，其余已提交行退成 superseded
  // （用户 2026-11-18：多条「已提交」一律以最新为准，不再显示两条）
  const superseded = await store.supersedeOtherCommits(row.system_id, row.id)
  // ★ 软提示（不阻断）：提交/申请类端点没标 x-risk-level 时，用户事后才发现"我配的规则没生效"。
  //   在这里算一次、随结果带回，前端与技能工具都能原样展示。
  const warnings = submitRiskHints(merged.spec)
  if (warnings.length > 0) {
    // 关键节点：契约提交成功但存在"配了规则也不会生效"的端点 —— 留一行 warn 便于回溯
    getDefaultLogger('dasep-business-forge').warn('契约已提交，但存在未声明风险等级的提交/申请类端点', {
      where: 'dasep-business/backend/src/openapi-forge/contract-commit.ts#commitDraftContract',
      fields: { systemId: row.system_id, version, count: warnings.length },
    })
  }
  return {
    ok: true,
    committedPath: canonicalPath,
    version,
    specHash: mergedHash,
    warnings,
    merged: {
      ...merged.stats,
      mergedVersions,
      repointedContracts: repointed,
      supersededContracts: superseded,
      archivePath,
    },
  }
}
