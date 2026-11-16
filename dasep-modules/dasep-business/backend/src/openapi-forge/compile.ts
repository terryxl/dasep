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
  fields?: Array<{ name?: string; label?: string; source?: string }>
  buttons?: string[]
  /** 输入框原始属性，字段对不上时用来判断"没渲染完"还是"页面本来就没写 name"。 */
  inputs?: Array<{ name?: string; id?: string; placeholder?: string; ariaLabel?: string; type?: string }>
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
  const globalLabels = buildFieldLabels(metas)
  const labelsByPage = new Map<string, Map<string, string>>()
  const titleByPage = new Map<string, string>()
  const columnsByPage = new Map<string, string[]>()
  for (const meta of metas) {
    const key = splitPath(meta.url ?? '').path
    if (!key) continue
    labelsByPage.set(key, buildFieldLabels([meta]))
    const title = (meta.title || meta.documentTitle || '').trim()
    if (title) titleByPage.set(key, title)
    if (Array.isArray(meta.columns) && meta.columns.length > 0) {
      const labels = normColumns(meta.columns).map((c) => c.label)
      if (labels.length > 0) columnsByPage.set(key, labels)
    }
  }
  if (metas.length > 0) warnings.push(`已采集 ${metas.length} 个页面的 DOM 元信息，字段标签可对齐 ${globalLabels.size} 个`)

  let dropped = 0
  const records: Array<{ method: string; path: string; query: Record<string, string[]>; ex: Exchange }> = []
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
    records.push({ method: ex.method.toUpperCase(), path: split.path, query: split.query, ex })
  }
  if (dropped) warnings.push(`已过滤 ${dropped} 条非接口流量（静态资源 / 非 xhr）`)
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
      if (responses.length) op['x-response-sample'] = responses[0]
      if (params.length) op.parameters = params
      if (bodies.length) {
        op.requestBody = {
          required: ops.every((o) => o.ex?.requestBody !== undefined),
          content: { 'application/json': { schema: mergeJsonSamples(bodies) } },
        }
      }

      // 页面上下文：标题与表头（DOM 证据），与字段标签无关，能对上就挂
      const pages = ops.map((o) => splitPath(o.ex?.page ?? '').path).filter((p) => p.length > 0)
      const pagePath = pages[0]
      if (pagePath) {
        const pageTitle = titleByPage.get(pagePath)
        if (pageTitle) op['x-page-title'] = pageTitle
        const cols = columnsByPage.get(pagePath)
        if (cols && cols.length > 0) op['x-page-columns'] = cols.slice(0, 12)
      }

      // 字段中文标签：只挂「页面上真的有这个词」的字段，对不上就不挂
      if (globalLabels.size > 0) {
        const scoped = pagePath ? labelsByPage.get(pagePath) : undefined
        const names = [
          ...paramNames,
          ...[...queryNames.keys()],
          ...schemaPropertyNames((op.responses as Record<string, { content?: { 'application/json'?: { schema?: unknown } } }>)['200']?.content?.['application/json']?.schema),
          ...schemaPropertyNames((op.requestBody as { content?: { 'application/json'?: { schema?: unknown } } } | undefined)?.content?.['application/json']?.schema),
        ]
        const labels = matchFieldLabels(names, globalLabels, scoped)
        if (Object.keys(labels).length > 0) op['x-field-labels'] = labels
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
