/**
 * 契约「上传 / 验证」后端支撑（设置 → 业务系统 → 系统接入 → 契约弹出框）。
 *
 * 与 openapi_write_contract 的区别：
 * - write_contract 是会话里 /openapi 技能六步流程的终点，产物在工作目录 contract/draft.json；
 * - 这里是**用户从工作空间里挑一份已经生成的 OpenAPI**（或本地选文件）直接登记成契约，
 *   一次一份、可反复上传多份，每份单独占一个 draft 目录和一行关联记录。
 *
 * 落盘布局（与 business-rpc.ts#contractCommit 完全兼容）：
 *   openapi-forge/<systemId>/contract/upload-<module>-<stamp>/
 *     ├── draft.json              ← 规范化后的 spec（commit 读它）
 *     ├── source.<json|yaml>      ← 上传原文（留档，不参与编译）
 *     └── contract-manifest.json  ← version / specHash（commit 读它）
 *   draft_path 指向 draft.json；dirname(draft_path) 就是 commit 要找的 draftDir。
 *
 * ★ 路径安全：所有读入路径必须落在工作空间根目录内（resolve + 前缀校验），
 *   且只认 .json/.yaml/.yml、单文件 ≤ 2MB —— 设置页是本地功能，不做任意文件读取。
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { forgeRoot } from '@dasep-ai/storage'
import { countOperations } from './compile.ts'
import { forgeWorkspace } from './paths.ts'
import { parseYaml, yamlErrorMessage } from './yaml.ts'

/** 允许的文件后缀（匹配文件名尾部，不是整串 —— `draft.json` 要能过）。 */
const SPEC_EXT = /\.(json|ya?ml)$/i
/** 扫描时跳过的目录（大目录 / 非契约产物）。 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', 'vendor', 'dist', 'build', 'target', 'out',
  'corpus', 'coverage', '.workbuddy', '.cache', 'test-results', 'artifacts', 'deployments',
  // history = 旧版本留档、upload-* = 导入目录的副本：都不是「用户要选的契约主文件」
  'history',
])
/** 单文件上限（2MB）；扫描条数上限。 */
const MAX_BYTES = 2 * 1024 * 1024
const MAX_FILES = 200
/**
 * 只收「能当契约用」的文件：`draft.*`（技能产出的契约初稿）与用户自带规范文档。
 * 编译中间物（`build.*`）和统计结果（`coverage*`）不进下拉 —— 它们不是契约，
 * 选了只会被合法性检查挡下，纯属噪音（用户实报：下拉里全是没用的文件）。
 */
const NOT_CONTRACT = /^(build|coverage|pages|page-meta|corpus-summary|contract-manifest)\./i

/**
 * 跟着主文件一起导入的**关联文件**（用户只选 `contract/draft.json` 一处，
 * 这些自动从源目录复制进导入目录，不需要他在下拉里再选一次）：
 * - `contract-manifest.json`：风险分布 / 覆盖摘要（契约详情页直接读它）
 * - `coverage.json` / `coverage-report.md`：覆盖报告（详情页展示）
 * 源 manifest 由导入流程重写（version / origin / specHash 归导入口径），只继承内容字段。
 */
const COPY_ALONGS: readonly string[] = ['coverage.json', 'coverage-report.md']

/** 读源目录的 contract-manifest.json（没有 / 坏了 → undefined，不编数据）。 */
function readSourceManifest(sourceDir: string | undefined): Record<string, unknown> | undefined {
  if (sourceDir === undefined || sourceDir === '') return undefined
  for (const dir of [sourceDir, join(sourceDir, '..')]) {
    const p = join(dir, 'contract-manifest.json')
    if (!existsSync(p)) continue
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as unknown
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {
      /* 坏 manifest 当没有 */
    }
  }
  return undefined
}
/** 工作空间根目录（`/openapi` 技能的 draft 相对工作目录写，导入也落这里）。 */
export function workspaceRoot(): string {
  return forgeWorkspace()
}

/**
 * 允许读入的根目录（缺一不可）：
 * - 当前工作空间（**对话里用户选的那个**）：`openapi-forge/<systemId>/contract/draft.json` 等技能产物；
 * - `~/.dasep/openapi-forge`：`contracts/<系统>/<模块>/<版本>.json` 已提交契约、配置等。
 * 工作空间由调用方显式给出（RPC 传会话 cwd），没有则退回配置 / 进程 cwd。
 */
export function allowedRoots(workspace?: string): string[] {
  return [resolve(workspace !== undefined && workspace !== '' ? workspace : workspaceRoot()), resolve(forgeRoot())]
}

/** 工作空间里可选的 OpenAPI 产物。 */
export interface SpecFileDto {
  /** 绝对路径（后端读入用；不回传前端做任意路径拼接）。 */
  path: string
  /** 相对工作空间根目录的展示路径。 */
  relPath: string
  name: string
  size: number
  updatedAt: number
  /** draft=契约草稿（技能产出，可直接导入）/ spec=其它命名含规范关键字的文件。 */
  kind: 'draft' | 'spec'
  /** 就是技能给的那份（`contract/draft.json`，唯一契约文件）：前端置顶并标「推荐导入」。 */
  recommended: boolean
}

/** 校验结果（前端「验证」按钮直接渲染）。 */
export interface SpecValidation {
  ok: boolean
  errors: string[]
  warnings: string[]
  format: 'json' | 'yaml' | 'unknown'
  specVersion: string
  title: string
  endpoints: number
  pathCount: number
  serverUrl: string
  specHash: string
}

/** 路径是否落在任一允许根内（防 ../ 穿越）。 */
function isInsideAllowed(abs: string, roots: string[]): boolean {
  const a = resolve(abs)
  return roots.some((r) => a === r || a.startsWith(r + sep))
}

/** 把入参路径解析成「允许根内、可读」的绝对路径；不合法直接抛。 */
export function resolveWorkspaceSpecPath(input: string, workspace?: string): string {
  const roots = allowedRoots(workspace)
  // 绝对路径直接用；相对路径按「工作空间 → forge 根」依次尝试
  const candidates = isAbsolute(input)
    ? [resolve(input)]
    : roots.map((r) => resolve(r, input))
  const p = candidates.find((c) => isInsideAllowed(c, roots) && existsSync(c))
  if (p === undefined) {
    throw new Error(`文件不存在或不在允许目录内：${input}（可选范围：工作空间 openapi-forge/ 与 ~/.dasep/openapi-forge/）`)
  }
  if (!SPEC_EXT.test(basename(p))) throw new Error(`只支持 .json / .yaml / .yml：${basename(p)}`)
  const size = statSync(p).size
  if (size > MAX_BYTES) throw new Error(`文件超过 2MB（${(size / 1024).toFixed(0)} KB）：${basename(p)}`)
  return p
}

/** 递归收集候选文件（深度 ≤ 4，跳过 SKIP_DIRS；不抛错，扫不到就返回空）。 */
function walk(dir: string, root: string, depth: number, out: SpecFileDto[]): void {
  if (depth > 4 || out.length >= MAX_FILES) return
  let names: string[]
  try {
    names = readdirSync(dir).map(String)
  } catch {
    return
  }
  for (const name of names) {
    if (out.length >= MAX_FILES) return
    const full = join(dir, name)
    let st: ReturnType<typeof statSync>
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      // `upload-*` 是导入时落下的副本目录（里面那份 draft.json 只是同一份契约的拷贝），
      // 让它在下拉里再出现一次等于让用户选「选哪一份」，所以整目录跳过。
      if (!SKIP_DIRS.has(name) && !name.startsWith('.') && !/^upload-/i.test(name)) walk(full, root, depth + 1, out)
      continue
    }
    if (!st.isFile() || !SPEC_EXT.test(name)) continue
    // ndjson / lock / 保险库 / 配置 / manifest 之类不是规范文档（secrets.json 尤其不能进下拉）
    if (/ndjson|package-lock|tsconfig|manifest|secrets|config\.json|^source\./i.test(name)) continue
    if (st.size > MAX_BYTES || st.size === 0) continue
    // 编译产物 / 统计文件不是契约，不进下拉（见 NOT_CONTRACT）
    if (NOT_CONTRACT.test(name)) continue
    const lower = name.toLowerCase()
    const kind: SpecFileDto['kind'] = lower.startsWith('draft.') ? 'draft' : 'spec'
    out.push({
      path: full,
      relPath: relative(root, full).split('\\').join('/'),
      name,
      size: st.size,
      updatedAt: st.mtimeMs,
      kind,
      /** `draft.json` 是技能给用户的「就是这份」（唯一契约文件），前端据此打推荐标记并置顶。 */
      recommended: /^draft\.json$/i.test(name),
    })
  }
}

/**
 * 列出工作空间下可选作契约的 OpenAPI 文件。
 *
 * 两个来源：① `openapi-forge/**`（/openapi 技能生成的 draft/build，一定收）；
 * ② 工作空间根下 2 层内文件名含 openapi/swagger/spec 的文档（用户手工放的）。
 */
export function listWorkspaceSpecs(workspace?: string): SpecFileDto[] {
  const out: SpecFileDto[] = []
  const ws = resolve(workspace !== undefined && workspace !== '' ? workspace : workspaceRoot())
  const fr = resolve(forgeRoot())
  const wsForge = join(ws, 'openapi-forge')
  if (existsSync(wsForge)) walk(wsForge, ws, 0, out)
  walk(ws, ws, 0, out)
  if (existsSync(fr)) walk(fr, fr, 0, out)

  const wsForgePrefix = wsForge + sep
  const frPrefix = fr + sep
  const seen = new Set<string>()
  const filtered = out.filter((f) => {
    const abs = resolve(f.path)
    if (seen.has(abs)) return false
    seen.add(abs)
    // 前缀只是给下拉看的来源标识，path 仍是真实绝对路径
    if (abs.startsWith(wsForgePrefix)) {
      f.relPath = `工作区/${f.relPath}`
      return true
    }
    if (abs.startsWith(frPrefix)) {
      f.relPath = `已提交/${f.relPath}`
      return true
    }
    if (/openapi|swagger|spec|api[-_.]?doc/i.test(f.relPath)) {
      f.relPath = `工作区/${f.relPath}`
      return true
    }
    return false
  })
  // 推荐的那份（draft.json）永远在最前，其余按新到旧
  const sorted = filtered.sort(
    (a, b) => (b.recommended ? 1 : 0) - (a.recommended ? 1 : 0) || b.updatedAt - a.updatedAt,
  )
  // 同一目录里的 draft 只留一份（历史遗留的 draft.yaml 与新的 draft.json 并存时，
  // 先排序再剔 → 保留 recommended 的 json，把老 yaml 挡在下拉之外）。
  const kept: SpecFileDto[] = []
  const draftDirs = new Set<string>()
  for (const f of sorted) {
    if (f.kind === 'draft') {
      const dir = dirname(f.path)
      if (draftDirs.has(dir)) continue
      draftDirs.add(dir)
    }
    kept.push(f)
  }
  return kept.slice(0, MAX_FILES)
}

/** JSON 优先、失败再 YAML；两者都不成立返回 null。 */
function parseSpecText(text: string): { doc: unknown; format: 'json' | 'yaml' } | { error: string } {
  const body = text.replace(/^\ufeff/, '')
  try {
    return { doc: JSON.parse(body) as unknown, format: 'json' }
  } catch {
    /* 落到 YAML */
  }
  try {
    return { doc: parseYaml(body), format: 'yaml' }
  } catch (err) {
    const head = body.slice(0, 160).toLowerCase()
    const hint = head.includes('<!doctype html') || head.includes('<html') ? '内容是 HTML 页面，不是 OpenAPI 文档' : yamlErrorMessage(err)
    return { error: `既不是合法 JSON 也不是可解析的 YAML：${hint}` }
  }
}

/**
 * 拆外层包装：/openapi 技能的 `build.json`、以及已提交契约
 * `<version>.json` 都是 `{ systemId, spec, … }`，裸的不是 OpenAPI 文档。
 * 命中时取 `spec` 再校验，并在结果里写明，避免用户以为选错文件。
 */
function unwrapSpec(doc: unknown): { doc: unknown; note?: string } {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return { doc }
  const o = doc as Record<string, unknown>
  if (o.paths === undefined && typeof o.spec === 'object' && o.spec !== null) {
    const inner = o.spec as Record<string, unknown>
    if (inner.paths !== undefined) {
      return { doc: inner, note: '已从外层包装（build.json / 已提交契约）中提取 spec 字段' }
    }
  }
  return { doc }
}

const METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'])

/** 稳定 hash（key 排序，避免同一份文档因为键顺序不同被判成两份）。 */
export function stableSpecHash(spec: Record<string, unknown>): string {
  const stable = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(stable)
    if (v !== null && typeof v === 'object') {
      const o = v as Record<string, unknown>
      const out: Record<string, unknown> = {}
      for (const k of Object.keys(o).sort()) out[k] = stable(o[k])
      return out
    }
    return v
  }
  return createHash('sha256').update(JSON.stringify(stable(spec)), 'utf8').digest('hex')
}

/**
 * 校验一份 OpenAPI 文档是否合法（不写盘、不入库）。
 *
 * 硬错误：不是对象 / 没有 paths / paths 下没有方法级条目 / 版本字段类型不对。
 * 软警告：缺 info.title / 缺 servers 或 baseUrl / operation 没有 responses / 未声明版本。
 */
export function validateOpenApiDoc(doc: unknown, format: 'json' | 'yaml' | 'unknown' = 'unknown'): SpecValidation {
  const empty: SpecValidation = {
    ok: false, errors: [], warnings: [], format, specVersion: '', title: '',
    endpoints: 0, pathCount: 0, serverUrl: '', specHash: '',
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    return { ...empty, errors: ['文档根节点必须是对象'] }
  }
  const spec = doc as Record<string, unknown>
  const paths = spec.paths
  if (typeof paths !== 'object' || paths === null || Array.isArray(paths)) {
    return { ...empty, errors: ['缺少 paths（OpenAPI 文档必须有 paths 对象）'] }
  }

  const entries = Object.entries(paths as Record<string, unknown>)
  let pathCount = 0
  let opsWithoutResponses = 0
  for (const [, item] of entries) {
    if (typeof item !== 'object' || item === null) continue
    let hasMethod = false
    for (const [key, val] of Object.entries(item as Record<string, unknown>)) {
      if (!METHODS.has(key.toLowerCase())) continue
      hasMethod = true
      if (typeof val !== 'object' || val === null || (val as Record<string, unknown>).responses === undefined) {
        opsWithoutResponses++
      }
    }
    if (hasMethod) pathCount++
  }
  const errors: string[] = []
  if (pathCount === 0) errors.push('paths 下没有任何方法级接口（get/post/put/delete/patch…）')

  let specVersion = ''
  if (typeof spec.openapi === 'string') specVersion = `OpenAPI ${spec.openapi}`
  else if (spec.swagger === '2.0') specVersion = 'Swagger 2.0'
  else if (spec.swagger !== undefined) errors.push(`swagger 字段值应为 '2.0'，实际为 ${String(spec.swagger)}`)

  const warnings: string[] = []
  if (specVersion === '') warnings.push('未声明 openapi / swagger 版本，将按 OpenAPI 3 处理')
  const info = spec.info as Record<string, unknown> | undefined
  const title = typeof info?.title === 'string' ? info.title : ''
  if (title === '') warnings.push('缺少 info.title（建议补上，便于契约清单识别）')

  let serverUrl = ''
  const servers = spec.servers as Array<{ url?: string }> | undefined
  if (Array.isArray(servers) && typeof servers[0]?.url === 'string') serverUrl = servers[0].url
  else if (typeof spec.host === 'string') {
    const scheme = Array.isArray(spec.schemes) && typeof spec.schemes[0] === 'string' ? spec.schemes[0] : 'https'
    serverUrl = `${scheme}://${spec.host}${typeof spec.basePath === 'string' ? spec.basePath : ''}`
  }
  if (serverUrl === '') warnings.push('文档里没有 servers[0].url / host，部署工具时需要手工填 baseUrl')
  if (opsWithoutResponses > 0) warnings.push(`${opsWithoutResponses} 个接口没有 responses 定义（不影响编译，但覆盖报告会偏低）`)

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    format,
    specVersion,
    title,
    endpoints: countOperations(spec),
    pathCount,
    serverUrl,
    specHash: stableSpecHash(spec),
  }
}

/** 从「原文」或「工作空间文件路径」取一份文档并校验。 */
export function validateSpecSource(input: { text?: string; path?: string; workspace?: string }): SpecValidation & { spec: Record<string, unknown> | null } {
  let text = input.text ?? ''
  let format: 'json' | 'yaml' | 'unknown' = 'unknown'
  if (text === '' && typeof input.path === 'string' && input.path !== '') {
    // 必须把会话工作空间透传下去，否则 allowedRoots() 退回配置/cwd，
    // 导致工作空间内真实存在的文件被判「不在允许目录内」（contractImport 链路已带 ws，这里曾漏）。
    const p = resolveWorkspaceSpecPath(input.path, input.workspace)
    text = readFileSync(p, 'utf8')
    format = /\.json$/i.test(p) ? 'json' : 'yaml'
  }
  if (text.trim() === '') {
    return { ...validateOpenApiDoc(null, 'unknown'), errors: ['没有可校验的内容：请选择文件或粘贴文档'], spec: null }
  }
  const parsed = parseSpecText(text)
  if ('error' in parsed) {
    return {
      ...validateOpenApiDoc(null, format),
      errors: [parsed.error],
      spec: null,
    }
  }
  const unwrapped = unwrapSpec(parsed.doc)
  const result = validateOpenApiDoc(unwrapped.doc, parsed.format)
  if (unwrapped.note !== undefined && result.ok) {
    result.warnings = [unwrapped.note, ...result.warnings]
  }
  return { ...result, spec: result.ok ? (unwrapped.doc as Record<string, unknown>) : null }
}

/**
 * 把一份已校验的 spec 落成一条 draft 契约（独立目录，不覆盖同模块的其它草稿）。
 * 返回 draftPath（写进关联行）与统计信息，由 business-rpc 负责 INSERT。
 */
export function persistImportedSpec(args: {
  systemId: string
  moduleScope: string
  version: string
  spec: Record<string, unknown>
  validation: SpecValidation
  sourceText?: string
  sourceName?: string
  /**
   * 源契约所在目录（用户在下拉里只选了主文件 `draft.json`，这里按目录把**关联文件**
   * 一起带进来：contract-manifest.json / coverage.json / coverage-report.md）。
   */
  sourceDir?: string
}, root = workspaceRoot()): { draftPath: string; dir: string; specHash: string; endpoints: number; bundled: string[] } {
  const segment = (args.moduleScope === '' ? 'default' : args.moduleScope)
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, 40)
  const stamp = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`
  const dir = join(root, 'openapi-forge', args.systemId, 'contract', `upload-${segment}-${stamp}`)
  mkdirSync(dir, { recursive: true })

  const draftPath = join(dir, 'draft.json')
  writeFileSync(draftPath, `${JSON.stringify(args.spec, null, 2)}\n`, 'utf8')

  // 原文留档（后缀按来源名 / 校验出的格式推断）
  const ext = /\.ya?ml$/i.test(args.sourceName ?? '') || args.validation.format === 'yaml' ? 'yaml' : 'json'
  if (typeof args.sourceText === 'string' && args.sourceText.trim() !== '') {
    writeFileSync(join(dir, `source.${ext}`), args.sourceText, 'utf8')
  }

  // 关联文件一起导入：用户只选主文件，风险分布 / 覆盖报告不让他再选一次
  const bundled: string[] = []
  const sourceManifest = readSourceManifest(args.sourceDir)
  const sourceDirs: string[] =
    args.sourceDir !== undefined && args.sourceDir !== ''
      ? [args.sourceDir, join(args.sourceDir, '..')]
      : []
  for (const name of COPY_ALONGS) {
    let copied = false
    for (const from of sourceDirs) {
      const src = join(from, name)
      if (!existsSync(src)) continue
      try {
        copyFileSync(src, join(dir, name))
        bundled.push(name)
        copied = true
      } catch {
        /* 复制失败不影响导入主文件 */
      }
      if (copied) break
    }
  }

  writeFileSync(
    join(dir, 'contract-manifest.json'),
    `${JSON.stringify({
      version: args.version,
      specHash: args.validation.specHash,
      generatedAt: new Date().toISOString(),
      origin: 'upload',
      sourceName: args.sourceName ?? '',
      specVersion: args.validation.specVersion,
      title: args.validation.title,
      /** 源目录 manifest 里带来的风险分布 / 覆盖摘要（没有就空着，不编） */
      ...(sourceManifest !== undefined
        ? {
            evidence: sourceManifest.evidence,
            risk: sourceManifest.risk,
            coverage: sourceManifest.coverage,
            corpusHash: sourceManifest.corpusHash,
            generatedAtSource: sourceManifest.generatedAt,
          }
        : {}),
      bundledFiles: bundled,
    }, null, 2)}\n`,
    'utf8',
  )
  return {
    draftPath: relative(root, draftPath).split('\\').join('/'),
    dir,
    specHash: args.validation.specHash,
    endpoints: args.validation.endpoints,
    bundled,
  }
}
