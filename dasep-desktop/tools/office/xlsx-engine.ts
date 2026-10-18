/**
 * xlsx-engine —— xlsx-analyze 技能的真实后端（只读沙箱：不修改原始文件）。
 *
 * 归口：dasep-desktop 自有引擎，基于 SheetJS（xlsx）。提供读表 / 清洗建议 / 图表描述 /
 * 多表合并对比。sheet_query / sheet_formula 属 LLM 类，在 xlsx.ts 里接 llm 管道。
 */
import { readFileSync } from 'node:fs'
import * as XLSX from 'xlsx'

export interface SheetResult {
  ok: boolean
  message: string
  data?: Record<string, unknown>
}

/** 解析 workbook，按名称/下标选 sheet（缺省取第一个）。 */
function loadSheet(path: string, sheet?: string): { wb: XLSX.WorkBook; name: string; rows: unknown[][] } {
  // 用 XLSX.read(buffer) 而非 readFile：避免依赖 Node I/O 辅助在特定 build 下的导出差异。
  const wb = XLSX.read(readFileSync(path), { type: 'buffer', cellDates: false })
  let name: string
  if (sheet !== undefined && sheet !== '') {
    if (wb.SheetNames.includes(sheet)) name = sheet
    else {
      const idx = Number(sheet)
      if (Number.isInteger(idx) && idx >= 0 && idx < wb.SheetNames.length) name = wb.SheetNames[idx]
      else throw new Error(`工作表不存在：${sheet}（可选：${wb.SheetNames.join(', ')}）`)
    }
  } else {
    name = wb.SheetNames[0] ?? ''
  }
  if (name === '') throw new Error(`工作簿为空：${path}`)
  const ws = wb.Sheets[name]
  const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: null, blankrows: false })
  return { wb, name, rows }
}

/** 读表：输出行（首行表头）。 */
export function readSheet(path: string, sheet?: string): SheetResult {
  const { name, rows } = loadSheet(path, sheet)
  return {
    ok: true,
    message: `读取「${name}」${rows.length} 行`,
    data: { sheet: name, rows, rowCount: rows.length, columnCount: rows[0]?.length ?? 0 },
  }
}

/** 识别数值列中的异常（IQR 法）。 */
function numericOutliers(rows: unknown[][], col: number): Array<{ row: number; value: number }> {
  const values: number[] = []
  const positions: Array<{ row: number; value: number }> = []
  for (let r = 0; r < rows.length; r++) {
    const v = Number(rows[r]?.[col])
    if (rows[r]?.[col] !== null && rows[r]?.[col] !== undefined && Number.isFinite(v)) {
      values.push(v); positions.push({ row: r + 1, value: v })
    }
  }
  if (values.length < 4) return []
  const sorted = [...values].sort((a, b) => a - b)
  const q1 = sorted[Math.floor(sorted.length * 0.25)]
  const q3 = sorted[Math.floor(sorted.length * 0.75)]
  const iqr = q3 - q1
  const lo = q1 - 1.5 * iqr
  const hi = q3 + 1.5 * iqr
  const iqrHits = positions.filter((p) => p.value < lo || p.value > hi)
  // 小样本下 IQR 可能被异常值本身抬高（Q3 就是离群点），补 z-score（|z|>3）交叉识别。
  const mean = values.reduce((a, b) => a + b, 0) / values.length
  const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length)
  const zHits = sd === 0 ? [] : positions.filter((p) => Math.abs(p.value - mean) > 3 * sd)
  const byRow = new Map<number, { row: number; value: number }>()
  for (const h of [...iqrHits, ...zHits]) byRow.set(h.row, h)
  return [...byRow.values()].sort((a, b) => a.row - b.row)
}

/** 清洗建议：数值列异常值 + 空单元格 + 重复行（不写文件）。 */
export function cleanSheet(path: string, rules?: Record<string, unknown>): SheetResult {
  const { name, rows } = loadSheet(path)
  const header = (rows[0] ?? []) as unknown[]
  const suggestions: Array<{ type: string; col?: string; row?: number; detail: string }> = []
  // 数值列异常
  for (let c = 0; c < header.length; c++) {
    const outliers = numericOutliers(rows, c)
    if (outliers.length > 0) {
      const label = String(header[c] ?? `列${c + 1}`)
      suggestions.push({
        type: 'outlier',
        col: label,
        detail: `第 ${outliers.slice(0, 5).map((o) => o.row).join(',')} 行可能为异常值（IQR 法）`,
      })
    }
  }
  // 空单元格
  let empties = 0
  for (const r of rows) for (const cell of r) if (cell === null || cell === '' || cell === undefined) empties++
  if (empties > 0) suggestions.push({ type: 'empty-cell', detail: `共 ${empties} 个空单元格` })
  // 重复行（前 5 列）
  const seen = new Set<string>()
  let dupes = 0
  for (const r of rows) {
    const key = r.slice(0, 5).map((v) => String(v ?? '')).join('|')
    if (seen.has(key)) dupes++; else seen.add(key)
  }
  if (dupes > 0) suggestions.push({ type: 'duplicate-row', detail: `共 ${dupes} 行疑似重复` })
  return {
    ok: true,
    message: `识别出 ${suggestions.length} 项清洗建议（未修改原文件）`,
    data: { sheet: name, suggestions },
  }
}

/** 图表描述：推断图表类型 + 列统计 + 趋势结论。 */
export function chartDesc(path: string, range?: string): SheetResult {
  const { name, rows } = loadSheet(path)
  const header = (rows[0] ?? []) as unknown[]
  const stats: Array<{ col: string; type: string; count: number; sum?: number; avg?: number; min?: number; max?: number }> = []
  for (let c = 0; c < header.length; c++) {
    const label = String(header[c] ?? `列${c + 1}`)
    const nums: number[] = []
    let nonNull = 0
    for (let r = 1; r < rows.length; r++) {
      const v = rows[r]?.[c]
      if (v !== null && v !== undefined && v !== '') {
        nonNull++
        const n = Number(v)
        if (Number.isFinite(n)) nums.push(n)
      }
    }
    if (nums.length > 0) {
      const sum = nums.reduce((a, b) => a + b, 0)
      stats.push({
        col: label, type: 'numeric', count: nonNull,
        sum: round(sum), avg: round(sum / nums.length), min: round(Math.min(...nums)), max: round(Math.max(...nums)),
      })
    } else {
      stats.push({ col: label, type: 'categorical', count: nonNull })
    }
  }
  const numericCols = stats.filter((s) => s.type === 'numeric')
  const kind = numericCols.length >= 1 ? 'column/bar' : 'pie/text'
  const conclusion = numericCols.length >= 1
    ? `主要指标：${numericCols.map((s) => `${s.col}（合计 ${s.sum}，均 ${s.avg}）`).join('；')}`
    : `无数值列，适合用类别分布（饼图）展示`
  return {
    ok: true,
    message: `图表建议：${kind}（${name}，${rows.length} 行）`,
    data: { sheet: name, chartType: kind, axes: header.map(String), columns: stats, conclusion, range },
  }
}

function round(n: number): number { return Math.round(n * 100) / 100 }

/** 多表合并对比：按主键列 join，输出合并行 + 各表独有行。 */
export function mergeCompare(paths: string[], key?: string): SheetResult {
  const tables: Array<{ path: string; name: string; rows: unknown[][] }> = paths.map((p) => {
    const { name, rows } = loadSheet(p)
    return { path: p, name, rows }
  })
  // 统一表头（取第一份）
  const header = (tables[0].rows[0] ?? []) as unknown[]
  const keyIdx = key !== undefined ? header.indexOf(key) : -1
  const headerOk = keyIdx >= 0
  if (key !== undefined && keyIdx < 0) throw new Error(`主键列不存在：${key}`)

  if (!headerOk) {
    // 无主键：按行并排合并
    const merged = tables.map((t) => ({ path: t.path, sheet: t.name, rows: t.rows }))
    return { ok: true, message: `已合并 ${tables.length} 份表（无主键，按表列出）`, data: { merged } }
  }

  const keys = new Set<string>()
  const byKey = new Map<string, Array<{ path: string; row: unknown[] }>>()
  for (const t of tables) {
    for (let r = 1; r < t.rows.length; r++) {
      const row = t.rows[r]
      const k = String(row[keyIdx] ?? '')
      if (k === '') continue
      keys.add(k)
      if (!byKey.has(k)) byKey.set(k, [])
      byKey.get(k)!.push({ path: t.path, row })
    }
  }
  const mergedRows: Array<{ key: string; count: number; paths: string[] }> = [...keys].map((k) => ({
    key: k, count: byKey.get(k)!.length, paths: byKey.get(k)!.map((x) => x.path),
  }))
  return {
    ok: true,
    message: `合并 ${tables.length} 份表，主键「${key}」共 ${keys.size} 条`,
    data: { header, mergedRows, key },
  }
}
