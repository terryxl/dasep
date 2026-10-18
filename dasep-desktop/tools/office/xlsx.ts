/**
 * xlsx-analyze 技能工具：读表 / 自然语言查询 / 清洗 / 公式 / 图表描述 / 多表合并对比（只读沙箱）。
 * 约束：不修改原始文件。确定性能力走 xlsx-engine（SheetJS）；查询/公式走 LLM（llm.ts）。
 */
import { textOutput, READ_TIMEOUT_MS, type OfficeToolDefinition, type OfficeToolExec } from './types.ts'
import { readSheet, cleanSheet, chartDesc, mergeCompare } from './xlsx-engine.ts'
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

/** 把表读成紧凑行 JSON 供 LLM 查询。 */
function dataSummary(rows: unknown[][]): string {
  const preview = rows.slice(0, 30).map((r) => r.map((c) => String(c ?? '')).join('\t'))
  return `${rows.length} 行\n${preview.join('\n')}`
}

export const tools: OfficeToolDefinition[] = [
  {
    name: 'sheet_read',
    description: '读取 CSV / Excel 表格数据（首行表头，返回行数据）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        sheet: { type: 'string', description: '可选工作表名 / 下标' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      return readSheet(needString(args, 'path', '表格路径'), (args as Record<string, unknown>)?.sheet as string | undefined)
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
  {
    name: 'sheet_query',
    description: '自然语言查询数据（如「统计这个表销售额」）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        query: { type: 'string' },
      },
      required: ['path', 'query'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const path = needString(args, 'path', '表格路径')
      const query = needString(args, 'query', '查询描述')
      const read = readSheet(path)
      const rows = (read.data?.rows as unknown[][]) ?? []
      const answer = await generateText({
        system: '你是表格数据分析助手。根据给定的表格数据回答用户查询，只给结论与必要计算，不编造数据。',
        prompt: `表格数据（前 30 行）：\n${dataSummary(rows)}\n\n用户查询：${query}`,
        maxTokens: 1024,
      })
      return { ok: true, message: `查询完成`, data: { query, answer } }
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
  {
    name: 'sheet_clean',
    description: '识别并建议清洗异常值（IQR 异常 / 空单元格 / 重复行；不修改原文件）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        rules: { type: 'object', description: '可选清洗规则（预留）' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const rules = (args as Record<string, unknown>)?.rules
      return cleanSheet(needString(args, 'path', '表格路径'), typeof rules === 'object' && rules !== null ? rules as Record<string, unknown> : undefined)
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
  {
    name: 'sheet_formula',
    description: '按描述生成表格公式（返回公式字符串）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '可选：参考表路径（提供列上下文）' },
        spec: { type: 'string', description: '期望公式的自然语言描述' },
      },
      required: ['spec'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const spec = needString(args, 'spec', '公式描述')
      const path = (args as Record<string, unknown>)?.path
      let context = ''
      if (typeof path === 'string' && path !== '') {
        const read = readSheet(path)
        context = `\n表格列（首行表头）：${((read.data?.rows as unknown[][])?.[0] ?? []).map((c) => String(c)).join(', ')}`
      }
      const formula = await generateText({
        system: '你是 Excel 公式专家。根据描述输出一条有效的电子表格公式（如 SUMIF、VLOOKUP、IF 组合），只输出公式本身，不加解释、不加等号前缀前缀说明。',
        prompt: `需求：${spec}${context}`,
        maxTokens: 512,
      })
      return { ok: true, message: `生成公式`, data: { spec, formula } }
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
  {
    name: 'sheet_chart_desc',
    description: '根据数据输出图表描述（类型 / 轴 / 列统计 / 结论）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        range: { type: 'string', description: '可选单元格范围' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      return chartDesc(needString(args, 'path', '表格路径'), (args as Record<string, unknown>)?.range as string | undefined)
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
  {
    name: 'sheet_merge_compare',
    description: '多表合并与对比，输出合并行与各表差异。',
    parameters: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' } },
        key: { type: 'string', description: '合并主键列（可选）' },
      },
      required: ['paths'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      return mergeCompare(needStringArray(args, 'paths', '表格列表'), (args as Record<string, unknown>)?.key as string | undefined)
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
]
