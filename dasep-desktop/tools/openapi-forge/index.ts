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
import { textOutput, READ_TIMEOUT_MS, FORGE_LONG_TIMEOUT_MS, type ForgeToolDefinition } from './types.ts'
import { resolveSourceEntry, fetchSpecText } from './source.ts'
import { startRecording, stopRecording } from './session.ts'
import { compile, countOperations } from './compile.ts'
import { normalize } from './normalize.ts'
import { enhance } from './llm.ts'
import { buildCoverageReport } from './coverage.ts'
import { summarizeCorpus } from './corpus.ts'
import { writeDraft, forgeBaseDir } from './contract.ts'
import { getForgeConfig } from './config.ts'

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
    '打开一个有界面的浏览器窗口并开始旁观抓包（XHR/Fetch）。请用户自己完成登录与业务操作——本工具不会代为输入账号密码。同一时刻只允许一个录制会话。',
  parameters: {
    type: 'object',
    properties: {
      targetUrl: str('要录制的系统入口地址'),
      systemId: str('系统标识（英文短横线），决定契约目录与语料目录'),
    },
    required: ['targetUrl', 'systemId'],
  },
  output: textOutput(),
  timeoutMs: FORGE_LONG_TIMEOUT_MS,
  execute: async (args) => {
    const a = args as { targetUrl: string; systemId: string }
    const base = forgeBaseDir(a.systemId)
    // 语料目录：合并模式（默认）= 一直写 corpus/，多次录制追加补覆盖；
    // 关闭合并 = 每次另起 corpus-<时间戳>/，避免上一次的业务数据混进来。
    const cfg = getForgeConfig()
    const corpusDir = cfg.mergeCorpus
      ? join(base, 'corpus')
      : join(base, `corpus-${Date.now().toString(36)}`)
    return startRecording({ targetUrl: a.targetUrl, systemId: a.systemId, corpusDir })
  },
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

/** ④ 编译：证据 → OpenAPI 3.x 初稿（含路径模板归一与 schema 归并）。 */
const buildSpecTool: ForgeToolDefinition = {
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
  execute: async (args) => {
    const a = args as { systemId: string; evidence: 'native' | 'har'; source?: string; corpusDirs?: string[] }
    const base = forgeBaseDir(a.systemId)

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
    '输出覆盖报告：可达页面数、实际访问数、契约 endpoint 数、以及「有入口但没观测到请求」的缺口清单。没有被页面触发的接口抓不到，报告是唯一诚实的交代方式。',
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
  execute: async (args) => {
    const a = args as { systemId: string; endpointCount?: number; corpusDirs?: string[] }
    const base = forgeBaseDir(a.systemId)
    let endpointCount = a.endpointCount ?? 0
    let corpusDirs = (a.corpusDirs ?? []).filter((d) => typeof d === 'string' && d.length > 0)
    if (!endpointCount || corpusDirs.length === 0) {
      try {
        const build = JSON.parse(readFileSync(join(base, 'build.json'), 'utf8')) as {
          endpoints?: number
          corpusDirs?: string[]
        }
        if (!endpointCount) endpointCount = Number(build.endpoints ?? 0)
        if (corpusDirs.length === 0 && Array.isArray(build.corpusDirs)) {
          corpusDirs = build.corpusDirs.filter((d) => typeof d === 'string' && d.length > 0)
        }
      } catch {
        // 没有编译产物时按单目录 + 0 对账，不阻断覆盖报告
      }
    }
    return buildCoverageReport({
      systemId: a.systemId,
      corpusDir: corpusDirs[0] ?? join(base, 'corpus'),
      ...(corpusDirs.length > 0 ? { corpusDirs } : {}),
      endpointCount,
    })
  },
}

/** ⑥ 落盘 draft + 指纹：只写 draft，绝不写 approved（审核是人工动作）。 */
const writeContractTool: ForgeToolDefinition = {
  name: 'openapi_write_contract',
  description:
    '把编译后的契约写成 draft.yaml 与 contract-manifest.json（含 specHash、corpusHash、风险分布、覆盖摘要）。只写 draft，approve 必须由人工完成。',
  parameters: {
    type: 'object',
    properties: { systemId: str('系统标识'), systemName: str('可选：系统中文名，写入契约 info.title') },
    required: ['systemId'],
  },
  output: textOutput(),
  timeoutMs: READ_TIMEOUT_MS,
  execute: async (args) => {
    const a = args as { systemId: string; systemName?: string }
    const base = forgeBaseDir(a.systemId)
    const buildPath = join(base, 'build.json')
    if (!existsSync(buildPath)) {
      return { ok: false, error: '还没有编译产物：请先调用 openapi_build_spec' }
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

    let coverage: { ratio: number; gaps: number } | undefined
    try {
      const cov = JSON.parse(readFileSync(join(base, 'coverage.json'), 'utf8')) as { ratio?: number; gaps?: unknown[] }
      coverage = { ratio: Number(cov.ratio ?? 0), gaps: Array.isArray(cov.gaps) ? cov.gaps.length : 0 }
    } catch {
      // 没跑覆盖报告就落盘：manifest 里如实写 0（交付时由 SKILL 拦）
    }

    return writeDraft({
      systemId: a.systemId,
      systemName: a.systemName,
      spec: build.spec,
      evidence: build.evidence,
      corpusText,
      coverage,
    })
  },
}

/** 全部 6 个契约生产端工具（顺序稳定，供注册与文档对照）。 */
export function forgeTools(): ForgeToolDefinition[] {
  return [probeTool, recordStartTool, recordStopTool, buildSpecTool, coverageTool, writeContractTool]
}

/** 工具分组（按能力阶段；供前端菜单 / 审计按阶段列出）。 */
export const forgeToolGroups: Record<string, ForgeToolDefinition[]> = {
  probe: [probeTool],
  record: [recordStartTool, recordStopTool],
  build: [buildSpecTool, writeContractTool],
  coverage: [coverageTool],
}

export type { ForgeToolDefinition } from './types.ts'
