/**
 * tools/openapi-forge —— 共享类型与常量。
 *
 * 设计依据：docs/dasep/openapi-forge.zh.md
 *
 * ★ 本目录与主程序**完全解耦**：不 import 任何 `../office` / `@dasep-ai/*` / cordis 的东西。
 *   工具契约在这里就地定义（字段结构与 DSH `ToolDefinition` 保持一致，但不依赖它的类型），
 *   这样整个 core 可以脱离客户端单独跑（CLI / 单测 / 换宿主），宿主适配只发生在
 *   `host/dasep-openapi-forge-tools.ts` 这一层。改动这里的字段必须同步核对那一层。
 */

/** 最小 JSON Schema 面：只覆盖本模块用到的关键字。 */
export interface JsonSchemaNode {
  type?: string
  description?: string
  enum?: unknown[]
  items?: JsonSchemaNode
  properties?: Record<string, JsonSchemaNode>
  required?: string[]
  additionalProperties?: boolean | JsonSchemaNode
}

/**
 * 工具输出契约 = DSH `ToolDefinition.output` 的最小面。
 *
 * ★ 本目录的工具由 `register.ts` **直接**注册进 `ctx.tools`（没有桌面版那层适配），
 *   所以这里的字段就是 DSH 真正校验/调用的字段，必须与之逐字对齐：
 *    - `schema` 校验的是 `execute` 的**返回值**（pipeline#createSuccessResult），
 *    - `render(args, value)` 必须返回 `ContentBlock[]`（`[{type:'text',text}]`），
 *      DSH 会 snapshotProjection 后作为模型可见内容；返回字符串会导致投影失败。
 *   参考对照：`dasep-desktop/tools/office/types.ts#textOutput()`（同一套 DSH 契约）。
 */
export interface ForgeToolOutput {
  schema: JsonSchemaNode
  render: (args: unknown, value: unknown) => unknown[]
}

/** 执行上下文（宿主注入；本模块只用到 signal 与会话工作空间，缺省也能跑）。 */
export interface ForgeToolExec {
  signal?: AbortSignal
  /**
   * 当前对话用户选择的工作空间（绝对路径）。
   * 所有产物（corpus / build / coverage / draft / 临时 profile）都写在这下面；
   * 宿主没注入时回落到配置项，再回落到进程 cwd。
   */
  workspaceDir?: string
  /**
   * 当前会话 id（宿主注入）。
   *
   * 用途只有一个：录制启动后，由**模块自己**挂一张「录制进度」问询卡（`askUserQuestion`），
   * 而不是指望模型自觉在正文里提问 —— 2026-11-19 实机多次证明模型会把选择题写成普通文字，
   * 用户点不了。缺省也能跑：没有会话 id 就不挂卡，正常返回。
   */
  sessionId?: string
}

/** 工具定义（**结构与宿主 ToolDefinition 对齐**，但不 import 它）。 */
export interface ForgeToolDefinition {
  name: string
  description: string
  parameters: JsonSchemaNode
  output: ForgeToolOutput
  timeoutMs?: number
  execute: (args: unknown, exec?: ForgeToolExec) => Promise<unknown>
}

/** 读类工具超时预算。 */
export const READ_TIMEOUT_MS = 30_000
/** 写类工具超时预算。 */
export const WRITE_TIMEOUT_MS = 60_000
/** 录制 / 抓包属长任务：单次工具调用的超时预算（30 分钟，需外层 guard 同步放行）。 */
export const FORGE_LONG_TIMEOUT_MS = 30 * 60 * 1000

/**
 * 统一文本输出：execute 返回任意结构化对象，DSH 渲染成一条 text 内容块。
 *
 * 🔥 **不能声明 `{type:'string'}`**：本模块所有 execute 返回的都是对象
 * （`SourceDecision` / `CorpusStats` / `CoverageReport` …），旧写法让 DSH
 * `pipeline#createSuccessResult` 拿 schema 校验返回值时抛
 * `tool "openapi_probe_source" returned invalid output: "value" must be a string`
 * （2026-11-15 实报）；旧 `render` 直接返回字符串也不符合 ContentBlock[] 契约。
 */
export function textOutput(): ForgeToolOutput {
  return {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => {
      const body = typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? String(value))
      // execute 返回 {ok:false, error} 属于「业务失败」，但 DSH 仍走成功分支、先塞一条
      // 「执行成功！」，用户/模型容易误判（2026-11-15 录制失败就显示成执行成功）。
      // 框架层不认业务码，只能在正文里显式标注，保证「录制失败」一眼可见。
      const failed =
        typeof value === 'object' && value !== null && (value as { ok?: unknown }).ok === false
      return [{ type: 'text', text: failed ? `⚠️ 业务失败（ok=false）：\n${body}` : body }]
    },
  }
}

/** 骨架阶段的标准"未实现"返回：只用于尚未落地的工具，不伪装成功。 */
export function notImplemented(feature: string): { ok: false; errorCode: 'NOT_IMPLEMENTED'; error: string } {
  return { ok: false, errorCode: 'NOT_IMPLEMENTED', error: `${feature} 尚未实现（骨架阶段）` }
}

/**
 * 证据来源。
 *
 * ★ 新系统 / 旧系统**不是两条流程分支**，只是 `evidence.kind` 不同的两种证据：
 *   - `native`：系统自己声明的规范（可信，但可能残缺）
 *   - `har`：从真实流量观测到的行为（可信度依赖覆盖度）
 * 两者收敛到同一份契约，下游不需要知道来源。
 */
export type EvidenceKind = 'native' | 'har'

/** 风险等级：只是**建议值**，`approved` 以人工确认为准（见文档 §6）。 */
export type RiskLevel = 'read' | 'write' | 'danger'

/** 探测失败的分类。 */
export type ProbeErrorCode = 'NOT_IMPLEMENTED' | 'NOT_FOUND' | 'NETWORK' | 'INVALID_SPEC'

/** 单次探测尝试（成功失败都留痕，否则线上只能靠猜）。 */
export interface ProbeAttempt {
  url: string
  status?: number
  note: string
}

/** 原生规范探测结果。 */
export interface SourceProbeResult {
  ok: boolean
  /** 命中的规范地址；未命中为 undefined。 */
  specUrl?: string
  /** '3.0' | '3.1' | 'swagger-2.0'。 */
  specVersion?: string
  /** 是否发生过 swagger 2.0 → 3.x 转换（转换动作在 compile.ts，这里只标记）。 */
  convertedFromSwagger2?: boolean
  /** 规范里的 path 数量（>0 才算真命中，很多站点用 200 返回兜底页）。 */
  pathCount?: number
  /** 探测过程中的所有尝试（含失败的），供排障。 */
  attempts: ProbeAttempt[]
  /** 失败分类：决定「转录制」还是「不能下结论」。缺省视为未知，不得据此判定无规范。 */
  errorCode?: ProbeErrorCode
  error?: string
}

/**
 * 统一入口的路由结果。
 *
 * ★ 用户只给一个系统地址，走哪条分支由系统判定：有规范就用规范，没有才录制，
 *   用户不必先知道自己的系统属于哪一类（这就是"无感"）。原图"接入层二选一"
 *   因此从「用户选择」变成「探测结果」，两条分支本身不变。
 *
 * ★ route = 'unknown' ≠ 'reverse'：探测没做成（未实现 / 不可达 / 解析失败）时，
 *   不得静默降级为录制，否则每一次网络抖动都会触发一次本不该发生的录制。
 */
export type SourceRoute = 'native' | 'reverse' | 'unknown'

export interface SourceDecision {
  route: SourceRoute
  /** route = native 时命中的规范地址。 */
  specUrl?: string
  specVersion?: string
  convertedFromSwagger2?: boolean
  pathCount?: number
  /** 判定理由：给用户一句话，也给审计留痕。 */
  reason: string
  attempts: ProbeAttempt[]
  /** 下一步该调哪个工具，减少模型自行编排的空间。 */
  next: 'build_spec' | 'record_start' | 'ask_user'
}

/** 录制会话（进程内单例，见 session.ts）。 */
export interface RecordSession {
  /** 会话 id（uuid），语料目录名同源。 */
  id: string
  targetUrl: string
  startedAt: number
  /** 语料落盘目录（工作区内绝对路径）。 */
  corpusDir: string
  /** sidecar 进程 pid；未起进程时为 undefined。 */
  pid?: number
  /** 滚动统计：已采集请求条数。 */
  captured: number
  /** 滚动统计：已访问不同 URL 数（覆盖基线的一侧）。 */
  visitedUrls: number
}

/** 语料统计（录制结束后由 corpus.ts 汇总）。 */
export interface CorpusStats {
  ok: boolean
  /** 请求总条数（含噪声）。 */
  requests: number
  /** 去噪后条数。 */
  kept: number
  /** 按噪声类型分组的丢弃计数（framework = Next.js dev/HMR、Vite 等前端自用通道）。 */
  dropped: Record<'static' | 'framework' | 'poll' | 'heartbeat' | 'beacon' | 'duplicate', number>
  /** 观测到的不同 host（跨域请求要单独确认）。 */
  hosts: string[]
  /** 观测到的页面 URL 数（覆盖报告的分母来源之一）。 */
  pages: number
  error?: string
}

/**
 * 覆盖报告。
 *
 * ★ 交付口径：**做不到「整个系统的 API」**，只能交付「导航可达 + 实际走过」的那部分。
 * 详见文档 §12.5。
 */
export interface CoverageReport {
  ok: boolean
  /** 导航可达页面数（含录制期间未访问的）。 */
  reachablePages: number
  /** 实际访问页面数。 */
  visitedPages: number
  /** 契约里的 endpoint 数。 */
  endpoints: number
  /** 疑似缺失：有页面入口但没有观测到请求的区域。 */
  gaps: Array<{ page: string; hint: string }>
  /** 覆盖率 = visitedPages / reachablePages。 */
  ratio: number
  /**
   * 报告口径：
   * - `corpus`：有录制语料，三个数字都来自真实抓包（默认）；
   * - `native`：证据是系统自带规范、**没有语料** → 页面可达/访问不可测，ratio 无意义，
   *   缺口统一记为「实现可用性未验证」。
   */
  mode?: 'corpus' | 'native'
  /** 交付时需要照抄的补充说明（native 口径必带）。 */
  notes?: string[]
  error?: string
}

/** 契约产物指纹（审核卡点的基准，见文档 §6）。 */
export interface ContractManifest {
  systemId: string
  version: string
  /** 生成时间（ISO）。 */
  generatedAt: string
  /** 证据来源。 */
  evidence: EvidenceKind
  /** spec 内容 sha256（规范化后的 yaml）。 */
  specHash: string
  /** 语料 sha256（native 来源时为规范原文 hash）。 */
  corpusHash: string
  /** 人工确认的风险分布。 */
  risk: Record<RiskLevel, number>
  /** 覆盖摘要；`mode` 区分口径（native 的 ratio=0 表示不可测，不是零覆盖）。 */
  coverage: { ratio: number; gaps: number; mode?: 'corpus' | 'native' }
}
