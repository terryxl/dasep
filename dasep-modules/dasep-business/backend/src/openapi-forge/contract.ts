/**
 * 契约落盘与指纹。
 *
 * ★ 审核卡点的关键是**指纹**：只有冻结 specHash + corpusHash + 生成时间，
 *   重录之后才有 diff 的基准；否则「第二版和第一版差在哪」永远说不清。
 *
 * 产物目录（工作区内，不出工作区）：
 *   openapi-forge/<systemId>/
 *     build.json                     编译+清洗后的 spec（工具之间传递用，不对外）
 *     contract/draft.json            ★ 唯一契约文件（裸 spec 对象）：连接器 / 设置页导入 / commit 共用
 *     contract/contract-manifest.json 指纹 + 风险分布 + 覆盖摘要
 *     contract/history/<ts>.json     每一版留档（重录 diff 的基准）
 *     corpus/                        录制语料（evidence=har 时）
 *     coverage.json / coverage-report.md
 *
 * ⚠️ 本模块**不写** approved.yaml —— 审核通过是人工动作，程序不替代（见文档 §6）。
 *
 * ★ 零外部依赖：只用 node:crypto / node:fs / node:path。
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ContractManifest, EvidenceKind, ForgeToolExec, RiskLevel } from './types.ts'
import { forgeContractDir, forgeSystemDir } from './paths.ts'

/** 规范化后求 sha256：yaml 文本按行 trim 尾空格 + 统一 LF，避免换行差异导致 hash 漂移。 */
export function hashContent(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '')
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

/** 契约目录（相对 workspace）。 */
export function contractDir(systemId: string, exec?: ForgeToolExec): string {
  return forgeContractDir(systemId, exec)
}

/** 工件的根目录（build.json / corpus / coverage 都在这里）。 */
export function forgeBaseDir(systemId: string, exec?: ForgeToolExec): string {
  return forgeSystemDir(systemId, exec)
}

// ─────────────────────────────────────────────────────────────
// 极简 YAML 序列化（块状风格，key 排序保证 specHash 稳定）
// ─────────────────────────────────────────────────────────────

const SAFE_KEY = /^[A-Za-z_$][A-Za-z0-9_$.\-/]*$/
const SAFE_SCALAR = /^[A-Za-z0-9_$][A-Za-z0-9_$.\-/@%+]*$/
const RESERVED = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', 'y', 'n', '~'])

function quote(s: string): string {
  return JSON.stringify(s)
}

function scalarText(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'string') {
    if (value === '') return '""'
    if (SAFE_SCALAR.test(value) && !RESERVED.has(value.toLowerCase()) && !/^[-+]?\d/.test(value)) return value
    return quote(value)
  }
  return quote(String(value))
}

function isContainer(value: unknown): boolean {
  return Array.isArray(value) || (typeof value === 'object' && value !== null)
}

function isEmptyContainer(value: unknown): boolean {
  return (Array.isArray(value) && value.length === 0) || (typeof value === 'object' && value !== null && Object.keys(value).length === 0)
}

function emit(value: unknown, indent: number): string[] {
  const pad = '  '.repeat(indent)

  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}[]`]
    const lines: string[] = []
    for (const item of value) {
      if (isContainer(item) && !isEmptyContainer(item)) {
        lines.push(`${pad}-`)
        lines.push(...emit(item, indent + 1))
      } else if (isEmptyContainer(item)) {
        lines.push(`${pad}- ${Array.isArray(item) ? '[]' : '{}'}`)
      } else {
        lines.push(`${pad}- ${scalarText(item)}`)
      }
    }
    return lines
  }

  if (typeof value === 'object' && value !== null) {
    const keys = Object.keys(value as Record<string, unknown>).sort()
    if (keys.length === 0) return [`${pad}{}`]
    const lines: string[] = []
    for (const key of keys) {
      const v = (value as Record<string, unknown>)[key]
      const k = SAFE_KEY.test(key) && !RESERVED.has(key.toLowerCase()) ? key : quote(key)
      if (isContainer(v) && !isEmptyContainer(v)) {
        lines.push(`${pad}${k}:`)
        lines.push(...emit(v, indent + 1))
      } else if (isEmptyContainer(v)) {
        lines.push(`${pad}${k}: ${Array.isArray(v) ? '[]' : '{}'}`)
      } else {
        lines.push(`${pad}${k}: ${scalarText(v)}`)
      }
    }
    return lines
  }

  return [`${pad}${scalarText(value)}`]
}

/** 任意 JSON 兼容结构 → YAML 文本（块状、key 升序、确定性输出）。 */
export function toYaml(value: unknown): string {
  return `${emit(value, 0).join('\n')}\n`
}

/** 从 spec 统计风险分布：只看 `x-risk-level`，不看 reasons。 */
export function riskDistribution(spec: Record<string, unknown>): Record<RiskLevel, number> {
  const risk: Record<RiskLevel, number> = { read: 0, write: 0, danger: 0 }
  const paths = (spec.paths ?? {}) as Record<string, Record<string, unknown>>
  for (const item of Object.values(paths)) {
    if (!item || typeof item !== 'object') continue
    for (const [method, op] of Object.entries(item)) {
      if (!['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'].includes(method.toLowerCase())) continue
      const level = (op as Record<string, unknown>)['x-risk-level']
      if (level === 'read' || level === 'write' || level === 'danger') risk[level]++
    }
  }
  return risk
}

/** 下一个版本号：v1, v2…（由 history 目录里已有版本数决定）。 */
function nextVersion(dir: string): string {
  const hist = join(dir, 'history')
  if (!existsSync(hist)) return 'v1'
  let n = 1
  // 只数 yaml，避免把临时文件算进去
  const files = new Set<string>()
  try {
    for (const entry of readFileSync(join(dir, '.versions'), 'utf8').split('\n')) {
      if (entry.trim()) files.add(entry.trim())
    }
  } catch {
    // 没有版本记录文件时按 v1 起
  }
  n = files.size + 1
  return `v${n}`
}

export interface WriteDraftInput {
  systemId: string
  systemName?: string
  /** 已清洗的 OpenAPI 文档。 */
  spec: Record<string, unknown>
  evidence: EvidenceKind
  /** 语料文本（native 来源时传规范原文），用于 corpusHash。 */
  corpusText: string
  coverage?: { ratio: number; gaps: number; mode?: 'corpus' | 'native' }
  exec?: ForgeToolExec
}

/**
 * 写出 draft 契约 + manifest。
 *
 * 行为约定：
 *   - 已存在 draft 时**先归档**到 `contract/history/<ts>.yaml`，再覆盖（不静默丢失上一版）
 *   - `specHash` 对**序列化后的文本**求（对象 key 顺序不稳定，不能对对象求）
 *   - 本函数不写 approved（人工动作，I1）
 */
export async function writeDraft(input: WriteDraftInput): Promise<{
  ok: boolean
  manifest?: ContractManifest
  dir?: string
  /** 写出去的 draft 原文（JSON 文本），调用方展示/回传用。 */
  draftText?: string
  error?: string
}> {
  try {
    if (input.systemName) {
      const info = (input.spec.info ?? {}) as Record<string, unknown>
      info.title = input.systemName
      input.spec.info = info
    }

    const dir = contractDir(input.systemId, input.exec)
    mkdirSync(join(dir, 'history'), { recursive: true })

    // ★ 单一真源：只写 `contract/draft.json`（裸 spec 对象）。
    //   技能交付、本地连接器 readSpec、设置页导入、commit 全读这一份 —— 用户口径
    //   「全域数映连接器应该全部共用一份」，不再并存 draft.yaml / draft.json 双胞胎。
    const draftPath = join(dir, 'draft.json')

    // 归档上一版（存在才归档，避免写空文件）
    if (existsSync(draftPath)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      copyFileSync(draftPath, join(dir, 'history', `${stamp}.json`))
    }

    const draftText = `${JSON.stringify(input.spec, null, 2)}\n`
    writeFileSync(draftPath, draftText, 'utf8')

    // specHash 仍对「块状 YAML 序列化」求：toYaml 会排 key + 统一换行，比 JSON 的
    // 键序更稳，历史指纹不会因为这次改格式而漂移（toYaml 只用于求指纹，不落盘）。
    const yaml = toYaml(input.spec)

    const manifest: ContractManifest = {
      systemId: input.systemId,
      version: nextVersion(dir),
      generatedAt: new Date().toISOString(),
      evidence: input.evidence,
      specHash: hashContent(yaml),
      corpusHash: hashContent(input.corpusText),
      risk: riskDistribution(input.spec),
      coverage: input.coverage ?? { ratio: 0, gaps: 0 },
    }

    writeFileSync(join(dir, 'contract-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

    // 记录版本，供下一次 nextVersion 递增
    try {
      const vf = join(dir, '.versions')
      const prev = existsSync(vf) ? readFileSync(vf, 'utf8') : ''
      writeFileSync(vf, `${prev}${manifest.version}\n`, 'utf8')
    } catch {
      // 版本记录失败不影响契约本身
    }

    return { ok: true, manifest, dir, draftText }
  } catch (err) {
    return { ok: false, error: `落盘失败：${err instanceof Error ? err.message : String(err)}` }
  }
}
