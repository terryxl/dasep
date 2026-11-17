/**
 * OpenAPI 3.x → `ResourceSpec[]`（纯函数，零依赖、零 IO）。
 *
 * **只吃已解析好的 JS 对象**：拉取 URL / 读文件 / YAML 解析属于 IO，留在 host 插件或
 * `dasep-core`（见 `docs/dasep/schema-form.zh.md` §3.4）。这样 `dasep-common` 的
 * `dependencies: {}` 不被破，前端也能在浏览器里直接编译。
 *
 * 编译策略：
 *   1. `inlineRefs()` 消解内部 `$ref`、展平 `allOf`；
 *   2. 按**路径族**归并（`/pets` 与 `/pets/{petId}` 同族）→ 一族一个 `ResourceSpec`，
 *      这样 list/get/create/update/delete 才能凑成一个 CRUD 资源；
 *   3. method + 「末段是不是路径参数」决定 op 种类（`GET /pets`→list、`GET /pets/{id}`→get）；
 *   4. 字段集优先取读模型（get 单条响应 → list 列表项），再用写模型（请求体）补齐 writeOnly 字段；
 *   5. 导出 `id` / `source.hash` 指纹，上游 schema 变了能被发现。
 */

import type {
    EnumOption,
    FieldConstraints,
    FieldSpec,
    FieldType,
    OpKind,
    OperationPagination,
    OperationSpec,
    ParamLocation,
    ResourceSpec,
} from './resource.types.ts'
import { DEFAULT_ID_FIELD } from './resource.types.ts'
import type {
    DeriveOptions,
    DeriveWarning,
    OpenApiDocument,
    OpenApiOperation,
    OpenApiParameter,
    OpenApiPathItem,
    OpenApiSchema,
} from './openapi.types.ts'
import { inlineRefs } from './inline-refs.ts'

/** 参与编译的 HTTP method（顺序即优先级）。 */
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const
type HttpMethod = (typeof HTTP_METHODS)[number]

/** 列表响应里常见的「装数组的键」，越靠前越优先。 */
const ARRAY_KEYS = ['items', 'list', 'records', 'rows', 'results', 'data'] as const

/** 单条响应里常见的「装记录的键」。 */
const RECORD_KEYS = ['data', 'result', 'record', 'payload'] as const

const DEFAULT_MAX_DEPTH = 3

/** 编译结果 + 非致命问题。 */
export interface DeriveResult {
    specs: ResourceSpec[]
    warnings: DeriveWarning[]
}

// ──────────────────────────────────────────────────────────── 小工具

/** 路径末段是不是参数（`{xxx}`）→ 单条 vs 集合。 */
function isItemPath(path: string): boolean {
    return /\/\{[^/{}]+\}\/?$/.test(path)
}

/** 去掉尾部连续的参数段得到「路径族」：`/pets/{petId}` → `/pets`。 */
function familyOf(path: string): string {
    const segments = path.split('/')
    while (segments.length > 1) {
        const last = segments[segments.length - 1]
        if (last === '') {
            segments.pop()
            continue
        }
        if (/^\{[^/{}]+\}$/.test(last)) {
            segments.pop()
            continue
        }
        break
    }
    const joined = segments.join('/')
    return joined === '' ? '/' : joined
}

/** 路径模板里的参数名：`/pets/{petId}/tags` → `['petId']`。 */
function templateParams(path: string): string[] {
    const out: string[] = []
    for (const match of path.matchAll(/\{([^/{}]+)\}/g)) out.push(match[1])
    return out
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 把 `Content-Type` → schema 里挑一个可用的（优先 json，其次第一个）。 */
function pickSchema(content: Readonly<Record<string, { schema?: OpenApiSchema }>> | undefined): OpenApiSchema | undefined {
    if (!content) return undefined
    const preferred = content['application/json'] ?? content['application/*+json']
    if (preferred?.schema) return preferred.schema
    for (const [type, media] of Object.entries(content)) {
        if (type.includes('json') && media?.schema) return media.schema
    }
    for (const media of Object.values(content)) {
        if (media?.schema) return media.schema
    }
    return undefined
}

/** 成功响应（2xx）的 body schema。 */
function responseSchema(op: OpenApiOperation): OpenApiSchema | undefined {
    if (!op.responses) return undefined
    const codes = Object.keys(op.responses)
        .filter((code) => code === '2XX' || code === 'default' || /^2\d\d$/.test(code))
        .sort()
    const ordered = [...codes.filter((c) => c !== 'default'), ...codes.filter((c) => c === 'default')]
    for (const code of ordered) {
        const schema = pickSchema(op.responses[code]?.content)
        if (schema) return schema
    }
    return undefined
}

/** 请求体 schema（JSON 优先，其次任意 media）。 */
function requestSchema(op: OpenApiOperation): OpenApiSchema | undefined {
    return pickSchema(op.requestBody?.content)
}

/** 列表响应 → `{ resultPath, items }`；识别 `data.items` 这类包裹。 */
function resolveListSchema(schema: OpenApiSchema | undefined): { resultPath?: string; items?: OpenApiSchema } {
    if (!schema) return {}
    if (schema.type === 'array') return { resultPath: '', items: schema.items }
    const props = schema.properties
    if (!props) return {}
    for (const key of ARRAY_KEYS) {
        const node = props[key]
        if (!node) continue
        if (node.type === 'array') return { resultPath: key, items: node.items }
        const inner = node.properties
        if (inner) {
            for (const deep of ARRAY_KEYS) {
                const nested = inner[deep]
                if (nested?.type === 'array') return { resultPath: `${key}.${deep}`, items: nested.items }
            }
        }
    }
    return {}
}

/** 单条响应 → `{ resultPath, record }`；识别 `{ data: {...} }` 这类包裹。 */
function resolveRecordSchema(schema: OpenApiSchema | undefined): { resultPath?: string; record?: OpenApiSchema } {
    if (!schema) return {}
    const props = schema.properties
    if (props) {
        for (const key of RECORD_KEYS) {
            const node = props[key]
            if (node && (node.type === 'object' || node.properties)) return { resultPath: key, record: node }
        }
        return { resultPath: '', record: schema }
    }
    if (schema.type === 'object') return { resultPath: '', record: schema }
    return {}
}

// ──────────────────────────────────────────────────────────── schema → FieldSpec

function extractEnum(schema: OpenApiSchema): EnumOption[] | undefined {
    const labels = schema['x-enum-labels']
    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        const out: EnumOption[] = []
        schema.enum.forEach((raw, index) => {
            if (raw === null) return
            if (typeof raw !== 'string' && typeof raw !== 'number') return
            const label = Array.isArray(labels) ? labels[index] : undefined
            out.push(label === undefined ? { value: raw } : { value: raw, label: String(label) })
        })
        return out.length > 0 ? out : undefined
    }
    // 生成器常用的 `oneOf: [{ const, title }]`
    for (const key of ['oneOf', 'anyOf'] as const) {
        const branches = schema[key]
        if (!Array.isArray(branches) || branches.length === 0) continue
        const out: EnumOption[] = []
        let usable = true
        for (const branch of branches) {
            const value = branch?.const
            if (typeof value !== 'string' && typeof value !== 'number') {
                usable = false
                break
            }
            out.push(branch?.title ? { value, label: branch.title } : { value })
        }
        if (usable && out.length > 0) return out
    }
    return undefined
}

function extractConstraints(schema: OpenApiSchema): FieldConstraints | undefined {
    const out: FieldConstraints = {}
    if (typeof schema.minimum === 'number') out.minimum = schema.minimum
    if (typeof schema.maximum === 'number') out.maximum = schema.maximum
    if (typeof schema.multipleOf === 'number' && schema.multipleOf > 0) out.step = schema.multipleOf
    if (typeof schema.minLength === 'number') out.minLength = schema.minLength
    if (typeof schema.maxLength === 'number') out.maxLength = schema.maxLength
    if (typeof schema.pattern === 'string') out.pattern = schema.pattern
    if (typeof schema.minItems === 'number') out.minItems = schema.minItems
    if (typeof schema.maxItems === 'number') out.maxItems = schema.maxItems
    return Object.keys(out).length > 0 ? out : undefined
}

/** OpenAPI 的 `type` + `format`（含 3.1 的 `type: [..., 'null']`）收敛到 `FieldType`。 */
function normalizeField(schema: OpenApiSchema, hasEnum: boolean): { type: FieldType; nullable: boolean } {
    let raw = schema.type
    let nullable = schema.nullable === true
    if (Array.isArray(raw)) {
        const list = raw as readonly string[]
        if (list.includes('null')) nullable = true
        raw = list.find((item) => item !== 'null')
    }
    const type = typeof raw === 'string' ? raw : undefined

    if (hasEnum) return { type: 'enum', nullable }

    switch (type) {
        case 'string':
            switch (schema.format) {
                case 'date':
                    return { type: 'date', nullable }
                case 'date-time':
                    return { type: 'datetime', nullable }
                case 'time':
                    return { type: 'time', nullable }
                case 'binary':
                case 'byte':
                case 'base64':
                    return { type: 'file', nullable }
                default:
                    return { type: 'string', nullable }
            }
        case 'integer':
            return { type: 'integer', nullable }
        case 'number':
            return { type: 'number', nullable }
        case 'boolean':
            return { type: 'boolean', nullable }
        case 'array':
            return { type: 'array', nullable }
        case 'object':
            return { type: 'object', nullable }
        default:
            break
    }
    if (schema.properties) return { type: 'object', nullable }
    if (schema.items) return { type: 'array', nullable }
    return { type: 'unknown', nullable }
}

function toField(name: string, schema: OpenApiSchema, required: boolean, depth: number, maxDepth: number): FieldSpec {
    const options = extractEnum(schema)
    const { type, nullable } = normalizeField(schema, options !== undefined)

    const field: FieldSpec = { name, label: schema.title?.trim() || name, type }
    if (required) field.required = true
    if (nullable) field.nullable = true
    if (schema.readOnly === true) field.readOnly = true
    if (schema.writeOnly === true) field.writeOnly = true
    if (schema.deprecated === true) field.deprecated = true
    if (options) field.enum = options
    if (schema.format) field.format = schema.format
    if (schema.default !== undefined) field.default = schema.default
    if (schema.example !== undefined) field.example = schema.example
    if (schema.description) field.description = schema.description
    const constraints = extractConstraints(schema)
    if (constraints) field.constraints = constraints

    if (type === 'array') {
        const items = schema.items
        if (items) {
            const normalized = normalizeField(items, extractEnum(items) !== undefined)
            field.itemType = normalized.type
            if (normalized.type === 'object' && depth < maxDepth) {
                const sub = flattenFields(items, depth + 1, maxDepth)
                if (sub.length > 0) field.itemFields = sub
            }
        }
    } else if (type === 'object' && depth < maxDepth) {
        const sub = flattenFields(schema, depth + 1, maxDepth)
        if (sub.length > 0) field.fields = sub
    }
    return field
}

/** 对象 schema → 字段数组（无 `properties` 返回空数组）。 */
function flattenFields(schema: OpenApiSchema | undefined, depth: number, maxDepth: number): FieldSpec[] {
    const props = schema?.properties
    if (!props) return []
    const required = new Set(schema?.required ?? [])
    const out: FieldSpec[] = []
    for (const [name, raw] of Object.entries(props)) {
        out.push(toField(name, raw, required.has(name), depth, maxDepth))
    }
    return out
}

// ──────────────────────────────────────────────────────────── 参数与分页

function mergeParameters(pathItem: OpenApiPathItem, op: OpenApiOperation): OpenApiParameter[] {
    const merged = new Map<string, OpenApiParameter>()
    for (const param of pathItem.parameters ?? []) merged.set(`${param.in}:${param.name}`, param)
    for (const param of op.parameters ?? []) merged.set(`${param.in}:${param.name}`, param)
    return [...merged.values()]
}

/** 从 query 参数名猜分页口径；猜不出返回 undefined（不编造）。 */
function detectPagination(params: readonly OpenApiParameter[]): OperationPagination | undefined {
    const names = new Set(params.filter((param) => param.in === 'query').map((param) => param.name))
    const pick = (...candidates: string[]): string | undefined => candidates.find((name) => names.has(name))

    const sizeParam = pick('pageSize', 'page_size', 'page-size', 'perPage', 'per_page', 'size', 'limit', 'count')
    const cursorParam = pick('cursor', 'pageToken', 'page_token', 'nextCursor', 'next_cursor')
    if (cursorParam) return { style: 'cursor', cursorParam, sizeParam }

    const pageParam = pick('page', 'pageNum', 'pageNumber', 'page_number', 'current', 'pageIndex')
    if (pageParam) return { style: 'page', pageParam, sizeParam }

    const offsetParam = pick('offset', 'start', 'skip')
    if (offsetParam) return { style: 'offset', pageParam: offsetParam, sizeParam }

    return undefined
}

// ──────────────────────────────────────────────────────────── 主键与标题

function deduceIdField(fields: readonly FieldSpec[], candidates: readonly string[]): string {
    const names = fields.map((field) => field.name)
    if (names.includes(DEFAULT_ID_FIELD)) return DEFAULT_ID_FIELD
    for (const candidate of candidates) {
        if (candidate && names.includes(candidate)) return candidate
    }
    const guessed = names.find((name) => /(^|_)id$/i.test(name))
    return guessed ?? candidates.find((candidate) => Boolean(candidate)) ?? DEFAULT_ID_FIELD
}

function humanize(segment: string): string {
    if (!segment) return ''
    const words = segment.replace(/[-_]+/g, ' ').trim()
    return words.charAt(0).toUpperCase() + words.slice(1)
}

// ──────────────────────────────────────────────────────────── 指纹

/** 键序无关的稳定序列化（用于指纹；不追求性能）。 */
function stableStringify(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
    if (isPlainObject(value)) {
        const keys = Object.keys(value).sort()
        return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
    }
    return JSON.stringify(value ?? null)
}

/** 契约指纹（djb2 → base36）。同一份字段集无论键序如何都得到同一指纹。 */
export function fingerprint(value: unknown): string {
    const text = stableStringify(value)
    let hash = 5381
    for (let i = 0; i < text.length; i += 1) {
        hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0
    }
    return (hash >>> 0).toString(36)
}

/** 非法字符 → `_`，`{petId}` → `petId`；用于文件名安全的 id 片段。 */
function toIdSafe(input: string): string {
    return input.replace(/\{([^/{}]*)\}/g, '$1').replace(/[^A-Za-z0-9._-]/g, '_').replace(/_{2,}/g, '_')
}

/** 与 `toIdSafe` 同口径，但去掉首尾多余的 `_`（用在 base 这种不带路径分隔的片段上）。 */
export function sanitizeIdPart(input: string): string {
    return toIdSafe(input).replace(/^_+|_+$/g, '')
}

/**
 * 资源 id 约定：`openapi:<server><familyPath>`，整体文件名安全。
 *
 * 例：base `petstore` + path `/pets/{petId}` → `openapi:petstore_pets_petId`。
 * 保留路径分隔符转成的 `_`，不做首尾 trim（否则 `/pets` 会被削成空串、造成跨资源撞名）。
 */
export function resourceIdOf(kind: 'openapi' | 'mcp' | 'manual', base: string, path: string): string {
    return `${kind}:${sanitizeIdPart(base)}${toIdSafe(path)}`
}

// ──────────────────────────────────────────────────────────── 主流程

interface Entry {
    path: string
    method: HttpMethod
    op: OpenApiOperation
    item: boolean
    pathItem: OpenApiPathItem
}

/**
 * 「POST 但语义是查询」的一类 —— 国内业务系统很常见
 * （`POST /api/archive/station/getlistbypage`、`POST /.../query`）。
 *
 * ★ 2026-11-17 修：以前 POST 一律当 `create`，于是分页查询那张表单只有「新增」能力、
 *   没有 `list`，左树里点进去报「没有可用的查询接口」。这里只提供**判断**，
 *   真正的能力改判在 `reflect-catalog`（若直接在这里改判，响应体为空的分页接口
 *   会因为「列表没字段」被整条丢掉，左树里连这一项都没了）。
 */
export function isQueryPost(path: string): boolean {
    const last = path.toLowerCase().split('/').filter((s) => s !== '').pop() ?? ''
    if (/(add|create|update|save|edit|modify|submit|remove|delete|import|export)/.test(last)) return false
    return /(getlist|list|listbypage|bypage|page|query|search|tree|find|detail)/.test(last)
}

/** 一个路径族编译成一个 `ResourceSpec`。 */
function compileFamily(
    family: string,
    entries: readonly Entry[],
    doc: OpenApiDocument,
    base: string,
    maxDepth: number,
    warnings: DeriveWarning[],
): ResourceSpec | null {
    // ── 定 op：同一 op 有多个候选时，item 类优先 isItem、create 优先非 item
    const byKind = new Map<OpKind, Entry[]>()
    for (const entry of entries) {
        let kind: OpKind
        if (entry.method === 'get') kind = entry.item ? 'get' : 'list'
        else if (entry.method === 'post') kind = 'create'
        else if (entry.method === 'put' || entry.method === 'patch') kind = 'update'
        else if (entry.method === 'delete') kind = 'delete'
        else continue
        const list = byKind.get(kind) ?? []
        list.push(entry)
        byKind.set(kind, list)
    }
    const preferItem = (kind: OpKind) => (kind === 'create' ? false : true)
    const chosen = new Map<OpKind, Entry>()
    for (const [kind, candidates] of byKind) {
        const wantItem = preferItem(kind)
        const sorted = [...candidates].sort((a, b) => Number(b.item === wantItem) - Number(a.item === wantItem))
        chosen.set(kind, sorted[0])
    }

    // ── 字段：读模型优先（get 单条 → list 列表项），写模型补 writeOnly
    const getEntry = chosen.get('get')
    const listEntry = chosen.get('list')
    const writeEntry = chosen.get('create') ?? chosen.get('update')

    const recordSchema = getEntry ? resolveRecordSchema(responseSchema(getEntry.op)).record : undefined
    const listSchema = listEntry ? resolveListSchema(responseSchema(listEntry.op)) : {}
    const bodySchema = writeEntry ? requestSchema(writeEntry.op) : undefined

    let fields: FieldSpec[] = []
    if (recordSchema) fields = flattenFields(recordSchema, 0, maxDepth)
    if (fields.length === 0 && listSchema.items) fields = flattenFields(listSchema.items, 0, maxDepth)
    if (fields.length === 0 && bodySchema) fields = flattenFields(bodySchema, 0, maxDepth)

    if (bodySchema) {
        const known = new Set(fields.map((field) => field.name))
        for (const extra of flattenFields(bodySchema, 0, maxDepth)) {
            if (known.has(extra.name)) continue
            fields.push(extra)
            known.add(extra.name)
        }
    }

    if (fields.length === 0) {
        warnings.push({ code: 'empty-schema', message: `路径族「${family}」未推导出任何字段，已跳过`, at: family })
        return null
    }

    // ── 主键：item 路径参数名优先
    const itemEntry = chosen.get('get') ?? chosen.get('update') ?? chosen.get('delete')
    const idCandidates = itemEntry ? templateParams(itemEntry.path) : []
    const idField = deduceIdField(fields, idCandidates)

    // ── 组装 ops
    const ops: Partial<Record<OpKind, OperationSpec>> = {}
    for (const [kind, entry] of chosen) {
        const operation: OperationSpec = {
            target: { kind: 'http', method: entry.method.toUpperCase(), path: entry.path },
        }

        const params = mergeParameters(entry.pathItem, entry.op)
        const paramIn: Record<string, ParamLocation> = {}
        for (const name of templateParams(entry.path)) paramIn[name] = 'path'
        for (const param of params) {
            if (param.in === 'path') paramIn[param.name] = 'path'
            else if (param.in === 'query') paramIn[param.name] = 'query'
            else if (param.in === 'header') paramIn[param.name] = 'header'
        }
        const declared = Object.keys(paramIn)
        if (declared.length > 0) operation.paramIn = paramIn

        if (kind === 'list') {
            const { resultPath } = resolveListSchema(responseSchema(entry.op))
            if (resultPath !== undefined) operation.resultPath = resultPath
            const pagination = detectPagination(params)
            if (pagination) operation.pagination = pagination
        } else if (kind === 'get') {
            const { resultPath } = resolveRecordSchema(responseSchema(entry.op))
            if (resultPath !== undefined) operation.resultPath = resultPath
            operation.idField = idField
        } else if (kind === 'update' || kind === 'delete') {
            operation.idField = idField
        }

        ops[kind] = operation
    }

    // ── 标题：共享 tag 优先，其次路径末段
    const tags = new Set<string>()
    for (const entry of entries) for (const tag of entry.op.tags ?? []) tags.add(tag)
    const segments = family.split('/').filter((segment) => segment !== '' && !/^\{/.test(segment))
    const lastSegment = segments[segments.length - 1] ?? ''
    const title = tags.size === 1 ? [...tags][0] : humanize(lastSegment) || doc.info?.title || family

    const summaries = entries.map((entry) => entry.op.summary ?? entry.op.description).filter(Boolean)
    const description = summaries.length === 1 ? summaries[0] : undefined

    const spec: ResourceSpec = {
        id: resourceIdOf('openapi', base, family),
        title,
        fields,
        ops,
        source: {
            kind: 'openapi',
            ref: `${base}${family}`,
            version: doc.openapi ?? doc.swagger,
            hash: fingerprint(fields),
            syncedAt: undefined,
        },
    }
    if (description) spec.description = description
    if (idField !== DEFAULT_ID_FIELD || ops.get || ops.update || ops.delete) spec.primaryKey = idField
    return spec
}

/**
 * 编译并返回 spec 列表（最常用入口）。
 *
 * @example
 * const specs = deriveFromOpenApiDocument(JSON.parse(text), { serverId: 'petstore' })
 */
export function deriveFromOpenApiDocument(doc: OpenApiDocument, options: DeriveOptions = {}): ResourceSpec[] {
    return deriveFromOpenApiDocumentDetailed(doc, options).specs
}

/** 编译 + 收集非致命问题。 */
export function deriveFromOpenApiDocumentDetailed(
    doc: OpenApiDocument,
    options: DeriveOptions = {},
): DeriveResult {
    const warnings: DeriveWarning[] = []
    const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH

    const resolved = inlineRefs<OpenApiDocument>(doc, undefined, {
        onWarn: (code, message, at) => warnings.push({ code, message, at }),
    })

    const paths = resolved.paths ?? {}
    const pathNames = Object.keys(paths)
    if (pathNames.length === 0) {
        warnings.push({ code: 'no-paths', message: '文档里没有 paths，没有可编译的资源' })
        return { specs: [], warnings }
    }

    const allowedMethods = new Set<string>(
        (options.methodFilter ?? HTTP_METHODS).map((method) => method.toLowerCase()),
    )
    const include = options.include
    const base = options.serverId ?? resolved.servers?.[0]?.url ?? 'default'

    const families = new Map<string, Entry[]>()

    for (const path of pathNames.sort()) {
        if (include && include.length > 0) {
            const matched = include.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
            if (!matched) {
                warnings.push({ code: 'skipped-path', message: `路径「${path}」不在 include 范围内，已跳过`, at: path })
                continue
            }
        }
        const pathItem = paths[path]
        if (!isPlainObject(pathItem)) continue
        const family = familyOf(path)
        const item = isItemPath(path)

        for (const method of HTTP_METHODS) {
            if (!allowedMethods.has(method)) continue
            const op = pathItem[method]
            if (!op) continue
            if (op.deprecated === true) {
                warnings.push({ code: 'skipped-path', message: `「${method.toUpperCase()} ${path}」标记为 deprecated，已跳过`, at: path })
                continue
            }
            const bucket = families.get(family) ?? []
            bucket.push({ path, method, op, item, pathItem })
            families.set(family, bucket)
        }
    }

    const specs: ResourceSpec[] = []
    for (const family of [...families.keys()].sort()) {
        const spec = compileFamily(family, families.get(family) ?? [], resolved, base, maxDepth, warnings)
        if (spec) specs.push(spec)
    }

    return { specs, warnings }
}
