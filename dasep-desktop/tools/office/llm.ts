/**
 * office/llm —— 内容型技能（doc-summary / doc-write / meeting-minutes / office-translate）
 * 的 LLM 调用管道。
 *
 * 为什么是「桥配置 + 工具读取」：
 * DSH 调工具 execute 时只传 `{ signal, callId, name, arguments }`，**没有 ctx/model/agent**，
 * 所以工具在运行时拿不到当前会话模型。方案：注册桥（dasep-office-tools apply）在 DSH 进程里
 * 用 `ctx.get('llm')` 解析 llm 服务（同 dasep-meta 的递进读法）并配置默认 provider/model；
 * 工具调用时按 显式 args > 员工模型 > 桥默认 取模型。桥解析不到默认时，工具抛「未配置默认模型」，
 * 技能层可在参数里显式传 provider/model。
 *
 * 2026-11-13：桥默认改成**动态读取**（`defaultModelRef`）。在此之前 `defaultProvider/defaultModel`
 * 是 apply 时的快照，用户在「设置 · 模型与智能」里换主模型后，后台链路仍打旧模型 —— 这正是
 * 「员工没设模型时应该用主模型」这条口径过去不生效的根因。显式传 provider/model 的调用
 * （员工显式模型 / Router 专用模型）优先级不变，动态默认只作用于「没指定」的那些调用。
 *
 * 模型生成约定（对齐 dasep-meta）：
 *  - `llm.stream({ provider, model, system, messages:[{role:'user',content:[{type:'text',text}]}],
 *                 maxTokens, signal })` → AsyncIterable<unknown>
 *  - 取流式 chunk：`type==='text-delta'` 累加 text；`type==='finish'` 读 reason.kind。
 */
export interface LlmStreamCall {
  stream(options: {
    provider: string
    model: string
    system?: string
    messages: readonly unknown[]
    maxTokens?: number
    signal?: AbortSignal
  }): AsyncIterable<unknown>
}

/** 一次模型选择的最小真源（与数字员工侧 `domain/employee-model.ts#ModelRef` 同形）。 */
export interface DefaultModelRef {
  provider: string
  model: string
}

export interface LlmConfig {
  call: LlmStreamCall
  /** 桥在注册时尽力解析的默认模型；`defaultModelRef` 不可用时的静态兜底。 */
  defaultProvider: string
  defaultModel: string
  /**
   * 动态主模型解析器（可选）：每次 generateText 都调一次，读 DSH `agentDefaultModel`
   * 的当前选择。返回 null / 空值 → 回落到上面的静态快照。
   */
  defaultModelRef?: () => DefaultModelRef | null
}

let cfg: LlmConfig | null = null

/** 桥（dasep-office-tools apply）注入 llm 服务与默认模型；重复配置以后一次为准。 */
export function configureLlm(config: LlmConfig): void {
  cfg = config
}

/** LLM 是否已配置（供桥记录/降级）。 */
export function llmReady(): boolean {
  return cfg !== null
}

/** 当前生效的桥默认模型（静态快照；动态解析请用 `resolveConfiguredDefaultModel`）。 */
export function getConfiguredDefaultModel(): DefaultModelRef | null {
  if (cfg === null) return null
  const resolved = resolveConfiguredDefaultModel()
  return resolved ?? (cfg.defaultProvider !== '' && cfg.defaultModel !== ''
    ? { provider: cfg.defaultProvider, model: cfg.defaultModel }
    : null)
}

/** 每次调用都读一遍动态主模型；未配置 / 解析失败 → null（调用方回落静态快照）。 */
export function resolveConfiguredDefaultModel(): DefaultModelRef | null {
  if (cfg?.defaultModelRef === undefined) return null
  try {
    const r = cfg.defaultModelRef()
    if (r === null || r.provider.trim() === '' || r.model.trim() === '') return null
    return { provider: r.provider.trim(), model: r.model.trim() }
  } catch {
    return null
  }
}

export interface GenerateOptions {
  system: string
  prompt: string
  maxTokens?: number
  timeoutMs?: number
  /** 显式覆盖模型（可选；缺省 = 动态主模型 → 桥静态默认）。 */
  provider?: string
  model?: string
}

/** 一次性生成文本：调 llm.stream 收流，返回纯文本。 */
export async function generateText(opts: GenerateOptions): Promise<string> {
  if (cfg === null) throw new Error('LLM 服务尚未就绪，请稍后重试')
  const dynamic = resolveConfiguredDefaultModel()
  const { system, prompt, maxTokens = 2048, timeoutMs = 120_000 } = opts
  // 优先级：调用方显式（员工设置模型 / Router 专用模型）> 动态主模型 > 桥静态快照。
  const provider = opts.provider ?? dynamic?.provider ?? cfg.defaultProvider
  const model = opts.model ?? dynamic?.model ?? cfg.defaultModel
  if (provider === '' || model === '') {
    throw new Error('未配置默认模型：请在模型设置中选用模型，或在调用参数里显式传 provider/model')
  }
  const call = cfg.call

  /** 收一次流，返回正文、finish 原因、失败详情与思考输出规模（诊断用）。 */
  const collect = async (tokens: number): Promise<{
    text: string
    reasonKind?: string
    reasonFailure?: { message?: string; code?: string }
    reasoningChars: number
  }> => {
    const stream = call.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: tokens,
      signal: AbortSignal.timeout(timeoutMs),
    })
    let out = ''
    let reasoningChars = 0
    let reasonKind: string | undefined
    let reasonFailure: { message?: string; code?: string } | undefined
    for await (const raw of stream) {
      // 2026-11-26：DSH 的 finish.reason 带 failure { message, code }（见
      // llm-pi-ai/src/stream.ts）。过去只取 kind，日志里只剩「终止原因：error」，
      // 真正的 provider 错误（如 context overflow / 空响应 / 参数错误）全被吞掉，
      // 排障只能靠猜。这里把 failure 一并带出并写进报错。
      const chunk = raw as {
        type?: string
        text?: unknown
        reason?: { kind?: string; failure?: { message?: string; code?: string } }
      }
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
      // 2026-11-13：思考增量（reasoning-delta）只计数不拼正文 —— 推理模型（豆包·快速等）
      // 复杂提示词会先思考很久才吐正文，超时被掐时「正文 0 字」无法区分「在思考」和「真挂死」，
      // 把思考字符数带进报错，下次日志一眼定位。
      else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') reasoningChars += chunk.text.length
      else if (chunk.type === 'finish') {
        reasonKind = chunk.reason?.kind
        reasonFailure = chunk.reason?.failure
      }
    }
    return { text: out.trim(), reasonKind, reasonFailure, reasoningChars }
  }

  let result = await collect(maxTokens)
  // 2026-11-09：带推理过程的模型（实测 intern-s1）会把小预算全耗在 thinking 上，
  // finish=max-tokens 却一个 text-delta 都没吐。Router L1 只给 200 token、意图判定只给
  // 64 token，于是恒抛「模型生成失败（终止原因：max-tokens）」→ 群聊 Router 返回 null
  // → 无 @ 消息判不出负责人。仅在「零正文且被截断」这个原本必失败的情形放大预算重试
  // 一次（≥1024，实测蒸馏走 1024 能正常出正文），其余路径行为逐字不变。
  if (result.reasonKind === 'max-tokens' && result.text === '') {
    result = await collect(Math.max(1024, maxTokens * 8))
  }

  const { text, reasonKind, reasonFailure, reasoningChars } = result
  const truncated = reasonKind === 'max-tokens' && text !== ''
  /** 零正文时的思考诊断后缀：思考有产出 = 模型仍在推理中被超时掐断（调大超时/换快模型）；全 0 = 通道真挂死。 */
  const thinkDiag = reasoningChars > 0
    ? `；思考已输出 ${reasoningChars} 字符、正文 0 字符（模型推理未完成即被中止，可换响应更快的模型）`
    : ''
  /** DSH 透出的失败详情（code + message），排障的关键现场，绝不能只剩一个 kind。 */
  const failureDiag = reasonFailure === undefined
    ? ''
    : `；失败详情：${reasonFailure.code ?? 'UNKNOWN'} ${reasonFailure.message ?? ''}`
  if (reasonKind !== undefined && reasonKind !== 'stop' && !truncated) {
    throw new Error(`模型生成失败（终止原因：${reasonKind}${failureDiag}${thinkDiag}）`)
  }
  if (text === '') throw new Error(`模型没有返回内容${thinkDiag}`)
  return text
}
