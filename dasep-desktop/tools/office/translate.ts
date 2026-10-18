/**
 * office-translate 技能工具：中英互译 / 批量 / 术语对齐 / 保留表格结构（只读）。
 * 真实后端：LLM 翻译（llm.ts）+ doc-extract 抽取（保留表格结构，不依赖 dasep-doc-engine）。
 */
import { textOutput, READ_TIMEOUT_MS, type OfficeToolDefinition, type OfficeToolExec } from './types.ts'
import { extractDocs } from './doc-extract.ts'
import { generateText } from './llm.ts'

function needString(args: unknown, key: string, label: string): string {
  const v = (args as Record<string, unknown>)?.[key]
  if (typeof v !== 'string' || v.length === 0) throw new Error(`缺少 ${label}（${key}）`)
  return v
}
function needStringArray(args: unknown, key: string, label: string): string[] {
  const v = (args as Record<string, unknown>)?.[key]
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === 'string')) throw new Error(`缺少 ${label}（${key}）`)
  return v as string[]
}
function assertNotAborted(exec: OfficeToolExec | undefined): void {
  if (exec?.signal?.aborted) throw new Error('任务已取消')
}

function targetName(target: string): string {
  return target === 'zh' ? '简体中文' : 'English'
}

export const tools: OfficeToolDefinition[] = [
  {
    name: 'translate_doc',
    description: '文档 / 段落中英互译。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        target: { enum: ['zh', 'en'], description: '目标语言' },
      },
      required: ['text', 'target'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const text = needString(args, 'text', '文本')
      const target = needString(args, 'target', '目标语言')
      const out = await generateText({
        system: `你是专业翻译。把用户内容翻译成${targetName(target)}。忠实原文、术语准确、保留格式（列表/换行）。只输出译文。`,
        prompt: text,
        maxTokens: 2048,
      })
      return { ok: true, message: `已翻译（目标：${targetName(target)}）`, data: { target, translation: out } }
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
  {
    name: 'batch_translate',
    description: '整文档批量翻译，保留表格结构（每篇分别译，返回按文档分组）。',
    parameters: {
      type: 'object',
      properties: {
        documents: { type: 'array', items: { type: 'string' }, description: '文档路径列表' },
        target: { enum: ['zh', 'en'] },
      },
      required: ['documents', 'target'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const documents = needStringArray(args, 'documents', '文档列表')
      const target = needString(args, 'target', '目标语言')
      const docs = await extractDocs(documents.map((p) => ({ path: p })))
      const results: Array<{ name: string; translation: string }> = []
      for (const d of docs) {
        const out = await generateText({
          system: `你是专业翻译。把文档翻译成${targetName(target)}。保留表格的行列结构、标题层级与换行。只输出译文。`,
          prompt: d.text.slice(0, 20000),
          maxTokens: 3072,
        })
        results.push({ name: d.name, translation: out })
      }
      return { ok: true, message: `已批量翻译 ${docs.length} 篇`, data: { target, results } }
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
  {
    name: 'term_align',
    description: '对齐企业术语库，统一术语翻译。',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        target: { enum: ['zh', 'en'] },
        glossary: { type: 'string', description: '可选术语库（“术语=译文”每行一个）' },
      },
      required: ['source', 'target'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const source = needString(args, 'source', '源文本')
      const target = needString(args, 'target', '目标语言')
      const glossary = (args as Record<string, unknown>)?.glossary as string | undefined
      const out = await generateText({
        system: `你是专业翻译。翻译成${targetName(target)}，必须严格遵循以下术语库，术语不允许多种译法。${glossary ? `\n术语库：\n${glossary}` : ''}\n只输出译文。`,
        prompt: source,
        maxTokens: 2048,
      })
      return { ok: true, message: `已按术语库翻译`, data: { target, glossary: glossary ?? '', translation: out } }
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
  {
    name: 'preserve_table',
    description: '翻译含表格的文档，保留行 / 列 / 单元格结构。',
    parameters: {
      type: 'object',
      properties: {
        doc: { type: 'string', description: '含表格的文档路径' },
        target: { enum: ['zh', 'en'] },
      },
      required: ['doc', 'target'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const doc = needString(args, 'doc', '文档路径')
      const target = needString(args, 'target', '目标语言')
      const [extracted] = await extractDocs([{ path: doc }])
      const out = await generateText({
        system: `你是专业翻译。把文档翻译成${targetName(target)}。文档含表格：**必须保留表格行列结构与单元格边界**（用 | 与空行分隔），逐格翻译，不合并、不遗漏。只输出译文。`,
        prompt: extracted.text.slice(0, 20000),
        maxTokens: 3072,
      })
      return { ok: true, message: `已翻译并保留表格结构`, data: { target, source: extracted.name, translation: out } }
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
]
