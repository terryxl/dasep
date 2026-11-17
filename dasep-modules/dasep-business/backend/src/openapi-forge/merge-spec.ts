/**
 * 把新导入的 OpenAPI 合并进「系统的单一正式契约」。
 *
 * 用户口径（原话）：一个系统可以多次导入、多次跑技能，**自动合并**，
 * `~/.dasep/openapi-forge/contracts/<system>/` 下正式文件只保留最全的一份。
 *
 * 合并规则（保守、可预期，不猜语义）：
 * - `paths`：按 path 并集；同一 path 下按 method 并集；
 * - 同一 path+method 再次出现 = **新版覆盖旧版**（后来的录制更可信），计入 replaced；
 * - operation 内部：`parameters` / `responses` 按 key 并集（新版值优先），
 *   `requestBody` / `summary` / `description` / `x-*` 以新版为准；
 * - `components`：按子表（schemas / parameters / responses / …）逐 key 浅合并，新版优先；
 * - `tags` 按 name、`servers` 按 url 并集；`info` 浅合并；其余顶层字段新版优先。
 *
 * ★ 不删任何旧内容：旧 path 原样保留（多次录制覆盖不同页面 → 和起来才是全的）。
 */
type Doc = Record<string, unknown>

export interface MergeStats {
  /** 新增的 operation 数（旧契约里没有的 path+method）。 */
  addedOperations: number
  /** 被新版覆盖的 operation 数（path+method 已存在）。 */
  replacedOperations: number
  /** 合并后的 operation 总数。 */
  totalOperations: number
}

export interface MergeResult {
  spec: Doc
  stats: MergeStats
}

function isObj(v: unknown): v is Doc {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function clone<T>(v: T): T {
  return structuredClone(v)
}

function countOps(paths: Doc): number {
  let n = 0
  for (const item of Object.values(paths)) {
    if (!isObj(item)) continue
    for (const [m, op] of Object.entries(item)) {
      if (m.startsWith('x-')) continue
      if (isObj(op)) n += 1
    }
  }
  return n
}

/** 按 key 并集：新版在前、旧版补齐（同 key 用新版）。 */
function unionByKey<T>(base: readonly T[] | undefined, incoming: readonly T[] | undefined, key: (v: T) => string): T[] {
  const out: T[] = []
  const seen = new Set<string>()
  for (const v of [...(incoming ?? []), ...(base ?? [])]) {
    if (!isObj(v)) continue
    const k = key(v)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(v)
  }
  return out
}

function mergeParameterList(base: unknown, incoming: unknown): unknown[] | undefined {
  const a = Array.isArray(base) ? base : []
  const b = Array.isArray(incoming) ? incoming : []
  if (a.length === 0 && b.length === 0) return undefined
  return unionByKey(a, b, (p) => {
    const o = p as Doc
    return `${typeof o.in === 'string' ? o.in : ''}|${typeof o.name === 'string' ? o.name : ''}`
  })
}

function mergeOperation(base: Doc, incoming: Doc): Doc {
  const out: Doc = { ...clone(base), ...clone(incoming) }
  const params = mergeParameterList(base.parameters, incoming.parameters)
  if (params !== undefined) out.parameters = params
  if (isObj(base.responses) && isObj(incoming.responses)) {
    out.responses = { ...(clone(base.responses) as Doc), ...(clone(incoming.responses) as Doc) }
  }
  const tags = unionByKey(
    Array.isArray(base.tags) ? (base.tags as unknown[]) : [],
    Array.isArray(incoming.tags) ? (incoming.tags as unknown[]) : [],
    (t) => String(t),
  )
  if (tags.length > 0) out.tags = tags
  return out
}

function mergePaths(base: Doc | undefined, incoming: Doc | undefined): { paths: Doc; stats: MergeStats } {
  const out: Doc = isObj(base) ? (clone(base) as Doc) : {}
  const inc = isObj(incoming) ? incoming : {}
  let added = 0
  let replaced = 0
  for (const [path, itemIn] of Object.entries(inc)) {
    if (!isObj(itemIn)) {
      out[path] = clone(itemIn)
      continue
    }
    const itemOut = isObj(out[path]) ? (out[path] as Doc) : undefined
    if (itemOut === undefined) {
      out[path] = clone(itemIn)
      added += countOps({ [path]: itemIn })
      continue
    }
    for (const [method, opIn] of Object.entries(itemIn)) {
      if (method.startsWith('x-') || !isObj(opIn)) {
        itemOut[method] = clone(opIn)
        continue
      }
      const had = isObj(itemOut[method])
      itemOut[method] = had ? mergeOperation(itemOut[method] as Doc, opIn) : clone(opIn)
      if (had) replaced += 1
      else added += 1
    }
  }
  return { paths: out, stats: { addedOperations: added, replacedOperations: replaced, totalOperations: countOps(out) } }
}

function mergeComponents(base: unknown, incoming: unknown): Doc | undefined {
  if (!isObj(base) && !isObj(incoming)) return undefined
  const a = isObj(base) ? base : {}
  const b = isObj(incoming) ? incoming : {}
  const out: Doc = clone(a) as Doc
  for (const [section, v] of Object.entries(b)) {
    if (isObj(v) && isObj(out[section])) {
      out[section] = { ...(clone(out[section]) as Doc), ...(clone(v) as Doc) }
    } else {
      out[section] = clone(v)
    }
  }
  return out
}

/**
 * 合并：`base` 是已有正式契约（可为空），`incoming` 是新导入的 spec。
 * 返回合并后的 spec 与统计；不修改入参。
 */
export function mergeOpenApiSpec(base: Doc | undefined, incoming: Doc): MergeResult {
  const merged: Doc = base === undefined ? (clone(incoming) as Doc) : (clone(base) as Doc)
  const pathsMerge = mergePaths(isObj(base?.paths) ? (base.paths as Doc) : undefined, isObj(incoming.paths) ? (incoming.paths as Doc) : undefined)
  merged.paths = pathsMerge.paths

  const components = mergeComponents(base?.components, incoming.components)
  if (components !== undefined) merged.components = components

  const topTags = unionByKey(
    Array.isArray(base?.tags) ? (base.tags as unknown[]) : [],
    Array.isArray(incoming.tags) ? (incoming.tags as unknown[]) : [],
    (t) => (isObj(t) && typeof t.name === 'string' ? t.name : String(t)),
  )
  if (topTags.length > 0) merged.tags = topTags

  const servers = unionByKey(
    Array.isArray(base?.servers) ? (base.servers as unknown[]) : [],
    Array.isArray(incoming.servers) ? (incoming.servers as unknown[]) : [],
    (s) => (isObj(s) && typeof s.url === 'string' ? s.url : String(s)),
  )
  if (servers.length > 0) merged.servers = servers

  if (isObj(base?.info) || isObj(incoming.info)) {
    const a = isObj(base?.info) ? (base.info as Doc) : {}
    const b = isObj(incoming.info) ? (incoming.info as Doc) : {}
    merged.info = { ...(clone(a) as Doc), ...(clone(b) as Doc) }
  }
  if (Array.isArray(incoming.security)) merged.security = clone(incoming.security)

  return { spec: merged, stats: pathsMerge.stats }
}
