/**
 * office/llm —— 内容型技能（doc-summary / doc-write / meeting-minutes / office-translate）
 * 的 LLM 调用管道。
 *
 * 为什么是「桥配置 + 工具读取」：
 * DSH 调工具 execute 时只传 `{ signal, callId, name, arguments }`，**没有 ctx/model/agent**，
 * 所以工具在运行时拿不到当前会话模型。方案：注册桥（dasep-office-tools apply）在 DSH 进程里
 * 用 `ctx.get('llm')` 解析 llm 服务（同 dasep-meta 的递进读法）并配置默认 provider/model；
 * 工具调用时按 显式 args > 桥默认 取模型。桥解析不到默认时，工具抛「未配置默认模型」，
 * 技能层可在参数里显式传 provider/model。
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

export interface LlmConfig {
  call: LlmStreamCall
  /** 桥在注册时尽力解析的默认模型；工具调用未显式给 provider/model 时用它。 */
  defaultProvider: string
  defaultModel: string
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

export interface GenerateOptions {
  system: string
  prompt: string
  maxTokens?: number
  timeoutMs?: number
  /** 显式覆盖模型（可选；缺省用桥默认）。 */
  provider?: string
  model?: string
}

/** 一次性生成文本：调 llm.stream 收流，返回纯文本。 */
export async function generateText(opts: GenerateOptions): Promise<string> {
  if (cfg === null) throw new Error('LLM 服务尚未就绪，请稍后重试')
  const {
    system, prompt, maxTokens = 2048, timeoutMs = 120_000,
    provider = cfg.defaultProvider, model = cfg.defaultModel,
  } = opts
  if (provider === '' || model === '') {
    throw new Error('未配置默认模型：请在模型设置中选用模型，或在调用参数里显式传 provider/model')
  }
  const call = cfg.call

  /** 收一次流，返回正文与 finish 原因。 */
  const collect = async (tokens: number): Promise<{ text: string; reasonKind?: string }> => {
    const stream = call.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: tokens,
      signal: AbortSignal.timeout(timeoutMs),
    })
    let out = ''
    let reasonKind: string | undefined
    for await (const raw of stream) {
      const chunk = raw as { type?: string; text?: unknown; reason?: { kind?: string } }
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
      else if (chunk.type === 'finish') reasonKind = chunk.reason?.kind
    }
    return { text: out.trim(), reasonKind }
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

  const { text, reasonKind } = result
  const truncated = reasonKind === 'max-tokens' && text !== ''
  if (reasonKind !== undefined && reasonKind !== 'stop' && !truncated) {
    throw new Error(`模型生成失败（终止原因：${reasonKind}）`)
  }
  if (text === '') throw new Error('模型没有返回内容')
  return text
}
