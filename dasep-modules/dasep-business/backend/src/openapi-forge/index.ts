/**
 * tools/openapi-forge 聚合出口：契约生产端（openapi-forge）的全部工具定义。
 *
 * 由 `dasep-desktop/host/dasep-openapi-forge-tools.ts` 读取并注册进 DSH `ctx.tools`。
 * 工具名与 `assets/openapi-forge/SKILL.md` 的 `allow_tools`、`assets/skill-pack.json`
 * 的 `skills[].tools` **三处必须一致**（漏一个 → 工具在模型侧静默消失）。
 *
 * 设计依据：docs/dasep/openapi-forge.zh.md §4
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { textOutput, READ_TIMEOUT_MS, FORGE_LONG_TIMEOUT_MS, type ForgeToolDefinition, type ForgeToolExec } from './types.ts'
import { resolveSourceEntry, fetchSpecText } from './source.ts'
import { startRecording, stopRecording } from './session.ts'
import { compile, countOperations } from './compile.ts'
import { normalize } from './normalize.ts'
import { enhance } from './llm.ts'
import { buildCoverageReport } from './coverage.ts'
import { summarizeCorpus } from './corpus.ts'
import { writeDraft, forgeBaseDir } from './contract.ts'
import { forgeContractDir } from './paths.ts'
import { commitDraftContract, readManifest } from './contract-commit.ts'
import { getForgeConfig } from './config.ts'
import { forgeConnectorTools, getForgeDb } from './connector.ts'
import { BusinessSystemStore } from './schema.ts'
import { getForgeCredential } from '@dasep-ai/storage'

const str = (description: string) => ({ type: 'string', description })
const obj = (description: string) => ({ type: 'object', additionalProperties: true, description })

/**
 * ① 统一入口：一个地址 → 一条路由。
 *
 * 用户只给系统地址，不需要先知道自己有没有规范：
 * 命中规范走 native（跳过录制），确认没有才走录制，探测失败则不下结论。
 */
const probeTool: ForgeToolDefinition = {
  name: 'openapi_probe_source',
  description:
    '技能入口：给一个系统地址，先自动探测它自带的 OpenAPI/Swagger 规范（依次尝试 /openapi.json、/swagger.json、/v3/api-docs 等约定地址，兼容 Swagger 2.0）。命中返回 route=native（下一步 build_spec，不必录制）；确认整套约定地址都没有规范返回 route=reverse（下一步转录制）；探测本身没做成返回 route=unknown，此时不要自行转录制。只读，不改动目标系统。',
  parameters: {
    type: 'object',
    properties: {
      baseUrl: str('系统根地址，如 https://oa.example.com'),
      specUrl: str('可选：已知的规范地址（JSON 或 YAML 均可），给了就跳过探测与录制'),
      headers: obj('可选：认证头（仅 bearer / apiKey；不接受 cookie，cookie 请走录制）'),
    },
    required: ['baseUrl'],
  },
  output: textOutput(),
  timeoutMs: READ_TIMEOUT_MS,
  execute: async (args) => {
    const a = args as { baseUrl: string; specUrl?: string; headers?: Record<string, string> }
    return resolveSourceEntry({ baseUrl: a.baseUrl, specUrl: a.specUrl, headers: a.headers })
  },
}

/** ② 开始录制：有副作用（起浏览器、以用户身份登录），必须用户手动触发。 */
const recordStartTool: ForgeToolDefinition = {
  name: 'openapi_record_start',
  description:
    '打开有界面的浏览器开始旁观抓包（XHR/Fetch）。默认由用户自己登录。' +
    'autoLogin=true 时从「设置 · 业务系统」的加密凭据取账号密码自动登录（填表 + 点登录），只在显式开启时生效；' +
    '凭据只经内存传给录制器，不落语料、不进日志。' +
    'autoCrawl=true 时登录完成后接管窗口同源遍历（只导航 + 点左侧菜单，**绝不点任何按钮**），并采集每页 DOM 元信息给字段补中文名。' +
    '★ 回复用户时**必须直说**：自动遍历不会替你点按钮，新增 / 修改 / 删除 背后的接口要用户自己在页面上点一次才录得到。' +
    '这句话要同时出现在聊天正文与「录制进度」选择卡的描述里（用户已就此提过两次）。',
  parameters: {
    type: 'object',
    properties: {
      targetUrl: str('要录制的系统入口地址（http/https）'),
      systemId: str('系统标识（英文短横线），决定契约目录与语料目录'),
      autoLogin: {
        type: 'boolean',
        description:
          '自动登录（从「设置 · 业务系统」的加密凭据取账号密码填表并点登录）。**省略即沿用「设置 · 契约生成」里的自动登录开关**——设置里已开启时不要再来问用户，直接调用；显式 false 才是强制手动登录。Matching: systemId → registered origin of targetUrl; never tries credentials across systems.',
      },
      username: str('可选：覆盖 vault 里的用户名（仅调试用；填了就不读凭据库）'),
      password: str('可选：覆盖 vault 里的密码（仅调试用；不落盘、不回显）'),
      autoCrawl: {
        type: 'boolean',
        description:
          '自动遍历页面与左侧菜单。**省略即沿用「设置 · 契约生成」里的自动遍历开关**——设置里已开启时不要再来问用户，直接调用；显式 false 才是完全由用户自己点。开启后**仍然不会点任何按钮**——新增/修改/删除 只能由用户手动点击采集，回复里必须讲清。',
      },
      extraUrls: {
        type: 'array',
        items: { type: 'string' },
        description: '额外入口页面地址（用户直接给的页面 URL），与 targetUrl 一起作为遍历起点',
      },
      crawlMaxPages: { type: 'number', description: '遍历页数上限，默认 60' },
      crawlWaitLoginSec: { type: 'number', description: '启动遍历前等待秒数（留给用户登录），默认 20、最小 10' },
      crawlActions: {
        type: 'array',
        items: { type: 'string' },
        description:
          '已停用（仅为兼容旧调用保留）：自动遍历**不点任何按钮**。若需要按钮背后的接口（含修改/删除），请用手动录制，由用户自己点、录制器照单全收',
      },
      crawlNavSelector: str(
        '可选：导航容器 CSS 选择器。不传则由录制器按「语义标签 nav/aside/[role=navigation] → 结构特征（左侧竖排短文字列表、顶部横排短文字列表）」自动识别；系统结构特殊时用它指定',
      ),
    },
    required: ['targetUrl', 'systemId'],
  },
  output: textOutput(),
  timeoutMs: FORGE_LONG_TIMEOUT_MS,
  execute: async (args, exec) => {
    const a = args as {
      targetUrl?: string
      baseUrl?: string
      systemId?: string
      autoLogin?: boolean
      username?: string
      password?: string
      autoCrawl?: boolean
      extraUrls?: string[]
      crawlMaxPages?: number
      crawlWaitLoginSec?: number
      crawlActions?: string[]
      crawlNavSelector?: string
    }
    // 与 probe 的 `baseUrl` 同义：模型刚探测完往往直接复用那个字段名，不再罚它一次失败调用
    const targetUrl = a.targetUrl ?? a.baseUrl
    const systemId = a.systemId
    if (!systemId) return { ok: false, error: '缺少 systemId：录制前必须先确定系统标识' }
    if (!targetUrl) return { ok: false, error: '缺少 targetUrl：录制要打开的入口地址' }
    if (!/^https?:\/\//i.test(targetUrl)) return { ok: false, error: `targetUrl 必须是 http/https 地址：${targetUrl}` }
    // 额外入口逐个校验，避免把非 http 字符串塞给浏览器
    const extraUrls = (a.extraUrls ?? []).filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u))
    const base = forgeBaseDir(systemId, exec)
    // 语料目录：合并模式（默认）= 一直写 corpus/，多次录制追加补覆盖；
    // 关闭合并 = 每次另起 corpus-<时间戳>/，避免上一次的业务数据混进来。
    const cfg = getForgeConfig()
    const corpusDir = cfg.mergeCorpus
      ? join(base, 'corpus')
      : join(base, `corpus-${Date.now().toString(36)}`)

    // 参数没显式给时按「设置 · 契约生成」里的开关走，聊天里只需要说"跑一遍"
    const autoLogin = a.autoLogin === true || (a.autoLogin === undefined && cfg.autoLogin)
    const autoCrawl = a.autoCrawl === true || (a.autoCrawl === undefined && cfg.autoCrawl)

    let login: { username: string; password: string; autoSubmit: true; source: string } | undefined
    if (autoLogin) {
      const resolved = await resolveLoginCredential({
        systemId,
        targetUrl,
        username: a.username,
        password: a.password,
      })
      if (!resolved.ok) {
        return { ok: false, error: resolved.error }
      }
      login = { username: resolved.username, password: resolved.password, autoSubmit: true, source: resolved.source }
    }

    return startRecording({
      targetUrl,
      systemId,
      corpusDir,
      ...(login ? { login } : {}),
      ...(autoCrawl
        ? {
            autoCrawl: true,
            extraUrls,
            ...(typeof a.crawlMaxPages === 'number' ? { crawlMaxPages: a.crawlMaxPages } : {}),
            ...(typeof a.crawlWaitLoginSec === 'number' ? { crawlWaitLoginSec: a.crawlWaitLoginSec } : {}),
            ...(Array.isArray(a.crawlActions) ? { crawlActions: a.crawlActions } : {}),
            ...(typeof a.crawlNavSelector === 'string' && a.crawlNavSelector.trim()
              ? { crawlNavSelector: a.crawlNavSelector.trim() }
              : {}),
          }
        : {}),
    })
  },
}

/**
 * 契约里的**真实入口地址**：首个 op 的 `x-origin` → `servers[0].url`（都没有返回 ''）。
 *
 * 用途：把契约归到已登记系统时的第三依据（同源）。取的是契约自己写下的地址，
 * 不是用户口头说的、也不是 URL 里猜的。
 */
export function originOfSpec(spec: Record<string, unknown>): string {
  const servers = spec.servers
  if (Array.isArray(servers)) {
    for (const s of servers) {
      if (s !== null && typeof s === 'object' && typeof (s as { url?: unknown }).url === 'string') {
        const url = (s as { url: string }).url.trim()
        if (url !== '') return url
      }
    }
  }
  const paths = spec.paths
  if (paths !== null && typeof paths === 'object') {
    for (const item of Object.values(paths as Record<string, unknown>)) {
      if (item === null || typeof item !== 'object') continue
      for (const op of Object.values(item as Record<string, unknown>)) {
        if (op === null || typeof op !== 'object') continue
        const origin = (op as { 'x-origin'?: unknown })['x-origin']
        if (typeof origin === 'string' && origin.trim() !== '') return origin.trim()
      }
    }
  }
  return ''
}

/** 把已登记系统列成一行可读清单（报错时说清"有哪些可选"，别让用户去翻设置页）。 */
export function describeSystems(rows: readonly { id: string; name: string; system_code: string; base_url: string }[]): string {
  if (rows.length === 0) return '（当前一条都没有，请先去「设置 → 业务系统」登记）'
  return rows
    .map((r) => `${r.name}｜id=${r.id}｜编码=${r.system_code || '-'}｜地址=${r.base_url || '-'}`)
    .join('；')
}

/**
 * 按 systemId → system_code → 入口地址 origin 的顺序找业务系统行，找不到返回 null。
 *
 * ★ 纯函数（不碰库），便于单测；也把「为什么不逐个试」这条口径钉在代码里：
 *   只有 id / 编码 / 同一 origin 三种**确定性**依据，没有任何"挨个尝试"的分支。
 */
export function matchBusinessSystem<T extends { id: string; system_code: string; base_url: string }>(
  rows: readonly T[],
  input: { systemId: string; targetUrl: string },
): T | null {
  const originOf = (url: string): string => {
    try {
      const u = new URL(url)
      return `${u.protocol}//${u.host}`.toLowerCase()
    } catch {
      return ''
    }
  }
  /** 站点地址的 `host-port` 形态（`http://localhost:3000` → `localhost-3000`）：
   *  录制期常把地址当成「系统标识」，这是把那种标识折回真实系统行的确定性依据。 */
  const slugOf = (url: string): string => {
    try {
      return new URL(url).host.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+$/g, '')
    } catch {
      return ''
    }
  }
  const byId = rows.find((r) => r.id === input.systemId)
  if (byId !== undefined) return byId
  const byCode = rows.find((r) => r.system_code === input.systemId)
  if (byCode !== undefined) return byCode
  const keySlug = input.systemId.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+$/g, '')
  if (keySlug !== '') {
    const bySlug = rows.filter((r) => r.base_url !== '' && slugOf(r.base_url) === keySlug)
    // 只认唯一命中：两个系统地址撞成同一个标识时宁可报歧义，也不替用户挑
    if (bySlug.length === 1) return bySlug[0] as T
  }
  const targetOrigin = originOf(input.targetUrl)
  if (targetOrigin === '') return null
  return rows.find((r) => r.base_url !== '' && originOf(r.base_url) === targetOrigin) ?? null
}

/**
 * 解析自动登录凭据：**按 systemId 精确匹配，其次按入口地址 origin 匹配行，绝不跨系统试密码**。
 *
 * 1. 显式传入 username/password（调试用）→ 直接用；
 * 2. `matchBusinessSystem` 找到业务系统行 → 用其 credential_ref 读 vault；
 * 3. 没找到 / 凭据不全 → 明确报错（要求先在设置里登记系统与账号密码）。
 */
async function resolveLoginCredential(input: {
  systemId: string
  targetUrl: string
  username?: string
  password?: string
}): Promise<{ ok: true; username: string; password: string; source: string } | { ok: false; error: string }> {
  if (typeof input.username === 'string' && input.username.trim() !== '' && typeof input.password === 'string') {
    return { ok: true, username: input.username.trim(), password: input.password, source: 'args' }
  }

  const db = getForgeDb()
  if (db === null) {
    return { ok: false, error: '业务库未接入：读不到「设置 · 业务系统」里的凭据' }
  }
  const store = new BusinessSystemStore(db)
  const row = matchBusinessSystem(await store.listSystems(), input)
  if (row === null) {
    return {
      ok: false,
      error:
        `没找到 systemId=${input.systemId} 或地址 ${input.targetUrl} 对应的业务系统。` +
        '请先在「设置 · 业务系统」登记该系统（填系统地址）并保存账号密码；不会拿别的系统的凭据去试。',
    }
  }
  const ref = row.credential_ref !== '' ? row.credential_ref : `business-system/${row.id}`
  const cred = getForgeCredential(ref)
  const username = typeof cred?.username === 'string' ? cred.username : ''
  const password = typeof cred?.password === 'string' ? cred.password : ''
  if (username === '' || password === '') {
    return {
      ok: false,
      error: `业务系统 ${row.id} 的凭据不完整（缺用户名或密码）：请在「设置 · 业务系统」的账号密码里补全`,
    }
  }
  return { ok: true, username, password, source: `business-system/${row.id}` }
}

/** ③ 停止录制：回收 sidecar 并 flush 语料，随后给一份采集质量统计。 */
const recordStopTool: ForgeToolDefinition = {
  name: 'openapi_record_stop',
  description: '停止当前录制会话，关闭浏览器并把语料完整落盘（含噪声分类计数与页面访问记录）。',
  parameters: { type: 'object', properties: {} },
  output: textOutput(),
  timeoutMs: READ_TIMEOUT_MS,
  execute: async () => {
    const stopped = await stopRecording({})
    // 停完就统计：会话可能因浏览器被关而失败，但已落盘的语料仍要给出统计（否则用户无法判断采到多少）
    const corpusDir = stopped.session?.corpusDir
    if (!corpusDir) return stopped

    const summary = await summarizeCorpus({ corpusDir })
    let savedTo: string | undefined
    if (summary.ok) {
      try {
        savedTo = join(corpusDir, 'corpus-summary.json')
        writeFileSync(savedTo, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
      } catch {
        // 统计写了失败不影响语料本身：返回值里仍有摘要
      }
    }
    return { ...stopped, corpus: summary, corpusSummaryPath: savedTo }
  },
}

/** ④ 编译：证据 → OpenAPI 3.x 初稿（含路径模板归一与 schema 归并）。 */const buildSpecTool: ForgeToolDefinition = {
  name: 'openapi_build_spec',
  description:
    '把证据编译成 OpenAPI 3.x 初稿：把抓到的具体路径归一成模板（/order/12345/detail → /order/{id}/detail），合并同类请求的 schema，并做脱敏与风险建议。产出仍是 draft，不可直接交付。',
  parameters: {
    type: 'object',
    properties: {
      systemId: str('系统标识，与录制时一致'),
      evidence: { type: 'string', enum: ['native', 'har'], description: '证据来源：原生规范 or 录制语料' },
      source: str('native 传规范地址或规范原文（JSON / YAML 均可）；har 传单个语料目录（可省略）'),
      corpusDirs: {
        type: 'array',
        items: { type: 'string' },
        description: 'har 可选：要合并的语料目录列表（多次录制补覆盖时用，给了就忽略 source）',
      },
    },
    required: ['systemId', 'evidence'],
  },
  output: textOutput(),
  timeoutMs: FORGE_LONG_TIMEOUT_MS,
  execute: async (args, exec) => {
    const a = args as { systemId: string; evidence: 'native' | 'har'; source?: string; corpusDirs?: string[] }
    const base = forgeBaseDir(a.systemId, exec)

    let compiled
    let sourceText = ''
    let corpusDirs: string[] = []
    if (a.evidence === 'native') {
      if (!a.source) {
        return { ok: false, error: 'native 分支需要 source：规范地址，或规范原文（JSON / YAML）' }
      }
      // 地址 → 取回原文后再编译；已是规范文本则直接编译
      if (/^https?:\/\//i.test(a.source)) {
        const fetched = await fetchSpecText(a.source)
        if (!fetched.ok || fetched.text === undefined) {
          return { ok: false, error: fetched.error ?? '取规范失败' }
        }
        sourceText = fetched.text
      } else {
        sourceText = a.source
      }
      compiled = await compile({ kind: 'native', systemId: a.systemId, source: sourceText })
    } else {
      corpusDirs = (a.corpusDirs ?? []).filter((s) => typeof s === 'string' && s.length > 0)
      if (corpusDirs.length === 0) corpusDirs = [a.source ?? join(base, 'corpus')]
      compiled = await compile({ kind: 'har', systemId: a.systemId, source: corpusDirs })
    }

    if (!compiled.ok || !compiled.spec) {
      return { ok: false, error: compiled.error, warnings: compiled.warnings }
    }

    const normalized = await normalize({ spec: compiled.spec, evidence: a.evidence })
    if (!normalized.ok || !normalized.spec) {
      return { ok: false, error: normalized.error, warnings: compiled.warnings }
    }

    // LLM 增强：规则先行（永远有工具名），LLM 可用时再改写；编造字段在这里被白名单丢弃。
    // llmEnhance=false → 显式传 null，跳过模型只走规则（模型慢/贵/不可信时的开关）。
    const cfg = getForgeConfig()
    const enhanced = await enhance({ spec: normalized.spec, llm: cfg.llmEnhance ? undefined : null })

    const spec = enhanced.spec
    const endpoints = countOperations(spec)
    const payload = {
      systemId: a.systemId,
      evidence: a.evidence,
      builtAt: new Date().toISOString(),
      spec,
      /** native 时留原文，供 corpusHash 使用 */
      sourceText,
      /** har 时记录本次合并了哪些语料目录（write_contract 按它拼 corpusHash） */
      corpusDirs,
      endpoints,
      stats: compiled.stats,
      warnings: [...compiled.warnings, ...normalized.changes],
      risk: normalized.risk,
      enhance: {
        mode: enhanced.mode,
        applied: enhanced.applied.length,
        rejected: enhanced.rejected.slice(0, 50),
        error: enhanced.error,
      },
    }

    mkdirSync(base, { recursive: true })
    writeFileSync(join(base, 'build.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')

    return {
      ok: true,
      systemId: a.systemId,
      endpoints,
      stats: compiled.stats,
      risk: normalized.risk,
      warnings: payload.warnings,
      enhanceMode: enhanced.mode,
      enhanceRejected: enhanced.rejected.length,
      savedTo: join(base, 'build.json'),
    }
  },
}

/** ⑤ 覆盖报告：诚实交付的关键，缺它不得出契约。 */
const coverageTool: ForgeToolDefinition = {
  name: 'openapi_coverage_report',
  description:
    '输出覆盖报告（**必跑**）：契约 endpoint 数、可达/已访问页面、以及「有入口但没观测到请求」的缺口清单。native 来源没有语料时按「实现可用性未验证」口径出报告（页面数不可测、不给覆盖率百分比），不会因为缺语料而拒绝出报告。',
  parameters: {
    type: 'object',
    properties: {
      systemId: str('系统标识'),
      endpointCount: { type: 'number', description: '可选：契约里已有 endpoint 数，用于对账' },
      corpusDirs: {
        type: 'array',
        items: { type: 'string' },
        description: '可选：要一起统计的语料目录列表（多次录制补覆盖时用）；省略则沿用 build_spec 记录的目录',
      },
    },
    required: ['systemId'],
  },
  output: textOutput(),
  timeoutMs: READ_TIMEOUT_MS,
  execute: async (args, exec) => {
    const a = args as { systemId: string; endpointCount?: number; corpusDirs?: string[] }
    const base = forgeBaseDir(a.systemId, exec)
    let endpointCount = a.endpointCount ?? 0
    let corpusDirs = (a.corpusDirs ?? []).filter((d) => typeof d === 'string' && d.length > 0)
    let evidence: 'native' | 'har' | undefined
    if (!endpointCount || corpusDirs.length === 0 || evidence === undefined) {
      try {
        const build = JSON.parse(readFileSync(join(base, 'build.json'), 'utf8')) as {
          endpoints?: number
          corpusDirs?: string[]
          evidence?: 'native' | 'har'
        }
        if (!endpointCount) endpointCount = Number(build.endpoints ?? 0)
        if (corpusDirs.length === 0 && Array.isArray(build.corpusDirs)) {
          corpusDirs = build.corpusDirs.filter((d) => typeof d === 'string' && d.length > 0)
        }
        if (build.evidence === 'native' || build.evidence === 'har') evidence = build.evidence
      } catch {
        // 没有编译产物时按单目录 + 0 对账，不阻断覆盖报告
      }
    }
    return buildCoverageReport({
      systemId: a.systemId,
      corpusDir: corpusDirs[0] ?? join(base, 'corpus'),
      ...(corpusDirs.length > 0 ? { corpusDirs } : {}),
      ...(evidence !== undefined ? { evidence } : {}),
      endpointCount,
    })
  },
}

/** ⑥ 落盘 draft + 指纹：只写 draft，绝不写 approved（审核是人工动作）。 */
const writeContractTool: ForgeToolDefinition = {
  name: 'openapi_write_contract',
  description:
    '把编译后的契约写成 contract/draft.json 与 contract-manifest.json（含 specHash、corpusHash、风险分布、覆盖摘要）。只写 draft，approve 必须由人工完成。draft.json 是**唯一**契约文件：连接器、设置页导入、commit 都读它，不再另写 YAML。写盘成功后自动把这份 draft 登记到业务系统表（dasep_business_system_openapi，status=draft），系统接入页即可看到「所属系统 + 模块 + 状态」。' +
    '【禁止手工搬运】工作区目录名（如 localhost-3000）只是 key，系统归属由本工具与 openapi_import_contract 内部解析；不要用 read+write 把 draft.json 复制/重写到别的目录，也不要 shell 搬 contract/ —— 需要物理副本时才用 pwsh Copy-Item。',
  parameters: {
    type: 'object',
    properties: {
      systemId: str('系统标识（决定工作区目录；也可以直接填已登记系统的 id 或 system_code，例如 sys-mwin3zks-27t / yx-mes —— 系统归属按 id → 编码 → 站点地址同源 → 站点地址的 host-port 标识自动归一）'),
      systemName: str('可选：系统中文名，写入契约 info.title'),
      moduleScope: str('可选：模块作用域（分模块多次生成时用，如 auth / crm；缺省 = default）'),
    },
    required: ['systemId'],
  },
  output: textOutput(),
  timeoutMs: READ_TIMEOUT_MS,
  execute: async (args, exec) => {
    const a = args as { systemId: string; systemName?: string; moduleScope?: string }
    const base = forgeBaseDir(a.systemId, exec)
    const buildPath = join(base, 'build.json')
    if (!existsSync(buildPath)) {
      return { ok: false, error: '系统「' + a.systemId + '」还没有编译好的契约：请先做接口录制并编译（再导出契约）' }
    }

    let build: { spec: Record<string, unknown>; evidence: 'native' | 'har'; sourceText?: string; corpusDirs?: string[] }
    try {
      build = JSON.parse(readFileSync(buildPath, 'utf8')) as typeof build
    } catch (err) {
      return { ok: false, error: `build.json 损坏：${err instanceof Error ? err.message : String(err)}` }
    }

    // 语料文本：har 读录制语料（可能是多个目录合并而来）；native 用规范原文；都没有时退成空串。
    let corpusText = ''
    if (build.evidence === 'har') {
      const dirs = (build.corpusDirs ?? []).length > 0 ? (build.corpusDirs as string[]) : [join(base, 'corpus')]
      const parts: string[] = []
      for (const dir of dirs) {
        try {
          parts.push(readFileSync(join(dir, 'exchanges.ndjson'), 'utf8'))
        } catch {
          // 单个目录缺失不影响其余（合并模式下的旧目录可能已被清理）
        }
      }
      corpusText = parts.join('\n')
    }
    if (!corpusText) corpusText = build.sourceText ?? ''

    let coverage: { ratio: number; gaps: number; mode?: 'corpus' | 'native' } | undefined
    try {
      const cov = JSON.parse(readFileSync(join(base, 'coverage.json'), 'utf8')) as {
        ratio?: number
        gaps?: unknown[]
        mode?: 'corpus' | 'native'
      }
      coverage = {
        ratio: Number(cov.ratio ?? 0),
        gaps: Array.isArray(cov.gaps) ? cov.gaps.length : 0,
        // 口径要带进 manifest：native 的 ratio=0 不是「零覆盖」，是「不可测」，
        // 下游若把 0 当成覆盖率会误判。
        ...(cov.mode === 'native' || cov.mode === 'corpus' ? { mode: cov.mode } : {}),
      }
    } catch {
      // 没跑覆盖报告就落盘：manifest 里如实写 0（交付时由 SKILL 拦）
    }

    const result = await writeDraft({
      systemId: a.systemId,
      systemName: a.systemName,
      spec: build.spec,
      evidence: build.evidence,
      corpusText,
      coverage,
      ...(exec !== undefined ? { exec } : {}),
    })
    if (!result.ok || !result.manifest) return result

    // ★ P1 挂接点：draft 落盘成功 → 自动登记到 dasep_business_system_openapi（status=draft）。
    //   系统归属解析：id 精确 → system_code → **契约里真实的入口 origin 与已登记系统 base_url 同源**
    //   （`matchBusinessSystem` 的三种确定性依据，无"挨个试"分支）。
    //   ★ 2026-11-18：第三条以前没接上，导致「系统标识」被按 URL 捏成 `localhost-3000` 时
    //     契约落盘却登记不上，导入时还得回头找系统。现在同源唯一命中就自动归到真实系统行。
    //   三条都不中则跳过登记（不替用户凭空造系统行），并在结果里如实说明。
    const moduleScope = (a.moduleScope ?? '').trim()
    const db = getForgeDb()
    if (db !== null) {
      try {
        const store = new BusinessSystemStore(db)
        const rows = await store.listSystems()
        const specOrigin = originOfSpec(build.spec)
        const hit = matchBusinessSystem(rows, { systemId: a.systemId, targetUrl: specOrigin })
        if (hit !== null) {
          await store.recordDraftOpenApi({
            systemId: hit.id,
            moduleScope,
            version: result.manifest.version,
            draftPath: result.dir !== undefined ? join(result.dir, 'draft.json') : '',
            specHash: result.manifest.specHash,
            endpoints: countOperations(build.spec),
            coverageRatio: coverage?.ratio ?? 0,
            coverageGaps: coverage?.gaps ?? 0,
          })
          const folded = hit.id !== a.systemId && hit.system_code !== a.systemId
          return {
            ...result,
            recorded: true,
            recordedSystemId: hit.id,
            moduleScope,
            ...(folded
              ? {
                  recordNote: `标识「${a.systemId}」不对应已登记系统，已按契约入口地址 ${specOrigin} 同源归到系统「${hit.name}」（${hit.id} / 编码 ${hit.system_code}）`,
                }
              : {}),
          }
        }
        return {
          ...result,
          recorded: false,
          recordNote:
            `没找到标识为「${a.systemId}」、也没有 entry ${specOrigin || '(契约无 servers/origin)'} 同源的业务系统，契约未登记到系统上。` +
            `已登记的系统：${describeSystems(rows)}`,
        }
      } catch (err) {
        // 登记失败不吞契约本身：draft 已落盘，仅提示
        return {
          ...result,
          recorded: false,
          recordNote: `draft 已落盘但登记业务系统表失败：${err instanceof Error ? err.message : String(err)}`,
        }
      }
    }
    return { ...result, recorded: false, recordNote: '业务库未注入（模块 backend 未完成 apply），draft 未登记' }
  },
}

/**
 * ⑦ 导入契约（draft → committed）：让刚生成的契约**真的生效**。
 *
 * ★ 2026-11-18 用户要求：「生成完别让我回设置页点导入」。
 *   与设置页「提交」按钮共用 `contract-commit.ts#commitDraftContract`，
 *   合并策略 / 归档 / 取最新口径完全一致，不存在第二条实现。
 */
const importContractTool: ForgeToolDefinition = {
  name: 'openapi_import_contract',
  description:
    '把刚生成的契约导入为**正式生效**的契约（等价于设置页「系统接入 → 契约 → 提交」）：' +
    '读工作区 contract/draft.json，与该系统已有的正式契约合并成一份 ' +
    '`~/.dasep/openapi-forge/contracts/<系统>/contract.json`，台账里置 committed，' +
    '并把该系统其它「已提交」行退成 superseded（多条只认最新）。' +
    '只在用户明确表示要导入/生效时调用；执行前应先用一句话说明「会写入正式契约文件」。' +
    '**不需要也不许手工复制 draft.json**：传 systemId + forgeSystemId 即可，本工具会自动在工作区各 forge 目录按契约 origin 找到 draft 并补登记（这一步就是「迁移」）。' +
    '系统归属只认四种确定性依据：id 精确 → system_code 精确 → 站点地址同源（`baseUrl`）→ 站点地址的 host-port 标识（如 `localhost-3000`）；' +
    '四条都不中就把已登记系统列出来让用户指认，绝不自己造系统行、绝不逐个试。' +
    '找不到 draft 时会尝试把工作区里已生成但没登记上的 draft 补登记再提交。',
  parameters: {
    type: 'object',
    properties: {
      systemId: str('业务系统 id 或 system_code（如 sys-mwin3zks-27t / yx-mes）；不确定时可留空并给 baseUrl'),
      baseUrl: str('该系统的入口地址（如 http://localhost:3000）；systemId 对不上时按同源唯一命中定系统'),
      forgeSystemId: str('录制/编译时用的 forge 标识（如 localhost-3000）；用它找工作区里的 draft 目录'),
      moduleScope: str('可选：只提交某个模块作用域的 draft（缺省 = 取最新一条 draft）'),
    },
  },
  output: textOutput(),
  timeoutMs: READ_TIMEOUT_MS,
  execute: async (args, exec) => {
    const a = args as { systemId?: string; baseUrl?: string; forgeSystemId?: string; moduleScope?: string }
    const db = getForgeDb()
    if (db === null) return { ok: false, error: '业务库未注入（模块 backend 未完成 apply），无法导入契约' }
    const store = new BusinessSystemStore(db)
    const key = (a.systemId ?? '').trim()
    const baseUrl = (a.baseUrl ?? '').trim()
    if (key === '' && baseUrl === '') return { ok: false, error: '需要 systemId（id 或编码）或 baseUrl 之一才能确定系统' }

    const rows = await store.listSystems()
    let row = matchBusinessSystem(rows, { systemId: key, targetUrl: baseUrl })
    if (row === null && key !== '') {
      // 兼容：key 可能是录制期的 forge 标识（localhost-3000），按工作区 draft 的契约 origin 再试一次
      const specOrigin = originFromWorkspaceDraft(exec, [key, a.forgeSystemId])
      if (specOrigin !== '') row = matchBusinessSystem(rows, { systemId: '', targetUrl: specOrigin })
    }
    if (row === null) {
      return {
        ok: false,
        error:
          `按「${key || '(空)'}」${baseUrl ? ` / ${baseUrl}` : ''} 都对不上已登记的业务系统。` +
          `已登记的系统：${describeSystems(rows)}。请告诉我要用哪一套（id 或编码即可），我不会猜。`,
      }
    }

    const scopeOk = (r: { module_scope: string }): boolean => a.moduleScope === undefined || r.module_scope === a.moduleScope
    let drafts = (await store.listOpenApi(row.id)).filter((r) => r.status === 'draft' && scopeOk(r))
    let note: string | undefined
    if (drafts.length === 0) {
      // 生成过但没登记上的情况（systemId 是 URL 派生值时代）：把工作区的 draft 补登记一条再提交
      const adopted = await adoptWorkspaceDraft({ store, row, exec, keys: [key, a.forgeSystemId], moduleScope: a.moduleScope })
      if (adopted === null) {
        return {
          ok: false,
          error: `系统「${row.name}」没有可导入的 draft 契约，也没在工作区找到可补登记的 draft：请先重新生成契约（openapi_write_contract），再导入`,
        }
      }
      drafts = await store.listOpenApi(row.id).then((rs) => rs.filter((r) => r.status === 'draft' && scopeOk(r)))
      note = `工作区里的 draft 之前没登记到系统上（录制标识与系统编码不一致），已按契约地址归到「${row.name}」并补登记`
      if (drafts.length === 0) return { ok: false, error: '补登记 draft 后仍读不到 draft 行，请检查数据库写入' }
    }
    // listOpenApi 按 updated_at DESC：第一条就是最新草稿（用户口径：多条只认最新）
    const draft = drafts[0]
    try {
      const result = await commitDraftContract(store, draft.id)
      return {
        ok: true,
        systemId: row.id,
        systemName: row.name,
        contractId: draft.id,
        version: result.version,
        specHash: result.specHash,
        committedPath: result.committedPath,
        // 软提示（不阻断）：如"提交/申请类端点没标 x-risk-level，你配的 match.risk 规则不会命中"
        warnings: result.warnings,
        ...(note !== undefined ? { note } : {}),
        ...result.merged,
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  },
}

/** 从工作区某个 forge 目录里的 draft.json 取契约 origin（找不到返回 ''）。 */
function originFromWorkspaceDraft(exec: ForgeToolExec | undefined, keys: (string | undefined)[], forgeSystemId?: string): string {
  for (const k of [...keys, forgeSystemId]) {
    const key = (k ?? '').trim()
    if (key === '') continue
    try {
      const parsed = JSON.parse(readFileSync(join(forgeContractDir(key, exec), 'draft.json'), 'utf8')) as Record<string, unknown>
      const origin = originOfSpec(parsed)
      if (origin !== '') return origin
    } catch {
      // 该 key 下没有 draft：继续试下一个确定性候选
    }
  }
  return ''
}

/**
 * 把工作区里已生成、但没登记到业务系统表上的 draft **补登记**一条。
 * 返回登记结果（找不到 draft.json 或 manifest 时返回 null）。
 */
async function adoptWorkspaceDraft(input: {
  store: BusinessSystemStore
  row: { id: string; system_code: string }
  exec: ForgeToolExec | undefined
  keys: (string | undefined)[]
  moduleScope?: string
}): Promise<string | null> {
  const candidates = [...input.keys, input.row.id, input.row.system_code]
    .map((k) => (k ?? '').trim())
    .filter((k) => k !== '')
  for (const key of new Set(candidates)) {
    const dir = forgeContractDir(key, input.exec)
    const draftPath = join(dir, 'draft.json')
    if (!existsSync(draftPath)) continue
    try {
      const spec = JSON.parse(readFileSync(draftPath, 'utf8')) as Record<string, unknown>
      const manifest = readManifest(dir)
      await input.store.recordDraftOpenApi({
        systemId: input.row.id,
        moduleScope: (input.moduleScope ?? '').trim(),
        version: (manifest?.version ?? '').trim() || 'v1',
        draftPath,
        specHash: (manifest?.specHash ?? '').trim(),
        endpoints: countOperations(spec),
        coverageRatio: manifest?.coverage?.ratio ?? 0,
        coverageGaps: manifest?.coverage?.gaps ?? 0,
      })
      return key
    } catch {
      // 该候选目录读不出来：继续下一个候选
    }
  }
  return null
}

/** 契约生产端 6 个工具（顺序稳定，供注册与文档对照）。 */
export function forgeTools(): ForgeToolDefinition[] {
  return [probeTool, recordStartTool, recordStopTool, buildSpecTool, coverageTool, writeContractTool, importContractTool]
}

/**
 * 本技能对外暴露的**全部**工具 = 契约生产 7 + 连接器管理 4。
 *
 * ★ 装配口径（用户明确要求）：技能被使用时这批工具必须**一起上**，
 *   少一个就一个都不上（校验在 `register.ts`）。所以这里只有一个入口，
 *   不允许调用方自行挑一半 —— 之前「只装配 forgeTools() 的 6 个」就是这种漏配。
 */
export function forgeAllTools(): ForgeToolDefinition[] {
  return [...forgeTools(), ...forgeConnectorTools()]
}

/** 工具分组（按能力阶段；供前端菜单 / 审计按阶段列出）。 */
export const forgeToolGroups: Record<string, ForgeToolDefinition[]> = {
  probe: [probeTool],
  record: [recordStartTool, recordStopTool],
  build: [buildSpecTool, writeContractTool, importContractTool],
  coverage: [coverageTool],
  connector: forgeConnectorTools(),
}

export type { ForgeToolDefinition } from './types.ts'

