/**
 * doc-summary 技能工具：文档摘要 / 结论 / 风险 / 原文引用（只读）。
 * 真实后端：doc-extract 抽取 + LLM 提炼；quote_passage 走确定性关键词定位。
 */
import { textOutput, READ_TIMEOUT_MS, type OfficeToolDefinition, type OfficeToolExec } from './types.ts'
import { extractDocs, type ExtractedDoc } from './doc-extract.ts'
import { generateText } from './llm.ts'

function needArray(args: unknown, key: string, label: string): Array<Record<string, unknown>> {
  const v = (args as Record<string, unknown>)?.[key]
  if (!Array.isArray(v) || v.length === 0) throw new Error(`缺少 ${label}（${key}）`)
  return v as Array<Record<string, unknown>>
}
function assertNotAborted(exec: OfficeToolExec | undefined): void {
  if (exec?.signal?.aborted) throw new Error('任务已取消')
}

/** 文档文本拼一块（超长截断，避免超模型上下文）。 */
function combine(docs: ExtractedDoc[], limit = 20000): string {
  let out = ''
  for (const d of docs) {
    out += `【${d.name}】\n${d.text}\n\n`
    if (out.length > limit) break
  }
  return out.slice(0, limit)
}

const SUMMARY_SYSTEM = [
  '你是文档摘要引擎。对给定文档输出：',
  '1) 摘要（中文，不超过 maxWords 字）；2) 要点列表；3) 结论；4) 风险点；5) 关键原文引用。',
  '忠实原文，不编造；引用需注明来自哪份文档。',
].join(' ')

export const tools: OfficeToolDefinition[] = [
  {
    name: 'summarize_documents',
    description: '对一份或多份文档提炼要点并生成 ≤maxWords 字摘要（可批量）。',
    parameters: {
      type: 'object',
      properties: {
        documents: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '文档路径（PDF / Word / Markdown）' },
              text: { type: 'string', description: '直接内联的文档文本（与 path 二选一）' },
            },
            additionalProperties: false,
          },
          description: '待摘要文档列表（多份即批量）',
        },
        maxWords: { type: 'number', default: 300, description: '摘要字数上限' },
      },
      required: ['documents'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const documents = needArray(args, 'documents', '文档列表').map((d) => ({ path: d.path as string | undefined, text: d.text as string | undefined }))
      const maxWords = Number((args as Record<string, unknown>)?.maxWords) || 300
      const docs = await extractDocs(documents)
      const answer = await generateText({
        system: SUMMARY_SYSTEM,
        prompt: `maxWords=${maxWords}\n文档内容：\n${combine(docs)}`,
        maxTokens: 1536,
      })
      return { ok: true, message: `已摘要 ${docs.length} 份文档`, data: { docs: docs.map((d) => d.name), result: answer } }
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
  {
    name: 'extract_conclusions',
    description: '从文档中提取核心结论。',
    parameters: {
      type: 'object',
      properties: {
        documents: {
          type: 'array',
          items: {
            type: 'object',
            properties: { path: { type: 'string' }, text: { type: 'string' } },
            additionalProperties: false,
          },
        },
      },
      required: ['documents'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const documents = needArray(args, 'documents', '文档列表').map((d) => ({ path: d.path as string | undefined, text: d.text as string | undefined }))
      const docs = await extractDocs(documents)
      const answer = await generateText({
        system: '你是文档分析助手。提取文档的核心结论，用分条列表输出，每条一句话，忠实原文不编造。',
        prompt: combine(docs),
        maxTokens: 1024,
      })
      return { ok: true, message: `已提取 ${docs.length} 份文档结论`, data: { docs: docs.map((d) => d.name), conclusions: answer } }
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
  {
    name: 'extract_risks',
    description: '标注文档中的风险点 / 需关注事项。',
    parameters: {
      type: 'object',
      properties: {
        documents: {
          type: 'array',
          items: {
            type: 'object',
            properties: { path: { type: 'string' }, text: { type: 'string' } },
            additionalProperties: false,
          },
        },
      },
      required: ['documents'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const documents = needArray(args, 'documents', '文档列表').map((d) => ({ path: d.path as string | undefined, text: d.text as string | undefined }))
      const docs = await extractDocs(documents)
      const answer = await generateText({
        system: '你是风险分析助手。从文档中识别风险点与需关注事项，分条列出，每条注明风险类型与来源，忠实原文。',
        prompt: combine(docs),
        maxTokens: 1024,
      })
      return { ok: true, message: `已提取 ${docs.length} 份文档风险`, data: { docs: docs.map((d) => d.name), risks: answer } }
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
  {
    name: 'quote_passage',
    description: '从文档中取回引用原文段落（带位置标注）。',
    parameters: {
      type: 'object',
      properties: {
        document: {
          type: 'object',
          properties: { path: { type: 'string' }, text: { type: 'string' } },
          additionalProperties: false,
        },
        query: { type: 'string', description: '要引用的主题 / 关键词' },
      },
      required: ['document', 'query'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const doc = (args as Record<string, unknown>)?.document as Record<string, unknown> | undefined
      const query = String((args as Record<string, unknown>)?.query ?? '').trim()
      if (!doc) throw new Error('缺少 document')
      if (query === '') throw new Error('缺少 query')
      const [extracted] = await extractDocs([{ path: doc.path as string | undefined, text: doc.text as string | undefined }])
      const terms = query.split(/\s+/).filter(Boolean)
      const lines = extracted.text.split('\n')
      const hits: Array<{ line: number; text: string }> = []
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim()
        if (line === '') continue
        if (terms.some((t) => line.includes(t))) hits.push({ line: i + 1, text: line })
      }
      if (hits.length === 0) throw new Error(`未找到包含「${query}」的段落`)
      return {
        ok: true,
        message: `命中 ${hits.length} 处引用（来源：${extracted.name}）`,
        data: { source: extracted.name, query, matches: hits.slice(0, 20) },
      }
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
]
