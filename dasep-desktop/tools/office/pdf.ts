/**
 * pdf-tool 技能工具：解析 OCR / 拆分 / 合并 / 提取表格文字 / 页面旋转 / 提取图片（workspace-write）。
 * 真实后端见 pdf-engine.ts（pdf-lib + pdfjs-dist）。安全：禁止自动修改加密 PDF（pdf-lib 拒载加密）。
 */
import { textOutput, WRITE_TIMEOUT_MS, type OfficeToolDefinition, type OfficeToolExec } from './types.ts'
import {
  splitPdf,
  mergePdf,
  rotatePdf,
  extractText,
  extractTable,
  extractImages,
  parseOcrText,
} from './pdf-engine.ts'

/** 从 args 里按字段名取必填字符串，缺/非字符串即抛错（DSH 已按 schema 校验，这里是双保险）。 */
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
function needNumberArray(args: unknown, key: string, label: string): number[] {
  const v = (args as Record<string, unknown>)?.[key]
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === 'number')) throw new Error(`缺少 ${label}（${key}）`)
  return v as number[]
}
function assertNotAborted(exec: OfficeToolExec | undefined): void {
  if (exec?.signal?.aborted) throw new Error('任务已取消')
}

export const tools: OfficeToolDefinition[] = [
  {
    name: 'pdf_parse_ocr',
    description: '扫描件 OCR 识别为文本（加密 PDF 拒绝）。有文本层直接出文本；纯扫描页返回 OCR 未启用提示。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => { assertNotAborted(exec); return parseOcrText(needString(args, 'path', 'PDF 路径')) },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'pdf_split',
    description: '按 1 起页码拆分 PDF 为一份（可多次调用拼多组页）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '源 PDF 路径' },
        pages: { type: 'array', items: { type: 'number' }, description: '目标页号（1 起）' },
        output: { type: 'string', description: '输出 PDF 路径' },
      },
      required: ['path', 'pages', 'output'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const path = needString(args, 'path', '源 PDF 路径')
      const pages = needNumberArray(args, 'pages', '页码')
      const output = needString(args, 'output', '输出路径')
      return splitPdf(path, pages, output)
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'pdf_merge',
    description: '合并多份 PDF 为一份。',
    parameters: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' } },
        output: { type: 'string', description: '输出路径' },
      },
      required: ['paths', 'output'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      return mergePdf(needStringArray(args, 'paths', 'PDF 列表'), needString(args, 'output', '输出路径'))
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'pdf_extract_table',
    description: '从 PDF 提取表格（按行/列启发式）。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => { assertNotAborted(exec); return extractTable(needString(args, 'path', 'PDF 路径')) },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'pdf_extract_text',
    description: '提取 PDF 纯文本。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => { assertNotAborted(exec); return extractText(needString(args, 'path', 'PDF 路径')) },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'pdf_page_rotate',
    description: '旋转指定页（加密 PDF 拒绝）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        pages: { type: 'array', items: { type: 'number' } },
        angle: { enum: [90, 180, 270] },
        output: { type: 'string', description: '输出路径' },
      },
      required: ['path', 'pages', 'angle', 'output'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const path = needString(args, 'path', 'PDF 路径')
      const pages = needNumberArray(args, 'pages', '页码')
      const angle = Number((args as Record<string, unknown>)?.angle)
      if (![90, 180, 270].includes(angle)) throw new Error('angle 须为 90/180/270')
      return rotatePdf(path, pages, angle, needString(args, 'output', '输出路径'))
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'pdf_extract_image',
    description: '从 PDF 提取图片资源到目录。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        outputDir: { type: 'string', description: '输出目录（自动创建）' },
      },
      required: ['path', 'outputDir'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      return extractImages(needString(args, 'path', 'PDF 路径'), needString(args, 'outputDir', '输出目录'))
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
]
