/**
 * automation-translator —— 把用户几句话翻译成 AutomationInput（backend 侧，DSH 进程）。
 *
 * 定位：复用 common 的 `buildAutomationTranslateMessages`（Prompt+few-shot）与
 * `normalizeAutomationInput`（JSON 校验/归一化），把「调 LLM → 拿 JSON → 归一化 → 落库」收敛成一次。
 *
 * ⚠️ 与 LLM 通道解耦：本文件只依赖 `TranslationModelPort`（依赖倒置），不直接引用 DSH vendor 类型。
 * LLM 通道（把 DSH `ctx.llm` 包装成 port）由装配层 `index.ts` 提供并注入，便于单测与替换。
 */
import {
    buildAutomationTranslateMessages,
    normalizeAutomationInput,
    type AutomationInput,
} from '@dasep-ai/common'

// ────────────────────────────────────────────────────────────
// 模型端口（依赖倒置：translator 只依赖这个窄接口）
// ────────────────────────────────────────────────────────────

/** 一条可投递给 LLM 的对话消息。 */
export interface TranslationModelMessage {
    readonly role: 'system' | 'user' | 'assistant'
    readonly content: string
}

/** LLM 结构化抽取端口。实现方负责：provider/model 解析 + 流式调用 + 文本收集。 */
export interface TranslationModelPort {
    /**
     * 输入对话，返回 assistant 文本；失败返回 error（不抛）。
     * @param messages - 对话消息（system + few-shot + user）。
     */
    complete(messages: readonly TranslationModelMessage[]): Promise<{ ok: true; text: string } | { ok: false; error: string }>
}

/**
 * 把一个「抛错式」complete 函数包装成结构化 port（装配层把 DSH ctx.llm 封装成该函数时用）。
 * @param complete - 输入消息返回文本；失败抛错。
 */
export function createSimpleModelPort(
    complete: (messages: readonly TranslationModelMessage[]) => Promise<string>,
): TranslationModelPort {
    return {
        complete: async (messages) => {
            try {
                return { ok: true, text: await complete(messages) }
            } catch (error) {
                return { ok: false, error: error instanceof Error ? error.message : String(error) }
            }
        },
    }
}

// ────────────────────────────────────────────────────────────
// 窄 LLM port：把 DSH `ctx.llm` + `ctx.dasepModels` 包装成 TranslationModelPort
// ────────────────────────────────────────────────────────────

/** DSH `llm` 服务的窄接口（运行时同源；模块不依赖 vendor 类型）。 */
export interface LlmNarrow {
    /**
     * 按 provider/model 解析一次调用；返回绑定本次注册的流入口。
     * @param config - 仅 provider/model 必需；其它（maxTokens 等）可省略。
     */
    prepareCall(config: { provider: string; model: string; maxTokens?: number }): Promise<{
        stream(options: {
            provider: string
            model: string
            system?: string
            messages: readonly unknown[]
            maxTokens?: number
            signal?: AbortSignal
        }): AsyncIterable<LlmStreamChunk>
    }>
}

/** DSH `stream` 产出的最小 chunk 面（只读 `type`/`text`，其余忽略）。 */
export interface LlmStreamChunk {
    readonly type?: string
    readonly text?: string
    readonly reason?: unknown
}

/** 解析本次调用用的 provider/model。返回 undefined 表示无可用模型。 */
export type ResolveTranslationModel = () => { provider: string; model: string } | undefined

/**
 * 把 DSH `ctx.llm` 窄接口包装成 `TranslationModelPort`。
 * @param llm - DSH `llm` 服务窄接口（装配层传入 `ctx.llm`）。
 * @param resolveModel - 解析 provider/model（装配层用 `ctx.dasepModels.defaultFor('llm')` 提供）。
 */
export function createLlmModelPort(
    llm: LlmNarrow,
    resolveModel: ResolveTranslationModel,
): TranslationModelPort {
    return {
        complete: async (messages) => {
            const route = resolveModel()
            if (route === undefined) {
                return { ok: false, error: '未配置可用的 LLM 模型' }
            }
            try {
                // 与 dasep-meta 翻译同构：system 提为顶层字段、user 用 content 数组、给 maxTokens。
                // ⚠️ 关键：上游 buildAutomationTranslateMessages 把 few-shot 示例塞进了
                // `role:'assistant'` 消息（system→assistant→user），intern-s1 等模型对
                // 「assistant 开头/夹在中间」的消息序列返回空流。这里把 assistant 内容并入
                // system（few-shot 是提示不是真实历史），最终只有 user 消息——与翻译/摘要一致。
                const first = messages[0]
                const systemParts: string[] = []
                let rest = messages
                if (first?.role === 'system') {
                    systemParts.push(String(first.content))
                    rest = rest.slice(1)
                }
                const assistantParts = rest.filter((m) => m.role === 'assistant').map((m) => String(m.content))
                const userMsgs = rest.filter((m) => m.role === 'user')
                if (userMsgs.length === 0) {
                    return { ok: false, error: '请求消息缺少 user 消息' }
                }
                const system = [...systemParts, ...assistantParts].join('\n\n')
                const conv = userMsgs.map((m) => ({ role: 'user', content: [{ type: 'text', text: String(m.content) }] }))
                const prepared = await llm.prepareCall({
                    provider: route.provider,
                    model: route.model,
                    // prepareCall 冻结 config 快照，dispatch 时 options 必须与之逐字段一致
                    // （callConfigEquals 比较 maxTokens 等字段）——这里先定死，stream 同值。
                    maxTokens: 4096,
                })
                const stream = prepared.stream({
                    provider: route.provider,
                    model: route.model,
                    ...(system === '' ? {} : { system }),
                    messages: conv as readonly unknown[],
                    maxTokens: 4096,
                })
                let text = ''
                for await (const chunk of stream) {
                    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
                        text += chunk.text
                    }
                }
                if (text.trim() === '') {
                    return { ok: false, error: `模型未返回文本（provider=${route.provider}, model=${route.model}）` }
                }
                return { ok: true, text }
            } catch (error) {
                return { ok: false, error: error instanceof Error ? error.message : String(error) }
            }
        },
    }
}

// ────────────────────────────────────────────────────────────
// 结果模型
// ────────────────────────────────────────────────────────────

/** 翻译结果：成功返回合法 AutomationInput；失败返回可读错误 + 尽力收窄的 draft（供预览）。 */
export type TranslateAutomationResult =
    | { ok: true; value: AutomationInput }
    | {
        ok: false
        /** model-unavailable：模型通道未装配/调用失败；invalid-response：模型返回非合法 JSON。 */
        kind: 'model-unavailable' | 'invalid-response'
        /** 面向用户的错误文案。 */
        error: string
        /** 尽力从模型输出收窄出的草稿（可供前端预览/微调），无则 undefined。 */
        draft?: AutomationInput
    }

// ────────────────────────────────────────────────────────────
// 纯函数：从模型文本里提取首个 JSON 对象
// ────────────────────────────────────────────────────────────

/** 剥离 Markdown 代码围栏，取首个 JSON 对象的原始文本（含 { }）。找不到返回 undefined。 */
export function extractJsonObject(text: string): string | undefined {
    let s = text.trim()
    // 去掉 ```json ... ``` / ``` ... ``` 围栏
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/m.exec(s)
    if (fence) s = fence[1]!.trim()
    // 定位首个 `{`，向后找配对的 `}`
    const start = s.indexOf('{')
    if (start === -1) return undefined
    let depth = 0
    for (let i = start; i < s.length; i++) {
        const ch = s[i]
        if (ch === '{') depth++
        else if (ch === '}') {
            depth--
            if (depth === 0) return s.slice(start, i + 1)
        }
    }
    return undefined
}

// ────────────────────────────────────────────────────────────
// 核心：翻译
// ────────────────────────────────────────────────────────────

/**
 * 把用户几句话翻译成合法 AutomationInput。
 * @param port - LLM 结构化抽取端口（装配层注入）。
 * @param userText - 用户原始输入（几句话）。
 */
export async function translateAutomationInput(
    port: TranslationModelPort,
    userText: string,
): Promise<TranslateAutomationResult> {
    const text = userText.trim()
    if (text === '') {
        return { ok: false, kind: 'invalid-response', error: '任务描述为空' }
    }

    const messages = buildAutomationTranslateMessages(text)
    const result = await port.complete(messages)
    if (!result.ok) {
        return { ok: false, kind: 'model-unavailable', error: `模型调用失败：${result.error}` }
    }

    const jsonText = extractJsonObject(result.text)
    if (jsonText === undefined) {
        return { ok: false, kind: 'invalid-response', error: '模型未返回可解析的 JSON，请重试或手填' }
    }

    let parsed: unknown
    try {
        parsed = JSON.parse(jsonText)
    } catch {
        return { ok: false, kind: 'invalid-response', error: '模型返回的 JSON 无法解析，请重试或手填' }
    }

    const normalized = normalizeAutomationInput(parsed)
    if (normalized.ok) return { ok: true, value: normalized.value }

    // 失败但能收窄出草稿：给前端预览 + 微调（如 workspace 待确认、频率缺字段）
    const draft = tryNarrowDraft(parsed)
    return {
        ok: false,
        kind: 'invalid-response',
        error: `翻译结果校验未通过：${normalized.errors.join('；')}`,
        ...draft === undefined ? {} : { draft },
    }
}

/** 归一化失败时尽力收窄一份草稿（过滤掉非法字段，保留可用字段），供预览微调。 */
function tryNarrowDraft(raw: unknown): AutomationInput | undefined {
    if (typeof raw !== 'object' || raw === null) return undefined
    const o = raw as Record<string, unknown>
    const name = typeof o.name === 'string' ? o.name.trim() : ''
    const prompt = typeof o.prompt === 'string' ? o.prompt.trim() : ''
    if (prompt === '') return undefined
    // 复用 normalize：把 name 兜底为非空（避免因缺 name 整份丢弃），让 freq/validity 尽量保留
    const seeded: Record<string, unknown> = {
        ...o,
        name: name || '未命名任务',
        workspace: typeof o.workspace === 'string' ? o.workspace : '',
    }
    const r = normalizeAutomationInput(seeded)
    return r.ok ? r.value : undefined
}
