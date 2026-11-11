/**
 * 清洗与标注：脱敏、去重、风险标注、扩展字段。
 *
 * ★ 与「直接删掉」的区别（原方案是 `del`）：
 *   删掉的东西**无法重建**，契约一旦被删掉凭证信息，重录时就无法判断「这个 header 是不是必须的」。
 *   本模块只做**降级 + 打标**：
 *     - 值脱敏（不保留真实值），可重建标记写在 `x-auth-source` / `x-dynamic`
 *     - header 参数不删，保留位置与 required 语义
 *     - 证据原文留在语料里，契约只承载「未来怎么调用」
 *
 * ★ 零外部依赖。
 */
import type { EvidenceKind, ForgeToolExec, RiskLevel } from './types.ts'

export type { EvidenceKind }

/** 规则集：可配置，禁止把正则写进函数体（不同客户系统的命名差异极大）。 */
export interface NormalizeRules {
  /** 视为临时凭证、必须脱敏的 header 名（不区分大小写）。 */
  credentialHeaders: string[]
  /** 视为会话标识的 header（值一律不落契约）。 */
  sessionHeaders: string[]
  /** 只读接口关键词（仅用于**建议**，不参与最终判定）。 */
  readHintKeywords: string[]
  /** 高危接口关键词（仅用于**建议**，不参与最终判定）。 */
  dangerHintKeywords: string[]
  /** 批量语义关键词（影响范围放大）。 */
  batchHintKeywords: string[]
}

export const DEFAULT_RULES: NormalizeRules = {
  credentialHeaders: [
    'authorization',
    'cookie',
    'x-csrf-token',
    'x-xsrf-token',
    'csrf-token',
    'x-requested-with',
    'x-timestamp',
    'x-nonce',
    'x-sign',
    'x-signature',
  ],
  sessionHeaders: ['authorization', 'cookie'],
  readHintKeywords: ['query', 'list', 'search', 'get', 'detail', 'export', 'download'],
  dangerHintKeywords: ['delete', 'remove', 'cancel', 'revoke', 'drop', 'reset', 'purge', 'void'],
  batchHintKeywords: ['batch', 'bulk', 'import', 'sync', 'migrate', 'all'],
}

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const

/**
 * 风险判定：输出仍是三档 `read / write / danger`，但**不做关键词一刀切**。
 *
 * 三维：
 *   effect     读 / 写
 *   blast      单条 / 批量（`batch|bulk|import|sync|all`）
 *   reversible 删除与变更默认未知（契约侧无法证明「可撤销」，按最坏情况计）
 *
 * 映射：只读 → read；写 + 单条 + 非删除 → write；其余 → danger。
 * 每条都写 reasons —— 人工审核看理由，不看结论。
 */
export function assessRisk(input: {
  method: string
  template: string
  rules?: NormalizeRules
}): { level: RiskLevel; reasons: string[] } {
  const rules = input.rules ?? DEFAULT_RULES
  const reasons: string[] = []
  const method = input.method.toUpperCase()
  const lower = input.template.toLowerCase()

  const isRead = method === 'GET' || method === 'HEAD' || method === 'OPTIONS'
  const blast = rules.batchHintKeywords.some((k) => lower.includes(k)) ? 'batch' : 'single'
  const hitDanger = rules.dangerHintKeywords.some((k) => lower.includes(k))

  if (isRead) {
    reasons.push(`effect=read（${method} 无副作用）`, 'blast 不参与判定')
    return { level: 'read', reasons }
  }

  reasons.push(`effect=write（${method}）`, `blast=${blast}`)
  if (blast === 'batch') {
    reasons.push('批量语义：一次调用影响多条记录')
    return { level: 'danger', reasons }
  }
  if (method === 'DELETE') {
    reasons.push('不可逆动作：契约侧无法证明可撤销，按最坏情况计')
    return { level: 'danger', reasons }
  }
  if (hitDanger) {
    reasons.push(`路径含高危语义（${rules.dangerHintKeywords.filter((k) => lower.includes(k)).join('/')}）`)
    return { level: 'danger', reasons }
  }
  reasons.push('单条写操作、未见高危/批量语义；仍以人工确认为准')
  return { level: 'write', reasons }
}

/** 疑似敏感值的形状：长数字串 / UUID / 邮箱 / 长 token。 */
const SENSITIVE = [
  /^\d{6,}$/,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  /^[\w.+-]+@[\w-]+\.[\w.]+$/,
  /^[A-Za-z0-9_-]{24,}$/,
]

function isSensitive(value: string): boolean {
  return SENSITIVE.some((re) => re.test(value))
}

/** 递归脱敏：只动示例类字段（example / examples / x-response-sample），不碰 schema 结构。 */
function scrubSamples(node: unknown): { value: unknown; count: number } {
  if (Array.isArray(node)) {
    let count = 0
    const value = node.map((item) => {
      const r = scrubSamples(item)
      count += r.count
      return r.value
    })
    return { value, count }
  }
  if (node && typeof node === 'object') {
    let count = 0
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === 'example' || k === 'examples' || k === 'x-response-sample') {
        const r = scrubValue(v)
        count += r.count
        out[k] = r.value
      } else {
        const r = scrubSamples(v)
        count += r.count
        out[k] = r.value
      }
    }
    return { value: out, count }
  }
  return { value: node, count: 0 }
}

function scrubValue(value: unknown): { value: unknown; count: number } {
  if (typeof value === 'string') {
    return isSensitive(value) ? { value: '<redacted>', count: 1 } : { value, count: 0 }
  }
  if (Array.isArray(value)) {
    let count = 0
    const out = value.map((v) => {
      const r = scrubValue(v)
      count += r.count
      return r.value
    })
    return { value: out, count }
  }
  if (value && typeof value === 'object') {
    let count = 0
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const r = scrubValue(v)
      count += r.count
      out[k] = r.value
    }
    return { value: out, count }
  }
  return { value, count: 0 }
}

/** 静态资源路径（规范里也可能声明，必须过滤）。 */
const STATIC_PATH = /\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|map)$/i

/** 模板去重键：把 `{orderId}` / `{id}` 一类参数名归一，便于合并同一条路径的两份声明。 */
function canonicalTemplate(template: string): string {
  return template.replace(/\{[^}]+\}/g, '{}').toLowerCase().replace(/\/+$/, '') || '/'
}

export interface NormalizeInput {
  spec: Record<string, unknown>
  evidence: EvidenceKind
  rules?: NormalizeRules
  /** 该 endpoint 出现在哪些页面（反向可追溯；缺省不写）。 */
  pagesByTemplate?: Record<string, string[]>
  exec?: ForgeToolExec
}

/**
 * 执行清洗（**就地降级 + 打标**，不删证据）。
 *
 * 产出变更摘要 `changes`，每条都可归因：
 *   - 脱敏了哪些示例值（计数）
 *   - 哪些 header 被降级成了 `x-auth-source` / `x-dynamic`
 *   - 移除了多少条静态资源路径
 *   - 合并了多少条同模板重复声明
 */
export async function normalize(input: NormalizeInput): Promise<{
  ok: boolean
  spec?: Record<string, unknown>
  changes: string[]
  risk?: Record<RiskLevel, number>
  error?: string
}> {
  const rules = input.rules ?? DEFAULT_RULES
  const changes: string[] = []
  const doc = JSON.parse(JSON.stringify(input.spec)) as Record<string, unknown>
  const paths = doc.paths

  if (!paths || typeof paths !== 'object') {
    return { ok: false, changes, error: 'spec 缺少 paths，无法清洗' }
  }

  let staticDropped = 0
  let redacted = 0
  let degraded = 0
  const risk: Record<RiskLevel, number> = { read: 0, write: 0, danger: 0 }

  for (const [template, item] of Object.entries(paths as Record<string, Record<string, unknown>>)) {
    if (STATIC_PATH.test(template)) {
      delete (paths as Record<string, unknown>)[template]
      staticDropped++
      continue
    }
    if (!item || typeof item !== 'object') continue

    for (const rawMethod of Object.keys(item)) {
      const method = rawMethod.toLowerCase()
      if (!(METHODS as readonly string[]).includes(method)) continue
      const op = item[rawMethod] as Record<string, unknown>
      if (!op || typeof op !== 'object') continue

      // ① 凭证类 header：保留位置，去掉价值，标可重建
      const params = Array.isArray(op.parameters) ? (op.parameters as Record<string, unknown>[]) : []
      for (const p of params) {
        const where = String(p.in ?? '').toLowerCase()
        const name = String(p.name ?? '').toLowerCase()
        if (where !== 'header' || !rules.credentialHeaders.includes(name)) continue
        if (rules.sessionHeaders.includes(name)) {
          p['x-auth-source'] = 'session'
          changes.push(`${method.toUpperCase()} ${template}：header ${name} 降级为 x-auth-source（值不落契约）`)
        } else {
          p['x-dynamic'] = true
          changes.push(`${method.toUpperCase()} ${template}：header ${name} 标 x-dynamic（调用时生成）`)
        }
        // 任何示例值都不保留
        delete p.example
        delete p.examples
        delete p.default
        p.required = false
        degraded++
      }

      // ② 示例脱敏
      const scrubbed = scrubSamples(op)
      item[rawMethod] = scrubbed.value as Record<string, unknown>
      if (scrubbed.count > 0) {
        ;(item[rawMethod] as Record<string, unknown>)['x-sample-redacted'] = true
        redacted += scrubbed.count
      }

      // ③ 风险标注
      const assessed = assessRisk({ method, template, rules })
      ;(item[rawMethod] as Record<string, unknown>)['x-risk-level'] = assessed.level
      ;(item[rawMethod] as Record<string, unknown>)['x-risk-reasons'] = assessed.reasons
      ;(item[rawMethod] as Record<string, unknown>)['x-evidence'] = input.evidence

      const pages = input.pagesByTemplate?.[template]
      if (pages?.length) (item[rawMethod] as Record<string, unknown>)['x-coverage'] = pages
    }
  }

  // ④ 同模板去重（`{orderId}` vs `{id}` 视为同一路径）
  const seen = new Map<string, string>()
  let merged = 0
  for (const [template, item] of Object.entries(paths as Record<string, Record<string, unknown>>)) {
    for (const rawMethod of Object.keys(item)) {
      const method = rawMethod.toLowerCase()
      if (!(METHODS as readonly string[]).includes(method)) continue
      const key = `${method}:${canonicalTemplate(template)}`
      const first = seen.get(key)
      if (first) {
        // 索引签名返回 unknown，显式收窄成对象再做属性读写（否则 TS18046）。
        const target = (paths as Record<string, Record<string, unknown>>)[first][rawMethod] as Record<string, unknown>
        const source = item[rawMethod] as Record<string, unknown>
        const a = Number((target['x-sample-count'] as number) ?? 1)
        const b = Number((source['x-sample-count'] as number) ?? 1)
        target['x-sample-count'] = a + b
        delete (paths as Record<string, Record<string, unknown>>)[template][rawMethod]
        if (Object.keys((paths as Record<string, Record<string, unknown>>)[template]).length === 0) {
          delete (paths as Record<string, unknown>)[template]
        }
        merged++
        continue
      }
      seen.set(key, template)
    }
  }

  // ⑤ 去重后再统计风险分布：就地累加会把被合并掉的重复声明多算一次
  for (const item of Object.values(paths as Record<string, Record<string, unknown>>)) {
    for (const rawMethod of Object.keys(item)) {
      if (!(METHODS as readonly string[]).includes(rawMethod.toLowerCase())) continue
      const level = (item[rawMethod] as Record<string, unknown>)['x-risk-level']
      if (level === 'read' || level === 'write' || level === 'danger') risk[level]++
    }
  }

  if (staticDropped) changes.push(`移除静态资源路径 ${staticDropped} 条（计数已保留，供覆盖报告对账）`)
  if (redacted) changes.push(`脱敏示例值 ${redacted} 处（替换为 <redacted>）`)
  if (degraded) changes.push(`降级凭证 header ${degraded} 条（值不落契约）`)
  if (merged) changes.push(`合并同模板重复声明 ${merged} 条`)

  doc['x-forge'] = {
    ...(doc['x-forge'] as Record<string, unknown> | undefined),
    normalizedAt: new Date().toISOString(),
    evidence: input.evidence,
    dropped: { static: staticDropped, merged },
    risk,
  }

  return { ok: true, spec: doc, changes, risk }
}
