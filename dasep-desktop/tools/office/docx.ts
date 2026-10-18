/**
 * docx 技能工具：Word 新建 / 读取 / 批量替换 / 模板填充 / 目录 / 修订对比 / 导出（workspace-write）。
 * 真实后端：docx-engine（docx + mammoth + jszip）。
 */
import { textOutput, WRITE_TIMEOUT_MS, type OfficeToolDefinition, type OfficeToolExec } from './types.ts'
import {
  createDocx, readDocxText, batchReplaceDocx, templateFillDocx,
  tocGenerateDocx, revisionCompareDocx, exportDocx,
} from './docx-engine.ts'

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
function needObject(args: unknown, key: string, label: string): Record<string, unknown> {
  const v = (args as Record<string, unknown>)?.[key]
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error(`缺少 ${label}（${key}）`)
  return v as Record<string, unknown>
}
function assertNotAborted(exec: OfficeToolExec | undefined): void {
  if (exec?.signal?.aborted) throw new Error('任务已取消')
}

export const tools: OfficeToolDefinition[] = [
  {
    name: 'word_create',
    description: '新建 Word 文档（markdown 子集：标题/列表/表格；可套企业模板）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '输出路径' },
        content: { type: 'string', description: '正文内容（markdown 或纯文本）' },
        template: { type: 'string', description: '可选企业模板 docx 路径' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const path = needString(args, 'path', '输出路径')
      const content = needString(args, 'content', '正文内容')
      const template = (args as Record<string, unknown>)?.template
      return createDocx(path, content, typeof template === 'string' ? template : undefined)
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'word_read',
    description: '读取 Word 文档内容（纯文本）。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const text = await readDocxText(needString(args, 'path', 'Word 路径'))
      return { ok: true, message: `读取成功（${text.length} 字符）`, data: { text } }
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'word_batch_replace',
    description: '批量替换 Word 文档中的文本（就地写回；需写权限）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '待修改 docx 路径（就地写回）' },
        replacements: { type: 'object', description: '原文本 → 新文本 映射' },
      },
      required: ['path', 'replacements'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const path = needString(args, 'path', 'Word 路径')
      const replacements = needObject(args, 'replacements', '替换映射') as Record<string, string>
      return batchReplaceDocx(path, replacements)
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'word_template_fill',
    description: '填充制式模板中的 {{字段}} / {字段} 占位，输出到 <模板名>-filled.docx。',
    parameters: {
      type: 'object',
      properties: {
        templatePath: { type: 'string' },
        fields: { type: 'object', description: '占位字段 → 值 映射' },
      },
      required: ['templatePath', 'fields'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const templatePath = needString(args, 'templatePath', '模板路径')
      const fields = needObject(args, 'fields', '字段映射') as Record<string, string>
      return templateFillDocx(templatePath, fields)
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'word_toc_generate',
    description: '为 Word 文档生成目录（检测 Heading1..6，插到正文开头）。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '待生成目录的 docx（就地写回）' } },
      required: ['path'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      return tocGenerateDocx(needString(args, 'path', 'Word 路径'))
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'word_revision_compare',
    description: '两份 Word 对比，标出增删行与变更摘要（行级 LCS diff）。',
    parameters: {
      type: 'object',
      properties: {
        base: { type: 'string', description: '基准版本路径' },
        target: { type: 'string', description: '对比版本路径' },
      },
      required: ['base', 'target'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      return revisionCompareDocx(needString(args, 'base', '基准路径'), needString(args, 'target', '对比路径'))
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'word_export',
    description: '导出 / 合并 Word 文档（format=docx 需 output；format=text 返回拼接文本）。',
    parameters: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: '待合并文档列表' },
        format: { type: 'string', description: '导出格式：docx | text' },
        output: { type: 'string', description: 'format=docx 时的输出路径' },
      },
      required: ['paths'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const paths = needStringArray(args, 'paths', '文档列表')
      const format = ((args as Record<string, unknown>)?.format as string) ?? 'text'
      const output = (args as Record<string, unknown>)?.output
      return exportDocx(paths, format, typeof output === 'string' && output !== '' ? output : undefined)
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
]
