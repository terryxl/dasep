/**
 * 契约编译：证据 → OpenAPI 3.x 初稿。
 *
 * ★ 本模块是全链路的**唯一算法重心**，也是原方案漏掉的部分：
 *   HAR 里的路径是**具体值**（/order/12345/detail），契约里必须是**模板**（/order/{id}/detail）。
 *   路径归一做错，下游全部工具名、参数、依赖关系都会跟着错 —— 且错误是静默的。
 *
 * ★ 零外部依赖：只用 node:fs / node:path。
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseYaml, yamlErrorMessage } from './yaml.ts'
import type { EvidenceKind, ForgeToolExec } from './types.ts'

/** 一段证据：要么是原生规范原文，要么是语料目录（可多个，用于合并多次录制）。 */
export interface CompileInput {
  kind: EvidenceKind
  /**
   * native：规范原文（JSON / YAML 字符串，或已解析对象）；
   * har：语料目录绝对路径，**允许传数组** —— 多次录制的语料合并编译，用来补覆盖。
   */
  source?: unknown
  /** 系统 id（决定契约目录与 toolName 前缀）。 */
  systemId: string
  /** har 且未给 source 时使用的默认语料根。 */
  corpusRoot?: string
  exec?: ForgeToolExec
}

/** 编译产物：OpenAPI 3.x 文档（尚未清洗、未增强）。 */
export interface CompileOutput {
  ok: boolean
  spec?: Record<string, unknown>
  /** 归一过程中的告警（无法判定主键、类型冲突、被过滤的路径…）。 */
  warnings: string[]
  /** 编译统计，供覆盖报告与 manifest 使用。 */
  stats?: { concretePaths: number; templates: number; operations: number; dropped: number }
  error?: string
}

// ─────────────────────────────────────────────────────────────
// 路径模板化
// ─────────────────────────────────────────────────────────────

/** 疑似主键：纯数字 / UUID / 长 hex / 业务单号前缀。**保守**——判不出就保留字面量。 */
const ID_PATTERNS: readonly RegExp[] = [
  /^\d{1,}$/,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  /^[0-9a-f]{16,}$/i,
  /^[A-Z]{2,5}[_-]?\d{4,}$/,
]

export function isIdLike(segment: string): boolean {
  return ID_PATTERNS.some((re) => re.test(segment))
}

function singularize(word: string): string {
  const w = word.replace(/[-_]+/g, ' ').trim()
  if (!w) return 'id'
  // 只处理最常见的一层复数：orders → order；company → company
  if (/[a-z]s$/i.test(w) && !/(ss|us|is)$/i.test(w)) return w.slice(0, -1)
  return w
}

function toCamel(snakeish: string): string {
  return snakeish
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((part, i) => (i === 0 ? part.toLowerCase() : part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()))
    .join('')
}

/** 拆 URL：path 与 query（只取一次，query 不参与模板化）。 */
export function splitPath(urlOrPath: string): { path: string; query: Record<string, string[]> } {
  let pathname = urlOrPath
  let search = ''
  try {
    const u = new URL(urlOrPath, 'http://placeholder.local')
    pathname = u.pathname
    search = u.search
  } catch {
    const q = urlOrPath.indexOf('?')
    if (q >= 0) {
      pathname = urlOrPath.slice(0, q)
      search = urlOrPath.slice(q)
    }
  }
  const query: Record<string, string[]> = {}
  for (const [k, v] of new URLSearchParams(search)) {
    ;(query[k] ??= []).push(v)
  }
  return { path: pathname || '/', query }
}

function segmentsOf(path: string): string[] {
  return path.split('/').filter((s) => s.length > 0)
}

/** 形状键：把疑似主键的位置统一成 `{}`，用来把「同一模板的不同实例」聚到一起。 */
function shapeKey(segments: string[]): string {
  return segments.map((s) => (isIdLike(s) ? '{}' : s.toLowerCase())).join('/')
}

/**
 * 一组同形状的具体路径 → 模板。
 *
 * 参数名规则：取**前一个静态段**的单数形式 + `Id`（orders/123 → orderId）；
 * 前面没有静态段（`/123/detail`）时用 `id`；同模板内重名时追加序号。
 */
export function templateizeGroup(concretePaths: readonly string[]): {
  template: string
  params: string[]
  warnings: string[]
} {
  const warnings: string[] = []
  const first = concretePaths[0]
  if (!first) return { template: '/', params: [], warnings: ['空路径组'] }

  const segments = segmentsOf(splitPath(first).path)
  const used = new Set<string>()
  const paramNames: string[] = []
  const templateSegs: string[] = []

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (!isIdLike(seg)) {
      templateSegs.push(seg)
      continue
    }
    const prev = i > 0 ? segments[i - 1] : ''
    const base = prev && !isIdLike(prev) ? `${toCamel(singularize(prev))}Id` : 'id'
    let name = base
    let n = 2
    while (used.has(name)) name = `${base}${n++}`
    used.add(name)
    paramNames.push(name)
    templateSegs.push(`{${name}}`)
  }

  if (paramNames.length === 0 && concretePaths.length > 1) {
    // 同形状却没有可变段 → 说明这些「具体路径」其实是常量，不该合并
    warnings.push(`路径 ${first} 未识别出主键段，按字面量保留`)
  }

  return { template: `/${templateSegs.join('/')}`, params: paramNames, warnings }
}

/**
 * 批量模板化：按形状分组，逐组出模板。
 *
 * 无法判定主键的路径**保留字面量**并记 warning —— 宁可多一个死路径，
 * 也不要把常量误归一化成参数（后者会让工具参数凭空多一个必填 id）。
 */
export function templateizeSet(concretePaths: readonly string[]): {
  templates: Array<{ template: string; params: string[]; concrete: string[] }>
  warnings: string[]
} {
  const groups = new Map<string, { segments: string[]; paths: string[] }>()
  const warnings: string[] = []

  for (const raw of concretePaths) {
    const { path } = splitPath(raw)
    const segments = segmentsOf(path)
    const key = shapeKey(segments)
    const g = groups.get(key) ?? { segments, paths: [] }
    g.paths.push(path)
    groups.set(key, g)
  }

  const templates = [...groups.values()].map((g) => {
    const t = templateizeGroup(g.paths)
    warnings.push(...t.warnings)
    return { template: t.template, params: t.params, concrete: g.paths }
  })

  return { templates, warnings }
}

// ─────────────────────────────────────────────────────────────
// schema 归并
// ─────────────────────────────────────────────────────────────

type JsonSchema = Record<string, unknown>

function typeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * 多份 JSON 样本 → 一个 schema。
 *
 * 规则：全部样本都有的字段 → required；部分有 → 可选且标 `x-partial`；
 * 类型冲突 → 保留首个类型并标 `x-type-conflict`（**不擅自选一个**）。
 */
export function mergeJsonSamples(samples: readonly unknown[]): JsonSchema {
  const real = samples.filter((s) => s !== undefined)
  if (real.length === 0) return { type: 'object' }

  const types = new Set(real.map(typeOf))
  if (types.size > 1) {
    return { type: [...types][0], 'x-type-conflict': [...types] }
  }
  const t = [...types][0]

  if (t === 'object') {
    const objects = real as Record<string, unknown>[]
    const keys: string[] = []
    const counts = new Map<string, number>()
    for (const obj of objects) {
      for (const [k, v] of Object.entries(obj)) {
        if (!counts.has(k)) keys.push(k)
        counts.set(k, (counts.get(k) ?? 0) + 1)
        void v
      }
    }
    const properties: Record<string, JsonSchema> = {}
    const required: string[] = []
    for (const k of keys) {
      const vals = objects.filter((o) => k in o).map((o) => o[k])
      const schema = mergeJsonSamples(vals)
      const total = objects.filter((o) => k in o).length
      if (total === objects.length) {
        required.push(k)
      } else {
        schema['x-partial'] = true
      }
      properties[k] = schema
    }
    return { type: 'object', properties, ...(required.length ? { required } : {}) }
  }

  if (t === 'array') {
    const items = real.flatMap((v) => (Array.isArray(v) ? v.slice(0, 3) : []))
    return { type: 'array', items: items.length ? mergeJsonSamples(items) : { type: 'object' } }
  }

  const schema: JsonSchema = { type: t }
  if (t === 'string') {
    const sample = real.find((v) => typeof v === 'string') as string | undefined
    if (sample && /^\d{4}-\d{2}-\d{2}T/.test(sample)) schema.format = 'date-time'
  }
  return schema
}

// ─────────────────────────────────────────────────────────────
// swagger 2.0 → OpenAPI 3.x
// ─────────────────────────────────────────────────────────────

/** 深度重写 $ref 前缀（只做前缀映射，不改引用目标本身）。 */
function rewriteRefs(node: unknown, prefixes: Array<[RegExp, string]>): unknown {
  if (Array.isArray(node)) return node.map((n) => rewriteRefs(n, prefixes))
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === '$ref' && typeof v === 'string') {
        let ref = v
        for (const [re, to] of prefixes) ref = ref.replace(re, to)
        out[k] = ref
      } else {
        out[k] = rewriteRefs(v, prefixes)
      }
    }
    return out
  }
  return node
}

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const

/**
 * swagger 2.0 → OpenAPI 3.x。
 *
 * 只做**结构映射**，不引第三方库（客户端不背依赖）：
 * definitions→components.schemas、host/schemes/basePath→servers、
 * body/formData 参数→requestBody、responses.schema→content、securityDefinitions→securitySchemes。
 */
export function convertSwagger2(input: Record<string, unknown>): { spec: Record<string, unknown>; warnings: string[] } {
  const warnings: string[] = []
  const doc = JSON.parse(JSON.stringify(input)) as Record<string, unknown>

  // servers
  const host = typeof doc.host === 'string' ? doc.host : undefined
  const basePath = typeof doc.basePath === 'string' ? doc.basePath : ''
  const schemes = Array.isArray(doc.schemes) ? (doc.schemes as string[]) : ['https']
  if (host) {
    doc.servers = schemes.map((s) => ({ url: `${s}://${host}${basePath}` }))
  } else if (basePath) {
    doc.servers = [{ url: basePath }]
    warnings.push('swagger 2.0 未声明 host，servers 只有相对前缀')
  }

  // components
  const components: Record<string, unknown> = {}
  if (doc.definitions && typeof doc.definitions === 'object') components.schemas = doc.definitions
  if (doc.securityDefinitions && typeof doc.securityDefinitions === 'object') {
    components.securitySchemes = doc.securityDefinitions
  }
  if (doc.parameters && typeof doc.parameters === 'object') components.parameters = doc.parameters
  if (doc.responses && typeof doc.responses === 'object') components.responses = doc.responses

  const prefixes: Array<[RegExp, string]> = [
    [/#\/definitions\//g, '#/components/schemas/'],
    [/#\/parameters\//g, '#/components/parameters/'],
    [/#\/responses\//g, '#/components/responses/'],
  ]

  const paths = (doc.paths ?? {}) as Record<string, Record<string, unknown>>
  const globalConsumes = Array.isArray(doc.consumes) ? (doc.consumes as string[]) : ['application/json']
  const globalProduces = Array.isArray(doc.produces) ? (doc.produces as string[]) : ['application/json']

  for (const pathItem of Object.values(paths)) {
    if (!pathItem || typeof pathItem !== 'object') continue
    for (const method of METHODS) {
      const op = pathItem[method] as Record<string, unknown> | undefined
      if (!op || typeof op !== 'object') continue

      // parameters：body / formData 拆成 requestBody
      const params = Array.isArray(op.parameters) ? (op.parameters as Record<string, unknown>[]) : []
      const kept: Record<string, unknown>[] = []
      let requestBody: Record<string, unknown> | undefined

      for (const p of params) {
        const where = p.in
        if (where === 'body') {
          const schema = (p.schema ?? { type: 'object' }) as Record<string, unknown>
          requestBody = {
            required: p.required === true,
            content: { [globalConsumes[0] ?? 'application/json']: { schema } },
          }
          if (p.description) (requestBody as Record<string, unknown>).description = p.description
          continue
        }
        if (where === 'formData') {
          const type = p.type === 'file' ? 'string' : ((p.type as string) ?? 'string')
          const prop: Record<string, unknown> = { type }
          if (p.description) prop.description = p.description
          const existing = (requestBody?.content as Record<string, Record<string, unknown>> | undefined)?.[
            'application/x-www-form-urlencoded'
          ]?.schema as Record<string, unknown> | undefined
          const properties = (existing?.properties ?? {}) as Record<string, unknown>
          const required = (existing?.required ?? []) as string[]
          properties[String(p.name)] = prop
          if (p.required === true) required.push(String(p.name))
          requestBody = {
            content: {
              'application/x-www-form-urlencoded': {
                schema: { type: 'object', properties, ...(required.length ? { required } : {}) },
              },
            },
          }
          continue
        }
        // query / header / path 原样保留（把 type/enum 转成 schema）
        const schema: Record<string, unknown> = {}
        for (const key of ['type', 'format', 'enum', 'items', 'default', 'minimum', 'maximum', 'pattern']) {
          if (p[key] !== undefined) schema[key] = p[key]
        }
        const out: Record<string, unknown> = { name: p.name, in: where, ...(p.description ? { description: p.description } : {}) }
        if (Object.keys(schema).length) out.schema = schema
        if (p.required !== undefined) out.required = p.required
        kept.push(out)
      }
      if (kept.length) op.parameters = kept
      else delete op.parameters
      if (requestBody) op.requestBody = requestBody

      // responses.schema → content
      const responses = (op.responses ?? {}) as Record<string, Record<string, unknown>>
      for (const [code, r] of Object.entries(responses)) {
        if (!r || typeof r !== 'object') continue
        if (r.schema) {
          const media = globalProduces[0] ?? 'application/json'
          r.content = { [media]: { schema: r.schema } }
          delete r.schema
        }
        if (typeof r.description !== 'string') {
          r.description = `${code} response`
          warnings.push(`response ${code} 缺少 description，已补占位`)
        }
      }
      for (const key of ['consumes', 'produces', 'schemes']) delete op[key]
    }
  }

  delete doc.swagger
  delete doc.host
  delete doc.basePath
  delete doc.schemes
  delete doc.definitions
  delete doc.securityDefinitions
  delete doc.parameters
  delete doc.responses
  delete doc.consumes
  delete doc.produces

  doc.openapi = '3.0.3'
  if (Object.keys(components).length) doc.components = components

  const rewritten = rewriteRefs(doc, prefixes) as Record<string, unknown>
  warnings.push('已从 swagger 2.0 转换：schema 形状保留，但参数校验语义需人工复核')
  return { spec: rewritten, warnings }
}

// ─────────────────────────────────────────────────────────────
// 语料 → 契约
// ─────────────────────────────────────────────────────────────

/** 语料单条（与 recorder/README.md 的 NDJSON 信封一致）。 */
interface Exchange {
  method?: string
  url?: string
  status?: number
  requestBody?: unknown
  responseBody?: unknown
  resourceType?: string
  page?: string
}

/** 请求的 origin（协议+主机+端口）：同一个系统可能前后端分端口，部署时要按 origin 分派。 */
function originOf(urlOrPath: string): string {
  try {
    return new URL(urlOrPath, 'http://placeholder.local').origin
  } catch {
    return ''
  }
}

/** 响应体是否「像 JSON 接口」：对象/数组，或以 { / [ 开头且能 parse 的字符串。HTML / RSC 流一律不算。 */
function isJsonLikeBody(body: unknown): boolean {
  if (body === null || body === undefined) return false
  if (typeof body === 'object') return true
  if (typeof body !== 'string') return false
  const t = body.trim()
  if (!t.startsWith('{') && !t.startsWith('[')) return false
  try {
    JSON.parse(t)
    return true
  } catch {
    return false
  }
}

const STATIC_RE = /\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|map)(\?|$)/i

function readNdjson<T = Exchange>(file: string): T[] {
  if (!existsSync(file)) return []
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  const out: T[] = []
  for (const line of lines) {
    const t = line.trim()
    if (!t) continue
    try {
      out.push(JSON.parse(t) as T)
    } catch {
      // 半截行（录制中断）忽略：语料是流式写的，末行残缺是常态
    }
  }
  return out
}

/** 页面 DOM 元信息（`page-meta.ndjson` 一行）。 */
export interface PageMeta {
  url?: string
  title?: string
  documentTitle?: string
  breadcrumb?: string[]
  /** 表头：`label` 是用户看到的文字，`key` 是组件库里写的列 key（可能为空）。 */
  columns?: Array<{ key?: string; label?: string } | string>
  fields?: Array<{ name?: string; label?: string; source?: string; required?: boolean; control?: string }>
  buttons?: string[]
  /** 下拉的选项（`name` → `[{value,text}]`）：`value` 是主键、`text` 是给人看的名字，
   *  有了它才能把「company_id 那种裸 id」还原成一次选择，而不是凭名字猜关联。 */
  selects?: Array<{ name?: string; options?: Array<{ value?: string; text?: string }> }>
  /** 自定义下拉弹层（`role=listbox`）：只有文字选项，字段靠 `name` / 触发控件的中文标签认。 */
  listboxes?: Array<{ name?: string; trigger?: string; options?: string[] }>
  /** `true` = 弹窗 / 表单形态的一行（`_watch_dialog_meta` 补抓的），列表页那一行没有这个键。 */
  form?: boolean
  /** 输入框原始属性，字段对不上时用来判断"没渲染完"还是"页面本来就没写 name"。 */
  inputs?: Array<{ name?: string; id?: string; placeholder?: string; ariaLabel?: string; type?: string }>
}

/** 这一行元信息是不是弹窗表单形态（`_watch_dialog_meta` 写的行）。 */
function isFormMeta(meta: PageMeta): boolean {
  return (meta as { form?: boolean }).form === true
}

/**
 * 把响应体里的「浅层对象数组」找出来（`[...]`、`{data:[...]}`、`{data:{rows:[...]}}` 都算）。
 *
 * 只用于**认领下拉数据源**：拿下拉的 value/text 去对数组里的字段，对得上才认定
 * 「这个下拉的选项就是这个接口喂的」。对不上就什么都不写，不猜接口。
 */
function rowArraysOf(body: unknown): Record<string, unknown>[][] {
  const out: Record<string, unknown>[][] = []
  const walk = (node: unknown, depth: number): void => {
    if (depth > 3 || node === null || node === undefined) return
    if (Array.isArray(node)) {
      if (node.length > 0 && node.every((x) => x !== null && typeof x === 'object' && !Array.isArray(x))) {
        out.push(node as Record<string, unknown>[])
      }
      return
    }
    if (typeof node === 'string') {
      const t = node.trim()
      if (t.startsWith('[') || t.startsWith('{')) {
        try {
          walk(JSON.parse(t), depth + 1)
        } catch {
          /* 不是 JSON 就当普通文本 */
        }
      }
      return
    }
    if (typeof node === 'object') {
      for (const value of Object.values(node as Record<string, unknown>)) walk(value, depth + 1)
    }
  }
  walk(body, 0)
  return out
}

/** 一条「这个字段的选项来自哪个接口」的证据。 */
interface RefHint {
  /** 取选项的接口路径模板（相对调用方 baseUrl） */
  path: string
  method: string
  /** 选项的 value 取自响应里哪个字段 */
  valueField: string
  /** 选项的 label 取自响应里哪个字段 */
  labelField: string
  /** 证据来源：`select-options`（下拉选项与某次 GET 响应逐条对上） */
  source: string
}

/**
 * 用 DOM 里抓到的下拉选项，去认它对应哪个已录的 GET 接口。
 *
 * 规则（强证据，不对就返回 `undefined`）：
 * - 只在**同一页面**（`exchange.page` 与该页 path 相同）且 GET / 200 的交换里找；
 * - 选项的每个 `value` 都能在该响应某字段里找到，且每个 `text` 都能在另一个字段里找到；
 * - 选项条数少于 2 时证据太弱，不认（一条选项对不上任何东西）。
 *
 * 这样「公司新建之后能不能看到」就有了答案：契约里存的是**接口**，不是当时的名单。
 */
function matchSelectRef(
  options: readonly { value?: string; text?: string }[],
  exchanges: readonly Exchange[],
  pagePath: string,
): { hint: RefHint; loose: boolean } | undefined {
  const opts = options
    .map((o) => ({ value: String(o.value ?? '').trim(), text: String(o.text ?? '').trim() }))
    .filter((o) => o.value !== '' && o.text !== '')
  if (opts.length === 0) return undefined

  // 同一页面里往往有好几个 GET 的数组都能"对上"（比如工厂列表里也带了公司名）。
  // 不取第一个，取**最贴近选项条数**的那个：数据源通常就是那个「只装这些选项」的接口。
  let best: { hint: RefHint; loose: boolean; size: number } | undefined
  for (const ex of exchanges) {
    if ((ex.method ?? '').toUpperCase() !== 'GET') continue
    if ((ex.status ?? 200) >= 400) continue
    const pageOfEx = ex.page !== undefined && ex.page !== '' ? splitPath(ex.page).path : ''
    if (pageOfEx !== pagePath) continue
    for (const rows of rowArraysOf(ex.responseBody)) {
      // 只有一条选项时，要求响应也只返回一条：一对一才叫证据，否则就是碰巧对上
      if (opts.length === 1 && rows.length !== 1) continue
      const keys = Object.keys(rows[0] ?? {})
      const path = templateizeGroup([splitPath(ex.url ?? '').path]).template
      let valueField = ''
      let labelField = ''
      for (const key of keys) {
        // 注意：`some()` 返回 boolean，别再套 `String()` —— 那会把 false 变成真值，
        // 于是任何字段都会被误判成命中
        if (valueField === '' && opts.every((o) => rows.some((r) => String(r[key] ?? '') === o.value))) valueField = key
        if (labelField === '' && opts.every((o) => rows.some((r) => String(r[key] ?? '') === o.text))) labelField = key
      }
      if (valueField !== '' && labelField !== '' && valueField !== labelField) {
        const cand = { hint: { path, method: 'GET', valueField, labelField, source: 'select-options' }, loose: false, size: rows.length }
        if (best === undefined || cand.size < best.size) best = cand
        continue
      }

      // ② 宽松证据：value 逐条命中，文本只是互相包含（前端会加“- 编码”这类后缀）
      labelField = ''
      for (const key of keys) {
        if (key === valueField) continue
        const hits = opts.map((o) => {
          let best: 'none' | 'exact' | 'loose' = 'none'
          for (const r of rows) {
            const cell = String(r[key] ?? '').trim()
            if (cell === o.text) {
              best = 'exact'
              break
            }
            if (best === 'none' && cell.length >= 2 && (cell.includes(o.text) || o.text.includes(cell))) best = 'loose'
          }
          return best
        })
        if (hits.every((h) => h !== 'none') && hits.some((h) => h === 'loose')) {
          labelField = key
          break
        }
      }
      if (valueField !== '' && labelField !== '') {
        const cand = { hint: { path, method: 'GET', valueField, labelField, source: 'select-options-loose' }, loose: true, size: rows.length }
        // 宽松证据只在没有强证据时采用
        if (best === undefined || (best.loose && cand.size < best.size)) best = cand
        continue
      }
    }
  }
  if (best === undefined) return undefined
  return { hint: best.hint, loose: best.loose }
}

/**
 * 只有文本、没有 value 的下拉（自定义组件弹层：`role=listbox` 里就是一堆文字）。
 *
 * 不猜值字段：只有当响应里存在「每条都非空、且全部唯一、条数与选项数一致」的字段时，
 * 才认为它是 value 字段，并标 `listbox-labels`；一个都没有就返回 `undefined`
 * （该字段保持普通输入框，绝不凭想象补关系）。
 */
function matchListboxRef(
  optionTexts: readonly string[],
  exchanges: readonly Exchange[],
  pagePath: string,
): RefHint | undefined {
  const texts = optionTexts.map((t) => String(t ?? '').trim()).filter((t) => t !== '')
  if (texts.length === 0) return undefined

  for (const ex of exchanges) {
    if ((ex.method ?? '').toUpperCase() !== 'GET') continue
    if ((ex.status ?? 200) >= 400) continue
    const pageOfEx = ex.page !== undefined && ex.page !== '' ? splitPath(ex.page).path : ''
    if (pageOfEx !== pagePath) continue
    for (const rows of rowArraysOf(ex.responseBody)) {
      if (rows.length < texts.length) continue
      const keys = Object.keys(rows[0] ?? {})
      let labelField = ''
      for (const key of keys) {
        if (texts.every((t) => rows.some((r) => String(r[key] ?? '').trim() === t))) {
          labelField = key
          break
        }
      }
      if (labelField === '') continue
      const valueField = keys.find((key) => {
        if (key === labelField) return false
        const vals = rows.map((r) => String(r[key] ?? '').trim()).filter((v) => v !== '')
        return vals.length === rows.length && new Set(vals).size === vals.length
      })
      if (valueField === undefined) continue
      return {
        path: templateizeGroup([splitPath(ex.url ?? '').path]).template,
        method: 'GET',
        valueField,
        labelField,
        source: 'listbox-labels',
      }
    }
  }
  return undefined
}

/** 表头统一成 `{key, label}`：老语料里可能还是纯字符串。 */
function normColumns(columns: PageMeta['columns']): Array<{ key: string; label: string }> {
  if (!Array.isArray(columns)) return []
  return columns
    .map((c) => (typeof c === 'string' ? { key: '', label: c } : { key: String(c?.key ?? ''), label: String(c?.label ?? '') }))
    .filter((c) => c.label.trim().length > 0)
}

/**
 * 字段名归一：`plant_id` / `plantId` / `plant-id` 视作同一个键。
 * 页面里的 `name` 属性与接口里的参数名很少完全一致（camel vs snake 是最常见的分歧），
 * 不做归一等于白采。
 */
export function labelKey(name: string): string {
  return String(name ?? '')
    .replace(/[_\-\s.]/g, '')
    .toLowerCase()
}

/**
 * 由页面采集结果构建「字段名 → 中文标签」字典。
 *
 * ★ 只收 `label` / `placeholder` 里真实存在的文字：这是 DOM 证据，不是模型推的。
 *   同名冲突时保留第一次出现的（表格列名往往与表单标签同义，先到先得足够）。
 */
export function buildFieldLabels(metas: readonly PageMeta[]): Map<string, string> {
  const map = new Map<string, string>()
  const put = (name: string, label: string) => {
    const n = String(name ?? '').trim()
    const l = String(label ?? '').trim()
    if (!n || !l) return
    const key = labelKey(n)
    if (!key || map.has(key)) return
    map.set(key, l)
  }
  for (const meta of metas) {
    // 表单控件：name / id / label[for]
    for (const f of meta?.fields ?? []) put(f?.name ?? '', f?.label ?? '')
    // 表头：组件库写在 data-col 一类的属性上，这是把「账号」对回 userid 的唯一可靠线索
    for (const c of normColumns(meta?.columns)) {
      if (c.key) put(c.key, c.label)
    }
  }
  return map
}

/** 在给定候选字段名里，能对上 DOM 标签的那些。 */
export function matchFieldLabels(
  names: readonly string[],
  globalMap: Map<string, string>,
  scoped?: Map<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of names) {
    if (!name) continue
    const key = labelKey(name)
    const hit = scoped?.get(key) ?? globalMap.get(key)
    if (hit) out[name] = hit
  }
  return out
}

/**
 * 把 DOM 采到的中文写进 schema，并按页面表头顺序重排 properties。
 *
 * - 只给「有中文证据」的字段加 `title`（没有就保持原样，绝不翻译猜词）；
 * - 重排只影响**顺序**：不在表头里的字段排在后面、不删（详情/编辑还要用）；
 * - 深度限制防止递归爆栈（响应体里的 `data.list.items` 这类嵌套 3~4 层就到底了）。
 */
export function applySchemaI18n(
  node: unknown,
  labels: Readonly<Record<string, string>>,
  order: readonly string[],
  depth = 0,
): void {
  if (depth > 8 || node === null || typeof node !== 'object') return
  const obj = node as Record<string, unknown>
  const props = obj.properties
  if (props !== undefined && props !== null && typeof props === 'object' && !Array.isArray(props)) {
    const map = props as Record<string, unknown>
    const names = Object.keys(map)
    for (const name of names) {
      const label = labels[name]
      const child = map[name]
      if (label === undefined || child === null || typeof child !== 'object') continue
      const childObj = child as Record<string, unknown>
      const existing = childObj.title
      if (typeof existing !== 'string' || existing.trim() === '') childObj.title = label
    }
    if (order.length > 0) {
      const rank = new Map(order.map((name, index) => [name, index]))
      const sorted = [...names].sort(
        (a, b) => (rank.get(a) ?? order.length) - (rank.get(b) ?? order.length),
      )
      if (sorted.join('\u0000') !== names.join('\u0000')) {
        const rebuilt: Record<string, unknown> = {}
        for (const name of sorted) rebuilt[name] = map[name]
        obj.properties = rebuilt
      }
    }
  }
  for (const value of Object.values(obj)) applySchemaI18n(value, labels, order, depth + 1)
}

function schemaPropertyNames(schema: unknown, depth = 6, acc: string[] = []): string[] {
  if (depth <= 0) return acc
  const node = schema as
    | { properties?: Record<string, unknown>; items?: unknown }
    | undefined
  if (node && typeof node === 'object') {
    const props = node.properties
    if (props && typeof props === 'object') {
      for (const [k, v] of Object.entries(props)) {
        acc.push(k)
        schemaPropertyNames(v, depth - 1, acc)
      }
    }
    // 列表响应：字段藏在 items 里（`data.data[]`），不往下走就永远只看得到 `data`
    if (node.items) schemaPropertyNames(node.items, depth - 1, acc)
  }
  return acc
}

/** 响应信封里不属于「记录」的键：这些永远不该出现在列表列里。 */
const ENVELOPE_KEYS = new Set(['status', 'message', 'data', 'total', 'list', 'code', 'msg', 'success', 'ok'])

/** 取一个 schema 节点的直接属性名（数组节点则取 items 的属性名）。 */
function ownProps(node: unknown): string[] {
  const n = node as { properties?: Record<string, unknown>; items?: unknown } | undefined
  if (!n || typeof n !== 'object') return []
  if (n.properties && typeof n.properties === 'object') return Object.keys(n.properties)
  if (n.items) return ownProps(n.items)
  return []
}

/**
 * 响应 schema → **记录字段**名（不吃信封）。
 *
 * `schemaPropertyNames` 会递归把所有层级的键都摊平，拿来当列表列就会把 `status / message /
 * data / total / list` 当成列显示（用户实报「班制只显示修改人 / 最后修改」修好之后暴露的第二层
 * 问题）。这里按真实形态取：`data.list.items` → 记录字段；`data` 是单对象 → 它的属性；
 * 没有 `data` 包装 → 顶层属性去掉信封键。
 */
function recordFieldNames(schema: unknown): string[] {
  const node = schema as
    | { properties?: Record<string, unknown>; items?: unknown }
    | undefined
  if (!node || typeof node !== 'object') return []
  const props = node.properties
  if (!props || typeof props !== 'object') return node.items ? ownProps(node.items) : []
  const dataNode = props.data as
    | { properties?: Record<string, unknown>; items?: unknown }
    | undefined
  if (dataNode && typeof dataNode === 'object') {
    const listNode = props.list as { items?: unknown } | undefined
    const listItems =
      (dataNode.items as unknown) ??
      ((dataNode.properties as Record<string, unknown> | undefined)?.['list'] as { items?: unknown } | undefined)?.items ??
      listNode?.items
    if (listItems) {
      const names = ownProps(listItems)
      if (names.length > 0) return names
    }
    const dataNames = ownProps(dataNode).filter((name) => !ENVELOPE_KEYS.has(name))
    if (dataNames.length > 0) return dataNames
  }
  return Object.keys(props).filter((name) => !ENVELOPE_KEYS.has(name))
}

function opId(method: string, template: string): string {
  const cleaned = template
    .replace(/[{}]/g, '')
    .split('/')
    .filter(Boolean)
    .map((s) => toCamel(s))
    .join('_')
  return `${method.toLowerCase()}_${cleaned || 'root'}`
}

/**
 * 编译入口：按 kind 分派，产出统一 spec。
 *
 * native：规范化 + 校验（swagger 2.0 走转换）；几乎不改结构。
 * har：语料 → 模板化 → schema 归并 → 组装 paths，保留 `x-sample` 供人工核对。
 */
export async function compile(input: CompileInput): Promise<CompileOutput> {
  const warnings: string[] = []

  if (input.kind === 'native') {
    let doc: unknown = input.source
    if (typeof doc === 'string') {
      const text = doc.replace(/^\ufeff/, '')
      let jsonError = ''
      try {
        doc = JSON.parse(text)
      } catch (err) {
        jsonError = err instanceof Error ? err.message : String(err)
        // JSON 失败再按 YAML 解 —— `openapi.yaml` / 手写 Swagger 很常见，不能只认 JSON
        try {
          doc = parseYaml(text)
        } catch (yamlErr) {
          return {
            ok: false,
            warnings,
            error: `原生规范解析失败（JSON: ${jsonError}；YAML: ${yamlErrorMessage(yamlErr)}）`,
          }
        }
      }
    }
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
      return { ok: false, warnings, error: '原生规范不是对象：请传入规范 JSON 文本或已解析的对象' }
    }

    let spec = doc as Record<string, unknown>
    if (spec.swagger === '2.0') {
      const converted = convertSwagger2(spec)
      spec = converted.spec
      warnings.push(...converted.warnings)
    } else if (typeof spec.openapi !== 'string') {
      warnings.push('规范未声明 openapi 版本，已按 3.0.3 补齐（可能影响语义）')
      spec.openapi = '3.0.3'
    }

    if (!spec.paths || typeof spec.paths !== 'object') {
      return { ok: false, warnings, error: '规范里没有 paths：这不是可用的 OpenAPI 文档' }
    }

    const operations = countOperations(spec)
    return {
      ok: true,
      spec: { ...spec, 'x-forge': { evidence: 'native', generatedAt: new Date().toISOString() } },
      warnings,
      stats: { concretePaths: Object.keys(spec.paths as object).length, templates: Object.keys(spec.paths as object).length, operations, dropped: 0 },
    }
  }

  // —— har（支持多语料目录合并：多次录制补覆盖）
  const corpusDirs: string[] = Array.isArray(input.source)
    ? (input.source as unknown[]).filter((s): s is string => typeof s === 'string' && s.length > 0)
    : [typeof input.source === 'string' && input.source
        ? input.source
        : join(input.corpusRoot ?? '.', 'openapi-forge', input.systemId, 'corpus')]
  if (corpusDirs.length === 0) {
    return { ok: false, warnings, error: '未提供任何语料目录' }
  }

  const exchanges: Exchange[] = []
  for (const dir of corpusDirs) exchanges.push(...readNdjson(join(dir, 'exchanges.ndjson')))
  if (corpusDirs.length > 1) warnings.push(`合并 ${corpusDirs.length} 个语料目录，共 ${exchanges.length} 条请求`)
  if (exchanges.length === 0) {
    return { ok: false, warnings, error: `语料为空或不存在：${corpusDirs.join(', ')}` }
  }

  // 页面 DOM 元信息：给字段补中文标签（没有采集到就是空表，不影响编译）
  const metas: PageMeta[] = []
  for (const dir of corpusDirs) metas.push(...readNdjson<PageMeta>(join(dir, 'page-meta.ndjson')))
  /**
   * 菜单名 → 落地页（`menu.ndjson`，2026-11-17 起录制侧才写；旧语料没有这份文件）。
   *
   * ★ 这是「左树标题用原始系统菜单名」的唯一证据源：页上 `title` 往往是站名
   *   （MES 每页都是「制造运营管理」），菜单项文字才是用户眼里的那个名字。
   */
  const menuRows: Array<{ text?: string; trail?: string[]; url?: string }> = []
  for (const dir of corpusDirs) {
    menuRows.push(...readNdjson<{ text?: string; trail?: string[]; url?: string }>(join(dir, 'menu.ndjson')))
  }
  /** 页面路径 → 菜单名（取最后一次点击的短名字，菜单项文字 ≤ 12 字）。 */
  const menuByPath = new Map<string, { label: string; trail: string[] }>()
  for (const row of menuRows) {
    const path = splitPath(row.url ?? '').path
    const label = String(row.text ?? '').trim()
    if (path === '' || label === '' || label.length > 12) continue
    menuByPath.set(path, { label, trail: Array.isArray(row.trail) ? row.trail : [] })
  }
  if (menuRows.length > 0) warnings.push(`已采集 ${menuRows.length} 条菜单点击记录，可对上 ${menuByPath.size} 个页面的菜单名`)
  const globalLabels = buildFieldLabels(metas)
  const labelsByPage = new Map<string, Map<string, string>>()
  const titleByPage = new Map<string, string>()
  const columnsByPage = new Map<string, string[]>()
  /** 页面表头的**字段顺序**（用户眼前从左到右的顺序，`操作` 列 key 为空不算字段）。 */
  const orderByPage = new Map<string, string[]>()
  for (const meta of metas) {
    const key = splitPath(meta.url ?? '').path
    if (!key) continue
    labelsByPage.set(key, buildFieldLabels([meta]))
    const title = (meta.title || meta.documentTitle || '').trim()
    if (title) titleByPage.set(key, title)
    if (Array.isArray(meta.columns) && meta.columns.length > 0) {
      const cols = normColumns(meta.columns)
      const labels = cols.map((c) => c.label)
      if (labels.length > 0) columnsByPage.set(key, labels)
      const order = cols.map((c) => c.key).filter((k) => k !== '')
      if (order.length > 0) orderByPage.set(key, order)
    }
  }
  if (metas.length > 0) warnings.push(`已采集 ${metas.length} 个页面的 DOM 元信息，字段标签可对齐 ${globalLabels.size} 个`)

  /**
   * 「站名」类标题：同一个 title 出现在很多页上（MES 每页都是「制造运营管理」）——
   * 它描述的是**整个系统**，不是这张表单，当页标题只会让十张表单同名。
   * 判据：同一个 title 覆盖 ≥3 个不同页面就视为站名，不挂 `x-page-title`。
   */
  const genericTitles = new Set<string>()
  {
    const count = new Map<string, number>()
    for (const [path, title] of titleByPage) {
      void path
      count.set(title, (count.get(title) ?? 0) + 1)
    }
    for (const [title, n] of count) if (n >= 3) genericTitles.add(title)
  }

  let dropped = 0
  let droppedNonApi = 0
  /** 被判定为「页面 / 非 JSON 请求」的路径形状：重新导入时用来清掉旧契约里的同类垃圾 op。 */
  const droppedShapes = new Set<string>()
  const records: Array<{ method: string; path: string; query: Record<string, string[]>; origin: string; ex: Exchange }> = []
  for (const ex of exchanges) {
    if (!ex.url || !ex.method) {
      dropped++
      continue
    }
    const resource = (ex.resourceType ?? '').toLowerCase()
    if (resource && resource !== 'xhr' && resource !== 'fetch') {
      dropped++
      continue
    }
    const split = splitPath(ex.url)
    if (STATIC_RE.test(split.path)) {
      dropped++
      continue
    }
    // 页面 / RSC 数据请求（Next.js 的 `_rsc` 参数、HTML 响应）不是 API：
    // 2026-11-17 踩坑：永逊MES 前端在 3000、API 在 7011，录制把 /home/welcome、/login 这类
    // 页面（RSC fetch）也收进了契约，部署后按 baseUrl 发出去全是 404。
    if (Object.keys(split.query).some((k) => k.toLowerCase() === '_rsc')) {
      droppedNonApi++
      droppedShapes.add(pathShape(split.path))
      continue
    }
    if (!isJsonLikeBody(ex.responseBody)) {
      droppedNonApi++
      droppedShapes.add(pathShape(split.path))
      continue
    }
    records.push({ method: ex.method.toUpperCase(), path: split.path, query: split.query, origin: originOf(ex.url), ex })
  }
  if (dropped) warnings.push(`已过滤 ${dropped} 条非接口流量（静态资源 / 非 xhr）`)
  if (droppedNonApi) warnings.push(`已过滤 ${droppedNonApi} 条页面 / 非 JSON 响应请求（不当 API）`)
  if (records.length === 0) return { ok: false, warnings, error: '语料里没有可用的接口请求' }

  // 按形状分组 → 模板 → 同一 (模板, method) 合并
  const grouped = templateizeSet(records.map((r) => r.path))
  warnings.push(...grouped.warnings)

  const byTemplate = new Map<string, typeof records>()
  for (const group of grouped.templates) {
    for (const r of records) {
      if (group.concrete.includes(r.path)) {
        const key = group.template
        const list = byTemplate.get(key) ?? []
        list.push(r)
        byTemplate.set(key, list)
      }
    }
  }

  const paths: Record<string, Record<string, unknown>> = {}
  let operations = 0

  for (const [template, recs] of byTemplate) {
    const params: Array<Record<string, unknown>> = []
    const paramNames: string[] = []
    for (const [, name] of template.matchAll(/\{([^}]+)\}/g)) paramNames.push(name)
    for (const name of paramNames) params.push({ name, in: 'path', required: true, schema: { type: 'string' } })

    const queryNames = new Map<string, boolean>() // name → 是否总是出现
    recs.forEach((r, idx) => {
      for (const q of Object.keys(r.query)) {
        const prev = queryNames.get(q)
        queryNames.set(q, idx === 0 ? true : (prev ?? true))
      }
    })
    for (const [q] of queryNames) params.push({ name: q, in: 'query', required: false, schema: { type: 'string' } })

    const item: Record<string, unknown> = {}
    for (const method of METHODS) {
      const ops = recs.filter((r) => r.method === method.toUpperCase())
      if (ops.length === 0) continue

      const bodies = ops.map((o) => o.ex?.requestBody).filter((b) => b !== undefined && b !== null)
      const responses = ops.map((o) => o.ex?.responseBody).filter((b) => b !== undefined && b !== null)

      const op: Record<string, unknown> = {
        operationId: opId(method, template),
        summary: `${method.toUpperCase()} ${template}`,
        responses: {
          '200': {
            description: '成功响应',
            ...(responses.length
              ? { content: { 'application/json': { schema: mergeJsonSamples(responses) } } }
              : {}),
          },
        },
        'x-sample-count': ops.length,
        'x-source': 'reverse',
      }
      // origin：同一个系统可能「前端 3000 / 后端 7011」分端口，契约必须记住每个 op 真正的
      // 服务器，部署时才能按 origin 分派（否则全部打到前端页面上 → 404 HTML）。
      const origins = [...new Set(ops.map((o) => o.origin).filter((o) => o !== ''))]
      if (origins.length > 0) op['x-origin'] = origins[0]
      if (origins.length > 1) op['x-origins'] = origins
      if (responses.length) op['x-response-sample'] = responses[0]
      if (params.length) op.parameters = params
      if (bodies.length) {
        op.requestBody = {
          required: ops.every((o) => o.ex?.requestBody !== undefined),
          content: { 'application/json': { schema: mergeJsonSamples(bodies) } },
        }
      }

      /**
       * 响应里的**记录字段**名（`data` 那一层，不含信封键）。页面归属校验与显示字段都要用它，
       * 所以提到「页面上下文」之前先算出来。
       */
      const recordNames = recordFieldNames(
        (op.responses as Record<string, { content?: { 'application/json'?: { schema?: unknown } } }>)['200']?.content?.['application/json']?.schema,
      )
      const requestNames = schemaPropertyNames(
        (op.requestBody as { content?: { 'application/json'?: { schema?: unknown } } } | undefined)?.content?.['application/json']?.schema,
      )

      /**
       * 页面归属：**从语料里所有已采集的页面中，挑表头与本接口日志字段最吻合的那一页**，
       * 而不是盲信「请求发出时用户在哪一页」。
       *
       * ★ 为什么（2026-11-17 用户实报「班制只显示修改人 / 最后修改」）：真实系统会在当前页
       *   **预取别的资源**（`/archive/line` 上就发了 `/api/archive/shift/getlist` 去填下拉），
       *   录制侧只能记「请求发出时用户在哪一页」；直接采信该页表头，列就只剩两边碰巧重合的
       *   一两列（`modify_user` / `modify_time`），标题也会串成别的资源名。
       *
       * ★ 现在两路候选、同一把尺子量：
       *   ① 该接口请求真正发出时所在的页（可能有多个）；
       *   ② 语料里**所有**页（`/archive/shift` 自己那一页就属于这类 —— 用户在那一页停留过）。
       *   判据仍是「该页表头 key ∩ 本接口记录字段」：重合 ≥2 个且 ≥50% 才算这一页是它的页面，
       *   多页都合格时取**重合最多**的（同分再看比例，再看是不是按业务段同名 —— 例如
       *   `/api/archive/shift/getlist` ↔ `/archive/shift`）。
       *   一个都没有 ⇒ 丢掉表头证据，`list` 回落成接口字段（证据 `api-response`），不猜、不硬安。
       */
      const recordedPages = ops.map((o) => splitPath(o.ex?.page ?? '').path).filter((p) => p.length > 0)
      const segs = template.toLowerCase().split('/').filter((s) => s !== '')
      const sameName = (page: string): boolean => {
        const last = (page.toLowerCase().split('/').filter((s) => s !== '').pop() ?? '')
        return last.length >= 3 && segs.includes(last)
      }
      const candidates = [...new Set([...recordedPages, ...orderByPage.keys()])]
      let pagePath = ''
      let pageOrder: string[] = []
      let pageTried = ''
      let pageTriedOrder: string[] = []
      /**
       * 记录字段太少（<3）时不做页面归属：`systeminfo` 这类只有两三个字段的接口，
       * 与任何页面的表头都能「碰巧」重合，认了反而给错标签。
       * 平台基础设施接口（登录 / 系统信息 / 字典 / 日志）也不做：它们没有对应的业务页面。
       */
      const canAttribute = recordNames.length >= 3 && !/^\/(?:api\/)?platform\//i.test(template)
      const infraPath = /^\/(?:api\/)?platform\//i.test(template)
      for (const candidate of canAttribute ? candidates : []) {
        const order = orderByPage.get(candidate) ?? []
        if (order.length === 0) continue
        const overlap = order.filter((name) => recordNames.includes(name))
        const ok = overlap.length >= 2 && overlap.length / order.length >= 0.5
        if (!ok) continue
        // 择优：**吻合比例**优先（哪一页的表头更像这张接口），再比重合个数，最后同名页优先。
        // 比例优先是为了挡住「列多的页只碰巧命中几列」——例如 `/archive/station` 有 12 列，
        // 与车间接口只重 6 列（50%），而 `/archive/shopManagement` 6 列重 5 列（83%）。
        const ratio = overlap.length / order.length
        const bestRatio = pagePath === '' ? -1 : pageOrder.length / Math.max(1, pageOrder.length)
        void bestRatio
        if (pagePath === '') {
          pagePath = candidate
          pageOrder = overlap
          continue
        }
        const curRatio = pageOrder.length / Math.max(1, (orderByPage.get(pagePath) ?? []).length)
        const better =
          ratio > curRatio ||
          (ratio === curRatio && overlap.length > pageOrder.length) ||
          (ratio === curRatio && overlap.length === pageOrder.length && sameName(candidate))
        if (better) {
          pagePath = candidate
          pageOrder = overlap
        }
      }
      // 没有合格页时，把「请求当时那一页」记下来用于告警说明（用户要能看懂为什么回落）
      const recordedFirst = recordedPages[0] ?? ''
      if (pagePath === '' && recordedFirst !== '' && !infraPath) {
        pageTried = recordedFirst
        pageTriedOrder = orderByPage.get(recordedFirst) ?? []
        if (pageTriedOrder.length > 0) {
          const overlap = pageTriedOrder.filter((name) => recordNames.includes(name))
          warnings.push(
            `「${method.toUpperCase()} ${template}」没有可认领的页面表头：请求当时在 ${pageTried}（`
              + `该页表头与本接口字段只重合 ${overlap.length}/${pageTriedOrder.length} 个，其余页面也不吻合）`
              + `，列表列改为按接口响应字段回落`,
          )
        }
      }
      if (pagePath !== '' && !recordedPages.includes(pagePath)) {
        warnings.push(
          `「${method.toUpperCase()} ${template}」的表头按字段吻合度改认 ${pagePath} 这一页`
            + `（请求当时在 ${recordedFirst || '未知页面'}，那一页表头对不上）`,
        )
      }
      const listOrder = pageOrder
      if (pagePath !== '') {
        const pageTitle = titleByPage.get(pagePath)
        // 站名（所有页都一样的 documentTitle）不当页标题：它会把十张表单都叫「制造运营管理」
        if (pageTitle && genericTitles.has(pageTitle) === false) op['x-page-title'] = pageTitle
        const cols = columnsByPage.get(pagePath)
        if (cols && cols.length > 0) op['x-page-columns'] = cols.slice(0, 12)
      }

      // ── 原始中文：DOM 里有这个字才挂（不做翻译、不做推断）──────────────────
      // 页面不可信时只用全局标签（多处出现过的小中文），不用那一页的（避免「所属公司」这类错位标签）
      const scoped = pagePath !== '' ? labelsByPage.get(pagePath) : undefined
      const names = [
        ...paramNames,
        ...[...queryNames.keys()],
        ...recordNames,
        ...requestNames,
      ]
      const labels = matchFieldLabels(names, globalLabels, scoped)
      if (Object.keys(labels).length > 0) op['x-field-labels'] = labels

      /**
       * 必填的**真证据**：录制器在弹窗表单里抓到的 `required` / `aria-required` / label 带 `*`。
       *
       * 之前 `required` 是「所有样本都带这个字段」推出来的（`mergeJsonSamples`），
       * 只有一次提交样本时它等价于「这次提交带了」，会把 `id`、`modify_time` 这类
       * 只读/技术字段一起标成必填。有 DOM 证据就以 DOM 为准，并标出来源；
       * 没有 DOM 证据则保持样本推断，也标出来源 —— 两种来源不能混着看。
       */
      const bodySchema = (() => {
        const content = (op.requestBody as Record<string, unknown> | undefined)?.content as
          | Record<string, { schema?: Record<string, unknown> }>
          | undefined
        if (content === undefined) return undefined
        const first = Object.values(content)[0]
        return first?.schema
      })()
      const bodyProps = ((bodySchema?.properties ?? {}) as Record<string, unknown>)
      const domRequired = (() => {
        // 先按页面精确匹配；租户里只有一份表单证据（且没有别的页面也能对上）时，允许唯一回退 ——
        // SPA 的「页面地址」和弹窗来源页经常不同（比如从列表页弹窗、请求 page 记成列表页），
        // 严格相等会让真必填证据永远用不上。多份表单证据时不回退（那样就分不清是谁的字段了）。
        const exact = metas.find((m) => isFormMeta(m) && splitPath(m.url ?? '').path === pagePath)
        const forms = metas.filter((m) => isFormMeta(m))
        const formMeta = exact ?? (forms.length === 1 ? forms[0] : undefined)
        if (!formMeta) return undefined
        const marked = (formMeta.fields ?? []).filter((f) => (f as { required?: boolean }).required === true)
        if (marked.length === 0) return undefined
        /**
         * 字段名的两种来源：
         *  ① 控件自带 name/id —— 直接对 body 属性；
         *  ② 控件没有 name/id（永逊MES 就是这种，102 个输入框 0 个 name），
         *     只有中文 label —— 只在**该 label 能唯一对上一个 body 属性**时才认领：
         *     先用本 op 已有的 `x-field-labels` 反查（label 是页面原文，不是猜的），
         *     同一 label 对到多个属性、或对不上任何属性，就**不写**，保持无必填。
         */
        const labelToProp = new Map<string, string>()
        for (const propName of Object.keys(bodyProps)) {
          const lb = (labels as Record<string, string>)[propName]
          if (typeof lb === 'string' && lb !== '' && !labelToProp.has(lb)) labelToProp.set(lb, propName)
          else if (typeof lb === 'string' && lb !== '') labelToProp.set(lb, '') // 撞名 → 标成不可用
        }
        const out: string[] = []
        for (const f of marked) {
          const nm = String((f as { name?: string }).name ?? '').trim()
          if (nm !== '') {
            if (nm in bodyProps) out.push(nm)
            continue
          }
          const lb = String((f as { label?: string }).label ?? '').trim()
          const prop = labelToProp.get(lb)
          if (prop !== undefined && prop !== '' && prop in bodyProps) out.push(prop)
        }
        return out.length > 0 ? out : undefined
      })()
      if (domRequired !== undefined && bodySchema !== undefined) {
        const required = domRequired.filter((n) => n in bodyProps)
        if (required.length > 0) bodySchema.required = required
        else delete bodySchema.required
        op['x-required-source'] = 'dom-form'
      } else if (bodySchema !== undefined) {
        op['x-required-source'] = 'request-sample'
      }

      /**
       * 关联字段（`company_id` 这种）的**页面证据**：弹窗里那个下拉的选项逐条对上
       * 某次已录 GET 的响应 → 写 `x-refs: { 字段: {path, value, label} }`。
       *
       * 存的是**接口**，不是当时的名单：契约里没有枚举快照，运行时每次打开表单都重查，
       * 所以新建的公司立刻能出现在选项里。对不上任何接口时**什么都不写**，
       * 该字段保持普通输入框（宁可难看，也不编造关系）。
       */
      const refs: Record<string, RefHint> = {}
      const formMetas = (() => {
        const exact = metas.filter((m) => isFormMeta(m) && pagePath !== '' && splitPath(m.url ?? '').path === pagePath)
        if (exact.length > 0) return exact
        // 页面地址对不上（SPA 路由 / 弹窗来源页不同）：只有一份表单证据时允许唯一回退，
        // 多份时宁可不用 —— 分不清是谁的字段就不写，避免张冠李戴。
        const all = metas.filter((m) => isFormMeta(m))
        return all.length === 1 ? all : []
      })()
      // 选项只在**同一页面**触发、GET / 200 的交换里找；回退时用该表单自己的页面
      const refPagePath = formMetas.length > 0 && pagePath === '' ? splitPath(formMetas[0]?.url ?? '').path : pagePath
      for (const meta of formMetas) {
        // ① 原生 select：value + text 都有，最强
        for (const sel of meta.selects ?? []) {
          const field = String(sel.name ?? '').trim()
          if (field === '') continue
          const hit = matchSelectRef(sel.options ?? [], exchanges, refPagePath)
          if (hit !== undefined && refs[field] === undefined) refs[field] = hit.hint
        }
        // ② 自定义下拉弹层（role=listbox）：只有文字，字段名优先取触发控件的 name，
        //    没有 name 就用触发控件的中文标签反查契约里的字段（labels 是上面按 op 算出来的）
        for (const lb of meta.listboxes ?? []) {
          const name = String(lb.name ?? '').trim()
          const trigger = String(lb.trigger ?? '').trim()
          const field =
            name !== ''
              ? name
              : trigger !== ''
                ? Object.keys(labels).find((k) => String(labels[k] ?? '').trim() === trigger) ?? ''
                : ''
          if (field === '' || refs[field] !== undefined) continue
          const hit = matchListboxRef(lb.options ?? [], exchanges, refPagePath)
          if (hit !== undefined) refs[field] = hit
        }
      }
      if (Object.keys(refs).length > 0) {
        // 只保留当前接口请求体里真有的字段：证据对上的是别的接口的字段时，不许挂过来。
        // 没有请求体（纯查询接口）就不挂 —— 关联字段只在表单上有意义。
        const props = ((op as Record<string, unknown>)['requestBody'] as Record<string, unknown> | undefined)
          ?.content as Record<string, { schema?: { properties?: Record<string, unknown> } }> | undefined
        const allowed = props ? Object.values(props)[0]?.schema?.properties : undefined
        const filtered = Object.fromEntries(
          Object.entries(refs).filter(([field]) => allowed !== undefined && field in allowed),
        )
        if (Object.keys(filtered).length > 0) op['x-refs'] = filtered
      }

      /**
       * 把中文写进 schema 本身（property 的 `title`），并按页面表头顺序重排 properties：
       * `deriveFromOpenApiDocument` 会把 `title` 变成 `FieldSpec.label`、把 properties 顺序
       * 变成默认列表列顺序 —— 于是全域数映的列头直接是「工厂代码 / 工厂名称 …」而不是
       * `plant_code / plant_name`，也不用每个消费方各自去读 `x-*`。
       */

      /**
       * 列表 / 详情 / 编辑各自显示哪些字段，分**证据**，互不冒充：
       *
       * - `list`  ← 页面表头（`page-meta.columns`，顺序即用户看到的从左到右）；
       * - `detail`← 该 op 响应里的记录字段（详情页展示的就是这些）；
       * - `edit`  ← 该 op 请求体字段（新建/编辑表单要填的就是这些）；
       * - 采集到的表单控件（`page-meta.fields`）优先级最高，有就用它当 `edit`。
       *
       * ★ 没有可信表头时（页面是别人的 / 没录到那一页），`list` 回落到**本接口响应里的记录
       *   字段**，证据写 `api-response`。用户实报的「班制只显示修改人 / 最后修改」就是表头
       *   串页导致的，回落至少让下一次生成有完整的列可显示（宁可全是接口字段，也不给错列）。
       *
       * 每条都带 `displayEvidence` 标明出处；没有证据的键不写。
       */
      const role = operationRole(method, template)
      const formNames = (() => {
        // 弹窗表单（`form: true` 的行）优先：编辑/新增的字段在弹窗里，不在列表页
        const formMeta = pagePath !== '' ? metas.find((m) => isFormMeta(m) && splitPath(m.url ?? '').path === pagePath) : undefined
        const meta = formMeta ?? (pagePath !== '' ? metas.find((m) => splitPath(m.url ?? '').path === pagePath) : undefined)
        if (!meta) return [] as string[]
        return (meta.fields ?? []).map((f) => String(f?.name ?? '')).filter((n) => n !== '')
      })()
      const displayList = role === 'list' ? listOrder.filter((n) => recordNames.includes(n)) : []
      /** 没有可用表头时的列回落：接口响应里的记录字段（顺序按 schema 里的出现顺序）。 */
      const displayListFallback = role === 'list' && displayList.length === 0 ? recordNames : []
      const displayDetail = role === 'detail' ? recordNames : []
      const displayEdit = formNames.length > 0 ? formNames : role === 'edit' ? requestNames : []
      const listColumns = displayList.length > 0 ? displayList : displayListFallback
      const displayEvidence: Record<string, string> = {}
      if (displayList.length > 0) displayEvidence.list = 'dom-table'
      else if (displayListFallback.length > 0) displayEvidence.list = 'api-response'
      if (displayDetail.length > 0) displayEvidence.detail = 'api-response'
      if (displayEdit.length > 0) displayEvidence.edit = formNames.length > 0 ? 'dom-form' : 'api-request'
      const display = {
        ...(listColumns.length > 0 ? { list: listColumns.slice(0, 24) } : {}),
        ...(displayDetail.length > 0 ? { detail: displayDetail.slice(0, 60) } : {}),
        ...(displayEdit.length > 0 ? { edit: displayEdit.slice(0, 60) } : {}),
      }
      /**
       * 标题：**菜单名优先**（录制时点开的那个菜单项，就是用户眼里的名字），
       * 没有菜单证据才退到「表头里抠出来的建议」（`…名称` → `…`）。
       */
      const menu = pagePath !== '' ? menuByPath.get(pagePath) : undefined
      const titleSuggestion = suggestTitle(labels, displayList.length > 0 ? displayList : Object.keys(labels), template)
      const title = menu !== undefined ? menu.label : titleSuggestion
      if (Object.keys(labels).length > 0 || Object.keys(display).length > 0 || title !== undefined) {
        op['x-i18n'] = {
          ...(Object.keys(labels).length > 0 ? { fields: labels } : {}),
          ...(Object.keys(display).length > 0 ? { display, displayEvidence } : {}),
          ...(title !== undefined
            ? { title, titleSource: menu !== undefined ? 'menu' : 'derived-from-header' }
            : {}),
          // 菜单层级（原始系统的分组），左树要按原始菜单呈现时可以据此分组
          ...(menu !== undefined && menu.trail.length > 0 ? { menuPath: menu.trail } : {}),
          /** 证据出处：`page-meta` = 表头 / 表单控件；没有 DOM 证据时 `none`。不猜。 */
          evidence: [displayEvidence.list, displayEvidence.edit].some((v) => v === 'dom-table' || v === 'dom-form')
            ? 'page-meta'
            : 'none',
        }
      }
      // schema 上的中文 + 列顺序（响应与请求体都套一遍：新建/编辑表单也要中文标签）
      for (const schemaNode of [
        (op.responses as Record<string, { content?: { 'application/json'?: { schema?: unknown } } }>)['200']?.content?.['application/json']?.schema,
        (op.requestBody as { content?: { 'application/json'?: { schema?: unknown } } } | undefined)?.content?.['application/json']?.schema,
      ]) {
        applySchemaI18n(schemaNode, labels, listOrder)
      }

      item[method] = op
      operations++
    }
    if (Object.keys(item).length) paths[template] = item
  }

  const spec: Record<string, unknown> = {
    openapi: '3.1.0',
    info: {
      title: input.systemId,
      version: '0.0.0-draft',
      description: '由 openapi-forge 从浏览器录制语料反向生成，未清洗、未增强、未审核。',
    },
    paths,
    'x-forge': {
      evidence: 'har',
      generatedAt: new Date().toISOString(),
      warnings,
      /** 本次录制里出现过的所有 origin（前后端分端口时会有多个）。 */
      origins: [...new Set(records.map((r) => r.origin).filter((o) => o !== ''))],
      /**
       * 被判定为「页面 / 非 JSON 请求」而过滤掉的路径形状（`/archive/company`、`/home/welcome` …）。
       * 合并进已有契约时按这份名单清掉旧版残留的同类 op —— 旧版编译没做这项过滤。
       */
      droppedPaths: [...droppedShapes],
    },
  }

  return {
    ok: true,
    spec,
    warnings,
    stats: { concretePaths: new Set(records.map((r) => r.path)).size, templates: Object.keys(paths).length, operations, dropped },
  }
}

export function countOperations(spec: Record<string, unknown>): number {
  let n = 0
  for (const item of Object.values((spec.paths ?? {}) as Record<string, unknown>)) {
    if (item && typeof item === 'object') {
      for (const key of Object.keys(item as Record<string, unknown>)) {
        if ((METHODS as readonly string[]).includes(key)) n++
      }
    }
  }
  return n
}

// ─────────────────────────────────────────────────────────────
// origin 分派（前后端分端口的系统：op 必须记住自己的服务器）
// ─────────────────────────────────────────────────────────────

/**
 * 契约里某 `method + path` 的 origin。
 * 优先级：operation 的 `x-origin` → `x-origins[0]` → 文档 `servers[0].url` → ''（交给调用方回落）。
 */
export function operationOrigin(spec: Record<string, unknown>, method: string, path: string): string {
  const paths = spec.paths as Record<string, Record<string, Record<string, unknown> | undefined>> | undefined
  const item = paths?.[path]?.[method.toLowerCase()]
  const one = item?.['x-origin']
  if (typeof one === 'string' && one !== '') return one
  const many = item?.['x-origins']
  if (Array.isArray(many) && typeof many[0] === 'string') return many[0]
  const servers = spec.servers as Array<{ url?: string }> | undefined
  const url = servers?.[0]?.url
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
    try {
      return new URL(url).origin
    } catch {
      /* 忽略非法 url */
    }
  }
  return ''
}

/** 路径模板比较用：把 `{xxx}` / `:xxx` 统一成 `{}`，避免参数名不同导致对不上。 */
function pathShape(path: string): string {
  return path.replace(/\{[^/}]+\}/g, '{}').replace(/\/:[^/]+/g, '/{}')
}

/** 按 path 形状兜底查 origin（derive 出来的 target.path 可能与契约模板的占位名不同）。 */
function originForTarget(spec: Record<string, unknown>, method: string, path: string): string {
  const direct = operationOrigin(spec, method, path)
  if (direct !== '') return direct
  const paths = (spec.paths ?? {}) as Record<string, unknown>
  const shape = pathShape(path)
  for (const p of Object.keys(paths)) {
    if (pathShape(p) === shape) {
      const o = operationOrigin(spec, method, p)
      if (o !== '') return o
    }
  }
  return ''
}

/**
 * op 的「用途」—— 决定它对应页面上的列表 / 详情 / 编辑哪一屏。
 *
 * 只按 method + 路径**形状**判断（`getlist`、`byid`、`add`… 这类约定名），
 * 判不出来就返回 `unknown`，调用方据此不写 `display` 键。
 */
export function operationRole(method: string, path: string): 'list' | 'detail' | 'edit' | 'unknown' {
  const m = method.toLowerCase()
  const p = path.toLowerCase()
  const writeish = /\/(add|update|save|edit|modify|submit)(?:$|\/)/.test(p)
  // ★ 先认「查询语义」再认 method（2026-11-17 修）：MES 的分页查询是 **POST** 的
  //   （`POST /api/archive/station/getlistbypage`），若先按 method 判成 `edit`，
  //   左树里这张表单就没有 list 能力，点进去报「没有可用的查询接口」。
  if (!writeish && /list|page|query|search|tree/.test(p)) return 'list'
  if (m === 'post' || m === 'put' || m === 'patch' || writeish) return 'edit'
  if (/byid|bykpn|getby|detail|info|getone|systeminfo/.test(p)) return 'detail'
  return 'unknown'
}

/**
 * 从「原始中文表头」里取一个资源名建议。
 *
 * 证据只有表头，没有菜单/面包屑（语料里 `breadcrumb` 是空的），所以只能这样取：
 * 1. 先找与路径段同名的字段：`/api/archive/plant/getlist` → `plant_name` = 「工厂名称」→「工厂」；
 * 2. 找不到再退到表头里第一个「…名称 / …名字」列（`key_part_name` = 「物料名称」→「物料」）。
 *
 * ★ 这只是**建议**（`x-i18n.titleSource = derived-from-header`），不是 DOM 里现成的页面名；
 *   要把左树标题做到 100% 原始中文，得让录制侧补采「侧栏菜单高亮项 / 面包屑」。
 */
function suggestTitle(labels: Readonly<Record<string, string>>, order: readonly string[], template: string): string | undefined {
  const strip = (label: string): string | undefined => {
    const hit = /^(.*?)(名称|名字)$/.exec(label.trim())
    return hit && hit[1].trim() !== '' ? hit[1].trim() : undefined
  }
  const segments = template.split('/').filter((s) => s !== '' && !/^\{/.test(s) && !/^[a-z]*get|list|add|update|delete|byid|bykpn/i.test(s))
  const keys = [...order, ...Object.keys(labels)]
  for (const seg of [...segments].reverse()) {
    for (const name of keys) {
      if (labelKey(name) !== labelKey(`${seg}_name`) && labelKey(name) !== labelKey(`${seg}Name`)) continue
      const label = labels[name]
      const stripped = label === undefined ? undefined : strip(label)
      if (stripped !== undefined) return stripped
    }
  }
  for (const name of keys) {
    const label = labels[name]
    if (label === undefined) continue
    const stripped = strip(label)
    if (stripped !== undefined) return stripped
  }
  return undefined
}

/**
 * 把契约里的中文标题给 `ResourceSpec` 用上（`derive` 只看 `tags`/路径末段，不认 `x-*`）。
 * 找不到中文标题的资源保持原样 —— 不拿英文硬凑中文。
 */
export function attachSpecTitles<T extends { title?: string; ops?: unknown }>(
  spec: Record<string, unknown>,
  specs: T[],
): T[] {
  const paths = spec.paths as Record<string, Record<string, Record<string, unknown> | undefined>> | undefined
  for (const rs of specs) {
    const ops = rs.ops
    if (ops === undefined || ops === null || typeof ops !== 'object') continue
    for (const op of Object.values(ops as Record<string, unknown>)) {
      if (op === null || typeof op !== 'object') continue
      const target = (op as { target?: { method?: unknown; path?: unknown } }).target
      const method = target?.method
      const path = target?.path
      if (typeof method !== 'string' || typeof path !== 'string') continue
      const i18n = paths?.[path]?.[method.toLowerCase()]?.['x-i18n'] as { title?: unknown } | undefined
      const title = i18n?.title
      if (typeof title !== 'string' || title === '') continue
      rs.title = title
      break
    }
  }
  return specs
}
export function attachOpOrigins<T extends { ops?: unknown }>(spec: Record<string, unknown>, specs: T[]): T[] {
  for (const rs of specs) {
    const ops = rs.ops
    if (typeof ops !== 'object' || ops === null) continue
    for (const op of Object.values(ops as Record<string, unknown>)) {
      if (typeof op !== 'object' || op === null) continue
      const target = (op as { target?: { method?: unknown; path?: unknown } }).target
      const method = target?.method
      const path = target?.path
      if (typeof method !== 'string' || typeof path !== 'string' || path === '') continue
      const origin = originForTarget(spec, method, path)
      if (origin !== '') (op as { baseUrl?: string }).baseUrl = origin
    }
  }
  return specs
}
