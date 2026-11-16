/**
 * 覆盖度计算与缺口报告。
 *
 * ★ 这是本能力的**诚实边界所在**：没有任何工具能生成「整个系统的 API」。
 *   没有被任何页面触发的接口，抓包永远观测不到。
 *   所以产物必须自带覆盖报告，否则交付即失信（见文档 §12.5）。
 *
 * 三个数字必须分开算，混在一起就对不上账：
 *   可达页面（导航/菜单/sitemap/页面内链接枚举） ⊇ 已访问页面 ⊇ 有请求命中的页面
 *
 * ★ 零外部依赖：只用 node:fs / node:path。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getForgeConfig } from './config.ts'
import type { CoverageReport, ForgeToolExec } from './types.ts'

/** 覆盖基线来源（按可信度排序）。 */
export const BASELINE_SOURCES = ['sitemap', 'nav-menu', 'in-app-links', 'user-marked'] as const

/** 页面行（pages.ndjson）：一次导航一条。 */
interface PageRow {
  url?: string
  ts?: number
  /** 该页面里发现的可导航链接（可达基线的来源）。 */
  links?: string[]
}

/** 请求行（exchanges.ndjson）：只取归属需要的字段。 */
interface ExchangeRow {
  url?: string
  method?: string
  ts?: number
  page?: string
}

/** 请求归属到页面的时间窗：页面跳转后 N 毫秒内的请求算该页面触发。 */
const ATTRIBUTION_WINDOW_MS = 60_000

function resolveWindow(input: { attributionWindowMs?: number }): number {
  const n = Number(input.attributionWindowMs ?? getForgeConfig().attributionWindowMs)
  return Number.isFinite(n) && n > 0 ? n : ATTRIBUTION_WINDOW_MS
}

function toPath(urlOrPath: string): string {
  try {
    return new URL(urlOrPath, 'http://placeholder.local').pathname.replace(/\/+$/, '') || '/'
  } catch {
    return urlOrPath.split('?')[0].replace(/\/+$/, '') || '/'
  }
}

function readNdjson<T>(file: string): T[] {
  if (!existsSync(file)) return []
  const out: T[] = []
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try {
      out.push(JSON.parse(t) as T)
    } catch {
      // 录制中断时的半截行：跳过
    }
  }
  return out
}

function artifactDirOf(corpusDir: string): string {
  // `corpus` 与「不合并语料」时的 `corpus-<ts>` 都视作语料目录 → 报告落到系统目录（与契约同级）
  return /[\\/]corpus(-[^\\/]+)?$/.test(corpusDir) ? dirname(corpusDir) : corpusDir
}

/**
 * 生成覆盖报告，并把机器可读（coverage.json）与人可读（coverage-report.md）落到契约目录。
 *
 * gaps 的判定：**访问过但窗口内零接口请求**的页面。这是最可信的缺口信号——
 * 页面点开了却没产生请求，要么是纯展示页，要么是关键按钮没点到。
 *
 * 归属窗口可配（设置 · 契约生成 · 归属窗口）：慢系统"点完等半分钟才发请求"很常见，
 * 窗口给小了，真实请求会被算成缺口 —— 缺口表就成了噪声。
 */
export async function buildCoverageReport(input: {
  systemId: string
  corpusDir: string
  /** 契约里实际存在的 endpoint 数量，用于对账。 */
  endpointCount: number
  /** 归属窗口（毫秒）；缺省取配置。 */
  attributionWindowMs?: number
  /**
   * 可选：要一起统计的多个语料目录（多次录制补覆盖时用）。
   * 给了就忽略 `corpusDir` 的单一语义，按目录顺序合并页面与请求；缺目录只跳过不报错。
   */
  corpusDirs?: string[]
  /**
   * 证据来源。`native` = 契约来自系统自带的规范（没有语料）→ **不按缺口口径出报告**，
   * 而是出「实现可用性未验证」口径的报告。
   */
  evidence?: 'native' | 'har'
  exec?: ForgeToolExec
}): Promise<CoverageReport> {
  const dirs = (input.corpusDirs ?? []).filter((d) => typeof d === 'string' && d.length > 0)
  const corpusDirs = dirs.length > 0 ? dirs : [input.corpusDir]

  const anyCorpus = corpusDirs.some(
    (dir) => existsSync(join(dir, 'pages.ndjson')) || existsSync(join(dir, 'exchanges.ndjson')),
  )
  if (!anyCorpus) {
    // native：规范在、语料不在。照实出报告（页面数不可测 + 实现可用性未验证），
    // 而不是 ok:false —— 后者会把「六步流程第 5 步必须跑」卡死，逼模型跳过诚实的交代。
    if (input.evidence === 'native') return writeNativeReport(input)
    return {
      ok: false,
      reachablePages: 0,
      visitedPages: 0,
      endpoints: input.endpointCount,
      gaps: [],
      ratio: 0,
      mode: 'corpus',
      error: `语料不存在：${corpusDirs.join(' / ')}（har 来源必须先录制才有覆盖报告）`,
    }
  }

  const pages: PageRow[] = []
  const exchanges: ExchangeRow[] = []
  for (const dir of corpusDirs) {
    pages.push(...readNdjson<PageRow>(join(dir, 'pages.ndjson')))
    exchanges.push(...readNdjson<ExchangeRow>(join(dir, 'exchanges.ndjson')))
  }
  const windowMs = resolveWindow(input)

  // 已访问：pages.ndjson 里出现的页面（去 query / hash）
  const visited = new Set<string>()
  // 可达：已访问 ∪ 页面内发现的链接
  const reachable = new Set<string>()
  const firstVisitTs = new Map<string, number>()

  for (const p of pages) {
    if (!p.url) continue
    const path = toPath(p.url)
    visited.add(path)
    reachable.add(path)
    if (typeof p.ts === 'number' && !firstVisitTs.has(path)) firstVisitTs.set(path, p.ts)
    for (const link of p.links ?? []) {
      const lp = toPath(link)
      if (lp) reachable.add(lp)
    }
  }

  // 命中：每个页面窗口内的请求条数
  const hits = new Map<string, number>()
  const orderedVisits = [...firstVisitTs.entries()].sort((a, b) => a[1] - b[1])
  for (const ex of exchanges) {
    if (!ex.url) continue
    let page: string | undefined
    if (ex.page) {
      page = toPath(ex.page)
    } else if (typeof ex.ts === 'number') {
      // 无显式归属时：取该时刻之前最近一次访问的页面（窗口内才算）
      let best: string | undefined
      for (const [p, ts] of orderedVisits) {
        if (ts <= ex.ts) best = p
        else break
      }
      if (best) {
        const delta = ex.ts - (firstVisitTs.get(best) ?? ex.ts)
        if (delta <= windowMs) page = best
      }
    }
    if (page) hits.set(page, (hits.get(page) ?? 0) + 1)
  }

  // gaps：访问过但零请求
  const gaps: Array<{ page: string; hint: string }> = []
  for (const page of visited) {
    if ((hits.get(page) ?? 0) === 0) {
      gaps.push({ page, hint: '页面已打开但没有产生接口请求：确认关键按钮/表单是否点过，或该页为纯静态展示' })
    }
  }

  const reachablePages = reachable.size
  const visitedPages = visited.size
  const ratio = coverageRatio(visitedPages, reachablePages)

  const report: CoverageReport = {
    ok: true,
    mode: 'corpus',
    reachablePages,
    visitedPages,
    endpoints: input.endpointCount,
    gaps,
    ratio,
  }

  const dir = artifactDirOf(input.corpusDir)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'coverage.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    writeFileSync(join(dir, 'coverage-report.md'), renderMarkdown(input.systemId, report, reachable, visited, hits), 'utf8')
  } catch (err) {
    report.error = `写覆盖报告失败：${err instanceof Error ? err.message : String(err)}`
  }

  return report
}

/**
 * native 口径的覆盖报告：**没有语料**，所以页面可达/访问不可测。
 *
 * 它照样要落盘（coverage.json + coverage-report.md），因为交付时必须有一份
 * 「说清这份契约证明了什么、没证明什么」的东西 —— 这正是 SKILL.md 第 5 步的意图。
 * 与 corpus 口径的区别只有一条：缺口不是「页面没点到」，而是「实现可用性没验证」。
 */
function writeNativeReport(input: {
  systemId: string
  corpusDir: string
  endpointCount: number
}): CoverageReport {
  const dir = artifactDirOf(input.corpusDir)
  const report: CoverageReport = {
    ok: true,
    mode: 'native',
    reachablePages: 0,
    visitedPages: 0,
    endpoints: input.endpointCount,
    ratio: 0,
    gaps: [
      {
        page: '(整份契约)',
        hint: `native 来源、无抓包语料：这 ${input.endpointCount} 个 endpoint 只证明「规范里声明了」，没证明「实现可用」。要验证可用性，补一次录制或在连接器上逐条试调。`,
      },
    ],
    notes: [
      '本契约由系统自带规范编译，未经过真实流量验证。',
      '页面可达/访问数不可测（无录制语料），因此不给出覆盖率百分比。',
      '交付时必须说明：覆盖的是规范声明的部分，不是「实现已可用」的部分。',
    ],
  }
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'coverage.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    writeFileSync(join(dir, 'coverage-report.md'), renderNativeMarkdown(input.systemId, report), 'utf8')
  } catch (err) {
    report.error = `写覆盖报告失败：${err instanceof Error ? err.message : String(err)}`
  }
  return report
}

function renderNativeMarkdown(systemId: string, report: CoverageReport): string {
  return [
    `# 覆盖报告 · ${systemId}（native 口径）`,
    '',
    '> 证据来自系统自带的 OpenAPI 规范，**没有抓包语料**。所以这份报告不能回答「哪些页面走过了」，',
    '> 只能回答「规范里声明了什么、这些声明有没有被验证过」。',
    '',
    '## 总量',
    '',
    '| 指标 | 数值 |',
    '|---|---|',
    `| 契约 endpoint 数 | ${report.endpoints} |`,
    '| 导航可达页面 | 不可测（无录制语料） |',
    '| 实际访问页面 | 不可测（无录制语料） |',
    '| 覆盖率（访问/可达） | 不适用 |',
    `| 缺口条目 | ${report.gaps.length} |`,
    '',
    '## 缺口',
    '',
    '| 范围 | 说明 |',
    '|---|---|',
    ...report.gaps.map((g) => `| \`${g.page}\` | ${g.hint} |`),
    '',
    '## 交付时必须说清',
    '',
    ...(report.notes ?? []).map((n) => `- ${n}`),
    '',
  ].join('\n')
}

function renderMarkdown(
  systemId: string,
  report: CoverageReport,
  reachable: Set<string>,
  visited: Set<string>,
  hits: Map<string, number>,
): string {
  const pct = (report.ratio * 100).toFixed(1)
  const lines: string[] = [
    `# 覆盖报告 · ${systemId}`,
    '',
    '> 本报告说明「这份契约覆盖了什么、没覆盖什么」。没有被任何页面触发的接口，抓包永远观测不到。',
    '',
    '## 总量',
    '',
    '| 指标 | 数值 |',
    '|---|---|',
    `| 导航可达页面 | ${report.reachablePages} |`,
    `| 实际访问页面 | ${report.visitedPages} |`,
    `| 覆盖率（访问/可达） | ${pct}% |`,
    `| 契约 endpoint 数 | ${report.endpoints} |`,
    `| 缺口页面数 | ${report.gaps.length} |`,
    '',
  ]

  if (report.gaps.length) {
    lines.push('## 缺口（访问过但零接口请求）', '', '| 页面 | 建议 |', '|---|---|')
    for (const g of report.gaps.slice(0, 100)) lines.push(`| \`${g.page}\` | ${g.hint} |`)
    lines.push('')
  } else {
    lines.push('## 缺口', '', '无。所有访问过的页面均产生了接口请求。', '')
  }

  const notVisited = [...reachable].filter((p) => !visited.has(p))
  if (notVisited.length) {
    lines.push('## 可达但未访问（覆盖的下一批目标）', '', '| 页面 |', '|---|')
    for (const p of notVisited.slice(0, 100)) lines.push(`| \`${p}\` |`)
    lines.push('')
  }

  const hitRows = [...hits.entries()].sort((a, b) => b[1] - a[1])
  if (hitRows.length) {
    lines.push('## 每页请求数', '', '| 页面 | 请求数 |', '|---|---|')
    for (const [p, n] of hitRows.slice(0, 100)) lines.push(`| \`${p}\` | ${n} |`)
    lines.push('')
  }

  return lines.join('\n')
}

/** 覆盖率 = 已访问 / 可达；可达为 0 时返回 0 而不是 NaN（前端直接渲染）。 */
export function coverageRatio(visited: number, reachable: number): number {
  if (!Number.isFinite(visited) || !Number.isFinite(reachable) || reachable <= 0) return 0
  return Math.min(1, Math.max(0, visited / reachable))
}
