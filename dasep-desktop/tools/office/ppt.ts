/**
 * ppt-maker 技能工具：大纲 / 每页要点 / 备注 / 提炼现有 PPT（workspace-write，可对接企业母版）。
 * 真实后端：ppt-engine（pptxgenjs 生成 + jszip 提炼）；大纲/备注走 LLM（llm.ts）。
 */
import { textOutput, WRITE_TIMEOUT_MS, type OfficeToolDefinition, type OfficeToolExec } from './types.ts'
import { extractPpt, generatePpt } from './ppt-engine.ts'
import { generateText } from './llm.ts'

function needString(args: unknown, key: string, label: string): string {
  const v = (args as Record<string, unknown>)?.[key]
  if (typeof v !== 'string' || v.length === 0) throw new Error(`缺少 ${label}（${key}）`)
  return v
}
function assertNotAborted(exec: OfficeToolExec | undefined): void {
  if (exec?.signal?.aborted) throw new Error('任务已取消')
}

export const tools: OfficeToolDefinition[] = [
  {
    name: 'ppt_outline',
    description: '根据文档 / 大纲生成 PPT 大纲（标题 + 要点分节）。',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: '源文档 / 大纲文本' },
        pages: { type: 'number', description: '建议页数' },
      },
      required: ['source'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const source = needString(args, 'source', '源内容')
      const pages = Number((args as Record<string, unknown>)?.pages) || 8
      const outline = await generateText({
        system: '你是 PPT 大纲规划师。把用户内容整理成分页大纲：每页以“# 标题”开头，下面用“- ”列出要点。只输出大纲，不加说明。',
        prompt: `建议页数：${pages}\n内容：\n${source}`,
        maxTokens: 1536,
      })
      return { ok: true, message: `生成 ${pages} 页左右大纲`, data: { pages, outline } }
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'ppt_slides',
    description: '按大纲生成 PPT（大纲以 # 标题分节、- 列表为要点）。',
    parameters: {
      type: 'object',
      properties: {
        outline: { type: 'string', description: '大纲（# 标题分节、- 要点）' },
        template: { type: 'string', description: '可选企业母版名（留空用内置）' },
        output: { type: 'string', description: '输出 .pptx 路径' },
      },
      required: ['outline', 'output'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const outline = needString(args, 'outline', '大纲')
      const output = needString(args, 'output', '输出路径')
      const template = (args as Record<string, unknown>)?.template
      return generatePpt(outline, output, typeof template === 'string' ? template : undefined)
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'ppt_notes',
    description: '为现有 PPT 每页生成演讲备注。',
    parameters: {
      type: 'object',
      properties: { pptx: { type: 'string', description: 'PPT 路径' } },
      required: ['pptx'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const path = needString(args, 'pptx', 'PPT 路径')
      const extracted = await extractPpt(path)
      const slides = (extracted.data?.slides as Array<{ page: number; title: string; bullets: string[] }>) ?? []
      const notes = await generateText({
        system: '你是演讲备注助手。为每页 PPT 写 2-3 句演讲提示，按“第N页：…”分行输出，口语化、直接可用。',
        prompt: slides.map((s) => `第${s.page}页：${s.title}${s.bullets.length ? '；要点：' + s.bullets.join('、') : ''}`).join('\n'),
        maxTokens: 1536,
      })
      return { ok: true, message: `已生成 ${slides.length} 页备注`, data: { notes } }
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'extract_ppt_points',
    description: '提炼现有 PPT 的核心观点（每页标题 + 要点）。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      return extractPpt(needString(args, 'path', 'PPT 路径'))
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
]
