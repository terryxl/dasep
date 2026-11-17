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
  /** 按新版「非 API 路径名单」清掉的旧 operation 数（旧版编译把页面也编进了契约）。 */
  prunedOperations?: number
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

/**
 * 保住**人工标记过的**显示口径（`manual`），其余听新编译的。
 *
 * 问题（2026-11-17 用户实报「同一个系统再录一遍，我改过的名字/列序还在吗」）：
 * 合并是 `{...base, ...incoming}`，新编译一定带 `x-i18n`，于是把用户在设置页改过的
 * 表单名（`titleSource:'manual'`）、列序/列名（`displayEvidence.list:'manual'`）整体顶掉 ——
 * 实测「公司A / 5 列 / 修改人1」重编后变回「公司 / 4 列 / 修改人」。
 *
 * 规则（按**证据来源**，不按内容猜）：
 * - 旧值标了 `manual` → 人工结论赢，保留 display.list / fields / title；
 * - 旧值是机器证据（`dom-table` / `api-response`）→ 新语料重算的结果赢（这才是「重录一次
 *   让列更全」的意义）；
 * - `fields` 在人工状态下按「新值打底、旧值覆盖」合并：用户改过的名字留住，新字段照样有中文。
 */
function preserveManualI18n(base: Doc, incoming: Doc, out: Doc): void {
  const bi = base['x-i18n']
  if (!isObj(bi)) return
  const baseI = bi as Doc
  const manualList = isObj(baseI.displayEvidence) && (baseI.displayEvidence as Doc).list === 'manual'
  const manualTitle = baseI.titleSource === 'manual'
  if (!manualList && !manualTitle) return

  const outI = isObj(out['x-i18n']) ? (clone(out['x-i18n']) as Doc) : isObj(incoming['x-i18n']) ? clone(incoming['x-i18n'] as Doc) : {}

  if (manualList) {
    if (isObj(baseI.display)) {
      const list = (baseI.display as Doc).list
      if (Array.isArray(list) && list.length > 0) {
        outI.display = { ...(isObj(outI.display) ? (outI.display as Doc) : {}), list: clone(list) }
        outI.displayEvidence = {
          ...(isObj(outI.displayEvidence) ? (outI.displayEvidence as Doc) : {}),
          list: 'manual',
        }
      }
    }
    if (isObj(baseI.fields)) {
      outI.fields = { ...(isObj(outI.fields) ? (outI.fields as Doc) : {}), ...(clone(baseI.fields) as Doc) }
    }
  }

  if (manualTitle && typeof baseI.title === 'string' && baseI.title.trim() !== '') {
    outI.title = baseI.title
    outI.titleSource = 'manual'
  }

  if (Object.keys(outI).length > 0) out['x-i18n'] = outI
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
  preserveManualI18n(base, incoming, out)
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
 * 按新版编译给出的「非 API 路径名单」（`x-forge.droppedPaths`）清掉旧契约里残留的 op。
 *
 * 为什么要有这一步：旧版 compile 没过滤页面 / RSC 请求，把这些路径也编进了契约，
 * 而合并口径是「只增不减」，所以不清的话它们会永远留在正式契约里并生成一堆 404 工具。
 * 只删名单里点名的路径形状，其余一概不碰 —— 仍是确定性的、不猜语义。
 */
function pruneDroppedOperations(paths: Doc, droppedPaths: unknown): number {
  if (!Array.isArray(droppedPaths) || droppedPaths.length === 0) return 0
  const shapes = new Set(
    droppedPaths.filter((p): p is string => typeof p === 'string' && p !== '').map(pathShape),
  )
  if (shapes.size === 0) return 0
  let pruned = 0
  for (const [path, item] of Object.entries(paths)) {
    if (!isObj(item)) continue
    if (!shapes.has(pathShape(path))) continue
    for (const [method, op] of Object.entries(item)) {
      if (method.startsWith('x-') || !isObj(op)) continue
      delete item[method]
      pruned += 1
    }
    const left = Object.keys(item).filter((k) => !k.startsWith('x-'))
    if (left.length === 0) delete paths[path]
  }
  return pruned
}

/** 路径模板比较用：把 `{xxx}` / `:xxx` 统一成 `{}`。 */
function pathShape(path: string): string {
  return path.replace(/\{[^/}]+\}/g, '{}').replace(/\/:[^/]+/g, '/{}')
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

  // 新版编译过滤掉的页面路径：旧契约里同名 op 一并清掉（旧版编译没做这项过滤）
  const droppedPaths = isObj(incoming['x-forge']) ? (incoming['x-forge'] as Doc).droppedPaths : undefined
  const pruned = pruneDroppedOperations(merged.paths as Doc, droppedPaths)
  const stats: MergeStats = { ...pathsMerge.stats, totalOperations: countOps(merged.paths as Doc) }
  if (pruned > 0) stats.prunedOperations = pruned

  return { spec: merged, stats }
}
