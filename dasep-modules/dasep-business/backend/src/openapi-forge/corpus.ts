/**
 * 语料统计与去噪（evidence.kind = 'har'）。
 *
 * ★ 核心原则：**噪声只降级，不丢弃证据**。
 * 每条被丢弃的请求都要归类计数（static / poll / heartbeat / beacon / duplicate），
 * 否则「接口少了」永远无法归因 —— 是页面没走到，还是被去噪规则误杀。
 *
 * ★ 这里只统计，不改语料文件：落盘的是原始证据，去噪发生在编译期（compile.ts）。
 *   本文件的计数用于两处：`record_stop` 结束时给用户看一眼采集质量；
 *   编译时把 dropped 写进 `x-coverage`，让「少了的接口」有归因依据。
 *
 * ★ 零外部依赖：只用 node:fs / node:path。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CorpusStats, ForgeToolExec } from './types.ts'

/** 噪声类型 → 判定依据（可配置，禁止硬编码在函数体里）。 */
export const NOISE_RULES = {
  /** 静态资源：按扩展名 + content-type。 */
  static: /\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|map)(\?|$)/i,
  /**
   * 前端框架自用通道（不是业务接口）：
   * - Next.js 开发覆盖层 `__nextjs_original-stack-frames`、`_next/webpack-hmr`
   * - Webpack / Vite 的 `hot-update`、`@vite/client`、`sockjs-node`、`@react-refresh`
   *
   * ★ 2026-11-19 用户实报：这类流量占了语料的大头，`kept` 被噪声挤压、覆盖率失真；
   *   以前只有当扩展名是 `.js` 时才被 static 命中，带查询串的 `__nextjs…` 反而漏了下来。
   */
  framework: /(__nextjs|_next\/webpack|webpack-hmr|hot-update\.(json|js)|sockjs-node|@vite|vite\/client|@react-refresh)/i,
  /** 埋点 / 上报：路径关键词。 */
  beacon: /(beacon|collect|track|analytics|telemetry|monitor)/i,
  /** 心跳：同一 path 在窗口内出现次数超阈值且响应体极小。 */
  heartbeat: { pathPattern: /(ping|heartbeat|keepalive|health)/i, maxBodyBytes: 512 },
  /** 轮询：同 path + 同 body 在窗口内重复 ≥ N 次。 */
  poll: { repeatThreshold: 3 },
} as const

/** 语料目录结构（相对 corpusDir）。 */
export const CORPUS_LAYOUT = {
  /** 原始请求响应：一行一条 NDJSON，便于流式读与截断恢复。 */
  exchanges: 'exchanges.ndjson',
  /** 页面访问记录（覆盖报告的分母）。 */
  pages: 'pages.ndjson',
  /** 用户标记的「重要流程」，录制结束前由用户显式标注。 */
  flows: 'flows.json',
} as const

interface ExchangeRow {
  method?: string
  url?: string
  status?: number
  requestBody?: unknown
  responseBody?: unknown
  page?: string
  ts?: number
}

interface PageRow {
  url?: string
  ts?: number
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
      // 半截行（录制中断）忽略：语料是流式写的，末行残缺是常态
    }
  }
  return out
}

/** URL → host（跨域流量要单独确认，可能是第三方 SDK）。 */
function hostOf(url: string): string {
  const m = /^[a-z]+:\/\/([^/?#]+)/i.exec(url)
  if (m) return m[1].toLowerCase()
  if (url.startsWith('/')) return '(same-origin)'
  return ''
}

/**
 * URL → 形状键：把疑似主键的段归一，用来判「同一条接口」。
 * 与 compile.ts 的模板化同源思路（此处只求稳定，不求最优）。
 */
function shapeOf(url: string): string {
  let path = url
  try {
    const u = new URL(url, 'http://local')
    path = u.pathname
  } catch {
    path = url.split(/[?#]/)[0] ?? url
  }
  return path
    .split('/')
    .map((seg) => (/^\d+$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f-]{20,}$/i.test(seg) ? '{}' : seg))
    .join('/')
}

/** body 的形状指纹：只取「字段集合 + 类型」，不拿值做键（值里有主键，会把同请求判成不同）。 */
function bodyShape(body: unknown, depth = 0): string {
  if (depth > 4) return '…'
  if (body === null) return 'null'
  if (Array.isArray(body)) return `[${bodyShape(body[0], depth + 1)}]`
  if (typeof body === 'object') {
    const entries = Object.entries(body as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}:${bodyShape(v, depth + 1)}`)
    return `{${entries.join(',')}}`
  }
  return typeof body
}

function bodyBytes(body: unknown): number {
  if (body === undefined || body === null) return 0
  try {
    return Buffer.byteLength(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
  } catch {
    return 0
  }
}

/**
 * 汇总语料统计（只读，不修改语料）。
 *
 * 判定顺序固定，避免同一条被两处规则重复计数：
 *   static → beacon → heartbeat → poll → duplicate（剩余的去重）。
 * 只有通过前四关的才进入 duplicate 判定 —— 否则噪声之间互相算重复，`kept` 会对不上账。
 */
export async function summarizeCorpus(input: {
  corpusDir: string
  exec?: ForgeToolExec
}): Promise<CorpusStats> {
  const dropped: CorpusStats['dropped'] = { static: 0, framework: 0, poll: 0, heartbeat: 0, beacon: 0, duplicate: 0 }
  const hosts = new Set<string>()

  const exchangesFile = join(input.corpusDir, CORPUS_LAYOUT.exchanges)
  const pagesFile = join(input.corpusDir, CORPUS_LAYOUT.pages)
  if (!existsSync(exchangesFile) && !existsSync(pagesFile)) {
    return {
      ok: false,
      requests: 0,
      kept: 0,
      dropped,
      hosts: [],
      pages: 0,
      error: `语料不存在：${input.corpusDir}`,
    }
  }

  const rows = readNdjson<ExchangeRow>(exchangesFile)
  const pages = new Set(readNdjson<PageRow>(pagesFile).map((p) => shapeOf(p.url ?? '')).filter(Boolean))

  /** 候选（非噪声）→ 用于 duplicate / poll 判定的键与计数。 */
  const seenDuplicate = new Map<string, number>()
  const countsByKey = new Map<string, number>()

  let kept = 0
  for (const row of rows) {
    if (!row.url) continue
    const host = hostOf(row.url)
    if (host) hosts.add(host)

    // ① 静态资源
    if (NOISE_RULES.static.test(row.url)) {
      dropped.static++
      continue
    }
    // ② 前端框架自用通道（Next.js dev overlay / HMR / Vite）
    //    只看**路径**（不带查询串）：业务接口的筛选词里出现 `hot-update` 之类不能被误杀。
    const pathLike = row.url.split(/[?#]/)[0] ?? row.url
    if (NOISE_RULES.framework.test(pathLike)) {
      dropped.framework++
      continue
    }
    // ③ 埋点 / 上报
    if (NOISE_RULES.beacon.test(row.url)) {
      dropped.beacon++
      continue
    }
    // ④ 心跳：路径像心跳 + 响应体极小
    if (NOISE_RULES.heartbeat.pathPattern.test(pathLike) && bodyBytes(row.responseBody) <= NOISE_RULES.heartbeat.maxBodyBytes) {
      dropped.heartbeat++
      continue
    }

    const method = (row.method ?? 'GET').toUpperCase()
    const key = `${method} ${shapeOf(row.url)} ${bodyShape(row.requestBody)}`
    const seen = (countsByKey.get(key) ?? 0) + 1
    countsByKey.set(key, seen)

    // ④ 轮询：同键超过阈值（第 N 次起全部计入 poll）
    if (seen > NOISE_RULES.poll.repeatThreshold) {
      dropped.poll++
      continue
    }

    // ⑤ 重复：同键只留第一条
    const dup = seenDuplicate.get(key) ?? 0
    if (dup > 0) {
      dropped.duplicate++
      continue
    }
    seenDuplicate.set(key, dup + 1)
    kept++
  }

  return {
    ok: true,
    requests: rows.length,
    kept,
    dropped,
    hosts: [...hosts].sort(),
    pages: pages.size,
  }
}
