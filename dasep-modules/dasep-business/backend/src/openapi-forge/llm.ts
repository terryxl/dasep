/**
 * 模块4：LLM 增强（可插拔的 LlmPort + **硬白名单**）。
 *
 * ★ 原方案的缺陷：「靠 prompt 说'严禁编造'」没有任何保证。模型一定会补出
 *   不存在的字段（尤其 `x-mcp-depends` 那种需要推理的地方），而这些字段会直接
 *   变成下游 MCP 工具的必填参数 —— 调用必失败，且故障点在运行时不在生成时。
 *
 * 本模块的做法：
 *   1. **规则先行**：工具名与描述先用确定性规则生成（不依赖模型，永远可用）；
 *   2. LLM 只做**改写**，且输出必须逐条过白名单校验——path/method/参数名/依赖目标
 *      必须是原有 spec 里已存在的，任何新东西**直接丢弃并记 `rejected`**；
 *   3. 落 `x-desc-source: rule | llm`，人工审核一眼看出哪条是模型写的。
 *
 * ★ 零外部依赖：LlmPort 由宿主注入（`setLlmPort`），本目录不 import 主程序，
 *   也不读任何密钥/配置 —— 守住 I10。
 */
import type { ForgeToolExec } from './types.ts'

/** 宿主注入的生成能力。core 不认识 provider/model，只认识"给提示词、还文本"。 */
export interface LlmPort {
  generate(input: { system: string; prompt: string; maxTokens?: number }): Promise<string>
}

let port: LlmPort | null = null

/** 宿主注册桥调用；传 null 即卸载（回到纯规则模式）。 */
export function setLlmPort(next: LlmPort | null): void {
  port = next
}

export function llmPortReady(): boolean {
  return port !== null
}

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const
const TOOL_NAME = /^[a-z][a-z0-9_]{1,63}$/
const MAX_OPS = 60

export interface EnhanceReject {
  target: string
  reason: string
}

export interface EnhanceResult {
  ok: boolean
  spec: Record<string, unknown>
  mode: 'llm' | 'rule'
  applied: string[]
  rejected: EnhanceReject[]
  error?: string
}

type Spec = Record<string, unknown>
type Op = Record<string, unknown>

function ops(spec: Spec): Array<{ template: string; method: string; op: Op }> {
  const out: Array<{ template: string; method: string; op: Op }> = []
  const paths = (spec.paths ?? {}) as Record<string, Record<string, unknown>>
  for (const [template, item] of Object.entries(paths)) {
    if (!item || typeof item !== 'object') continue
    for (const rawMethod of Object.keys(item)) {
      const method = rawMethod.toLowerCase()
      if (!(METHODS as readonly string[]).includes(method)) continue
      const op = item[rawMethod]
      if (!op || typeof op !== 'object') continue
      out.push({ template, method, op: op as Op })
    }
  }
  return out
}

/** 确定性工具名：`get` + 路径段（参数段保留名字），同分则加序号。 */
export function ruleToolName(method: string, template: string, taken: Set<string>): string {
  const segs = template
    .split('/')
    .filter(Boolean)
    .map((s) => s.replace(/[{}]/g, '').replace(/[^A-Za-z0-9]+/g, '_'))
    .filter(Boolean)
  let base = `${method}_${segs.join('_')}`.toLowerCase()
  if (!TOOL_NAME.test(base)) base = `${method}_root`
  let name = base
  let i = 2
  while (taken.has(name)) {
    name = `${base}_${i}`
    i += 1
  }
  taken.add(name)
  return name
}

const VERB: Record<string, string> = {
  get: '查询',
  post: '提交',
  put: '更新',
  patch: '局部更新',
  delete: '删除',
  head: '探测',
  options: '预检',
}

/** 规则描述：不翻译业务含义，只如实说明「发什么请求」，并标注来源。 */
export function ruleDescription(method: string, template: string): string {
  const verb = VERB[method] ?? method.toUpperCase()
  return `${verb} ${method.toUpperCase()} ${template}（规则生成，业务含义待人工或模型补充）`
}

/** 给模型的输入切片：只给 op 摘要，不给整份 spec（省 token，也减少它"发挥"的空间）。 */
function buildPrompt(spec: Spec, context?: string): { system: string; prompt: string } {
  const system = [
    '你是 OpenAPI 契约增强助手，为下游 MCP 工具生成中文描述。',
    '硬规则：只能使用输入中已存在的 path / method / 参数名；禁止新增任何 path、method、参数、字段。',
    '只能改写 summary / description / 参数 description，并给出 toolName 与 depends。',
    'toolName 必须匹配 ^[a-z][a-z0-9_]{1,63}$ 且全局唯一，语义化（英文蛇形，动词开头）。',
    'depends 只在「必须先调用别的接口拿到 id/token 才能调用本接口」时填写，且目标必须是输入里存在的接口；不确定就留空数组。',
    '只输出 JSON 数组，不要解释、不要代码块外的文字。每个元素形如：',
    '{"path":"/api/orders/{orderId}","method":"get","toolName":"get_order_detail","summary":"查询订单详情","description":"按订单号查询订单当前状态","parameters":[{"name":"orderId","in":"path","description":"订单号"}],"depends":[]}',
  ].join('\n')

  const items = ops(spec).slice(0, MAX_OPS).map(({ template, method, op }) => {
    const params = Array.isArray(op.parameters) ? (op.parameters as Record<string, unknown>[]) : []
    return {
      path: template,
      method,
      summary: typeof op.summary === 'string' ? op.summary.slice(0, 120) : '',
      description: typeof op.description === 'string' ? op.description.slice(0, 300) : '',
      parameters: params.slice(0, 20).map((p) => ({
        name: String(p.name ?? ''),
        in: String(p.in ?? ''),
        required: p.required === true,
      })),
      hasBody: Boolean(op.requestBody),
      sampleKeys: sampleKeysOf(op),
    }
  })

  const prompt = [
    context ? `页面上下文（仅供理解业务，不得据此新增字段）：\n${context.slice(0, 2000)}\n` : '',
    `待增强接口（共 ${items.length} 条，多余接口已截断）：`,
    JSON.stringify(items, null, 1),
  ].filter(Boolean).join('\n\n')

  return { system, prompt }
}

function sampleKeysOf(op: Op): string[] {
  const sample = op['x-response-sample']
  if (!sample || typeof sample !== 'object' || Array.isArray(sample)) return []
  return Object.keys(sample as Record<string, unknown>).slice(0, 15)
}

function stripFences(text: string): string {
  const t = text.trim()
  const start = t.indexOf('[')
  const end = t.lastIndexOf(']')
  if (start >= 0 && end > start) return t.slice(start, end + 1)
  return t
}

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  // 去掉控制字符（模型偶尔会吐 \u0000）
  const t = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim()
  if (!t) return undefined
  return t.length > max ? `${t.slice(0, max)}…` : t
}

interface Edit {
  path?: unknown
  method?: unknown
  toolName?: unknown
  summary?: unknown
  description?: unknown
  parameters?: unknown
  depends?: unknown
}

/**
 * 应用编辑，**逐条对白名单校验**。返回 applied 摘要与 rejected 明细。
 * 这里不抛错：单条不合法只丢这一条，不影响其余增强结果。
 */
export function applyEdits(
  spec: Spec,
  edits: Edit[],
  taken: Set<string>,
): { applied: string[]; rejected: EnhanceReject[] } {
  const applied: string[] = []
  const rejected: EnhanceReject[] = []
  const byKey = new Map<string, Op>()
  for (const { template, method, op } of ops(spec)) byKey.set(`${method} ${template}`, op)

  for (const edit of edits) {
    const path = typeof edit.path === 'string' ? edit.path : ''
    const method = typeof edit.method === 'string' ? edit.method.toLowerCase() : ''
    const target = `${method.toUpperCase()} ${path}`
    const op = byKey.get(`${method} ${path}`)
    if (!op) {
      rejected.push({ target, reason: '接口不存在（禁止新增 path/method）' })
      continue
    }

    // toolName：格式 + 唯一性
    const toolName = typeof edit.toolName === 'string' ? edit.toolName.trim() : ''
    if (toolName) {
      const existing = typeof op['x-mcp-tool-name'] === 'string' ? (op['x-mcp-tool-name'] as string) : ''
      if (!TOOL_NAME.test(toolName)) {
        rejected.push({ target, reason: `toolName 不合法（须 ^[a-z][a-z0-9_]{1,63}$）：${toolName}` })
      } else if (toolName !== existing && taken.has(toolName)) {
        rejected.push({ target, reason: `toolName 重复：${toolName}` })
      } else {
        taken.add(toolName)
        op['x-mcp-tool-name'] = toolName
        applied.push(`${target}: toolName=${toolName}`)
      }
    }

    const summary = cleanText(edit.summary, 120)
    if (summary) {
      op.summary = summary
      applied.push(`${target}: summary`)
    }
    const description = cleanText(edit.description, 800)
    if (description) {
      op.description = description
      applied.push(`${target}: description`)
    }

    // 参数描述：名字 + 位置都必须已存在
    if (Array.isArray(edit.parameters)) {
      const params = Array.isArray(op.parameters) ? (op.parameters as Record<string, unknown>[]) : []
      for (const raw of edit.parameters as Record<string, unknown>[]) {
        const name = String(raw?.name ?? '')
        const where = String(raw?.in ?? '')
        const desc = cleanText(raw?.description, 200)
        if (!desc) continue
        const hit = params.find((p) => String(p.name ?? '') === name && String(p.in ?? '') === where)
        if (!hit) {
          rejected.push({ target, reason: `参数不存在（禁止新增）：${where}:${name}` })
          continue
        }
        hit.description = desc
        applied.push(`${target}: param ${where}:${name}`)
      }
    }

    // 依赖：目标必须存在，且不能指向自己
    if (Array.isArray(edit.depends)) {
      const valid: Array<{ method: string; path: string; reason?: string }> = []
      for (const raw of edit.depends as Record<string, unknown>[]) {
        const dPath = typeof raw?.path === 'string' ? raw.path : ''
        const dMethod = typeof raw?.method === 'string' ? raw.method.toLowerCase() : ''
        if (`${dMethod} ${dPath}` === `${method} ${path}`) {
          rejected.push({ target, reason: '依赖指向自身' })
          continue
        }
        if (!byKey.has(`${dMethod} ${dPath}`)) {
          rejected.push({ target, reason: `依赖目标不存在（禁止杜撰）：${dMethod.toUpperCase()} ${dPath}` })
          continue
        }
        valid.push({ method: dMethod, path: dPath, reason: cleanText(raw?.reason, 200) })
      }
      if (valid.length > 0) {
        op['x-mcp-depends'] = valid
        op['x-depends-source'] = 'llm'
        applied.push(`${target}: depends ×${valid.length}`)
      }
    }

    op['x-desc-source'] = 'llm'
  }

  return { applied, rejected }
}

/**
 * 增强入口。
 *
 * 顺序：先规则（保证任何情况下都有可用工具名）→ 再 LLM 改写（失败/无端口则保持规则结果）。
 * 返回值里的 `mode` 告诉你最终描述的来源，不要把它当成"成功/失败"。
 */
export async function enhance(input: {
  spec: Spec
  context?: string
  llm?: LlmPort | null
  exec?: ForgeToolExec
}): Promise<EnhanceResult> {
  const spec = JSON.parse(JSON.stringify(input.spec)) as Spec
  const applied: string[] = []
  const rejected: EnhanceReject[] = []
  const taken = new Set<string>()

  // ① 规则兜底：每个 op 都有工具名；缺描述就补规则描述
  for (const { template, method, op } of ops(spec)) {
    const name = ruleToolName(method, template, taken)
    op['x-mcp-tool-name'] = name
    applied.push(`${method.toUpperCase()} ${template}: toolName(rule)=${name}`)
    if (typeof op.summary !== 'string' || !op.summary.trim()) op.summary = ruleDescription(method, template)
    if (!Array.isArray(op['x-mcp-depends'])) op['x-mcp-depends'] = []
    op['x-desc-source'] = 'rule'
  }

  // ② LLM 改写（可选）
  const llm = input.llm === undefined ? port : input.llm
  let mode: 'llm' | 'rule' = 'rule'
  let error: string | undefined

  if (llm !== null && typeof llm?.generate === 'function') {
    try {
      const { system, prompt } = buildPrompt(spec, input.context)
      const text = await llm.generate({ system, prompt, maxTokens: 4096 })
      const parsed: unknown = JSON.parse(stripFences(text))
      const list = Array.isArray(parsed)
        ? (parsed as Edit[])
        : Array.isArray((parsed as { edits?: Edit[] })?.edits)
          ? ((parsed as { edits?: Edit[] }).edits as Edit[])
          : null
      if (list === null) throw new Error('模型返回的不是数组')

      const res = applyEdits(spec, list, taken)
      applied.push(...res.applied)
      rejected.push(...res.rejected)
      mode = 'llm'
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
      // 失败不抛：规则结果已经是可用契约，LLM 只是加分项
    }
  }

  // ③ 落摘要（不含模型原文，只留计数与拒绝原因，便于审核追溯）
  spec['x-forge'] = {
    ...(spec['x-forge'] as Record<string, unknown> | undefined),
    enhance: { mode, appliedCount: applied.length, rejectedCount: rejected.length },
  }

  return { ok: true, spec, mode, applied, rejected, error }
}
