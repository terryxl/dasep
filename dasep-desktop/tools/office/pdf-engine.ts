/**
 * pdf-engine —— 9 技能 PDF 工具的真实后端（pdf-tool）。
 *
 * 归口：dasep-desktop 自有引擎（不依赖 dasep-doc-engine，后者留给知识库）。
 * 依赖：pdf-lib（拆分/合并/旋转/抽图，纯 JS）+ pdfjs-dist（抽文本/表格，Node 主线程即可）。
 * 安全：**禁止自动修改加密 PDF**——pdf-lib load 默认拒载加密文档，遇加密直接报错不改文件。
 * OCR：按当前口径「先不做」——pdf_parse_ocr 仅抽取文本层；纯扫描页（无文本层）返回明确提示。
 *
 * 类型说明：pdfjs-dist 的 `.mjs` 入口无 TS 声明，这里用结构化最小接口 + 显式 cast，
 * 不引 vendor 类型（对齐 tools/office 惯例）。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { PDFDocument, PDFRawStream, PDFName, PDFDict, degrees } from 'pdf-lib'
import type { PDFPage } from 'pdf-lib'

/** 统一结果包裹（工具 execute 直接返回，render 会 JSON 化）。 */
export interface PdfResult {
  ok: boolean
  message: string
  /** 产出文件 / 提取内容等结构化信息。 */
  data?: Record<string, unknown>
}

function readBytes(path: string): Uint8Array {
  // pdfjs-dist 明确拒绝 Buffer，要求纯 Uint8Array：`new Uint8Array(buffer)` 复制成纯数组。
  return new Uint8Array(readFileSync(path))
}

/* ─────────────────────────── pdf-lib：拆分 / 合并 / 旋转 ─────────────────────────── */

/** 按 1 起页码拆 PDF 为一份（多组可用多次调用）。 */
export async function splitPdf(path: string, pages: number[], output: string): Promise<PdfResult> {
  const src = await PDFDocument.load(readBytes(path)) // 加密会自动拒绝
  const out = await PDFDocument.create()
  const indices = [...new Set(pages)].filter((p) => p >= 1 && p <= src.getPageCount())
  if (indices.length === 0) throw new Error(`页码越界：${JSON.stringify(pages)}（共 ${src.getPageCount()} 页）`)
  const copied = await out.copyPages(src, indices.map((p) => p - 1))
  copied.forEach((pg) => out.addPage(pg))
  writeFileSync(output, await out.save())
  return { ok: true, message: `已拆出 ${indices.length} 页 → ${output}`, data: { pages: indices, output } }
}

/** 合并多份 PDF 为一份。 */
export async function mergePdf(paths: string[], output: string): Promise<PdfResult> {
  const out = await PDFDocument.create()
  let total = 0
  for (const p of paths) {
    const src = await PDFDocument.load(readBytes(p))
    const copied = await out.copyPages(src, src.getPageIndices())
    copied.forEach((pg) => out.addPage(pg))
    total += src.getPageCount()
  }
  writeFileSync(output, await out.save())
  return { ok: true, message: `已合并 ${paths.length} 份 / ${total} 页 → ${output}`, data: { files: paths, pages: total, output } }
}

/** 旋转指定页（度；改 /Rotate，多数阅读器按此显示）。 */
export async function rotatePdf(path: string, pages: number[], angle: number, output: string): Promise<PdfResult> {
  const doc = await PDFDocument.load(readBytes(path))
  const chosen = [...new Set(pages)].filter((p) => p >= 1 && p <= doc.getPageCount())
  if (chosen.length === 0) throw new Error(`页码越界：${JSON.stringify(pages)}（共 ${doc.getPageCount()} 页）`)
  const deg = degrees(((angle % 360) + 360) % 360)
  for (const p of chosen) doc.getPage(p - 1).setRotation(deg)
  writeFileSync(output, await doc.save())
  return { ok: true, message: `已旋转 ${chosen.length} 页 ${angle}° → ${output}`, data: { pages: chosen, angle, output } }
}

/** 提取 PDF 内嵌图片到目录（按 XObject 原始流写文件；DCT→jpg / JPX→jp2 / 其他→bin）。 */
export async function extractImages(path: string, outputDir: string): Promise<PdfResult> {
  const doc = await PDFDocument.load(readBytes(path))
  mkdirSync(outputDir, { recursive: true })
  let n = 0
  const pages = doc.getPages()
  for (let pi = 0; pi < pages.length; pi++) {
    const page = pages[pi]
    const resources = (page as PDFPage).node.Resources() as PDFDict | undefined
    if (!resources) continue
    const xobj = resources.lookup(PDFName.of('XObject')) as PDFDict | undefined
    if (!(xobj instanceof PDFDict)) continue
    for (const [name, ref] of xobj.entries()) {
      const obj = xobj.lookup(name)
      if (!(obj instanceof PDFRawStream)) continue
      const subtype = obj.dict.lookup(PDFName.of('Subtype'))
      if (subtype !== PDFName.of('Image')) continue
      const filter = obj.dict.lookup(PDFName.of('Filter'))
      let ext = 'bin'
      if (filter === PDFName.of('DCTDecode')) ext = 'jpg'
      else if (filter === PDFName.of('JPXDecode')) ext = 'jp2'
      const key = `p${pi + 1}_${name.toString().replace(/^Im/, 'im')}`
      writeFileSync(join(outputDir, `${key}.${ext}`), obj.contents)
      n++
    }
  }
  return { ok: true, message: `提取 ${n} 张图片 → ${outputDir}`, data: { count: n, outputDir } }
}

/* ─────────────────────── pdfjs-dist：抽文本 / 表格 / 文本层 ─────────────────────── */

/** pdfjs 文本项（最小面）。 */
interface PdfJsTextItem {
  str?: string
  transform?: number[]
}

/** pdfjs 页面（最小面）。 */
interface PdfJsPage {
  getTextContent(): Promise<{ items: PdfJsTextItem[] }>
}

/** pdfjs 文档（最小面）。 */
interface PdfJsDoc {
  numPages: number
  getPage(n: number): Promise<PdfJsPage>
}

/** pdfjs 模块入口（最小面）。 */
interface PdfJsModule {
  getDocument(data: unknown): { promise: Promise<PdfJsDoc> }
}

/** 动态加载 pdfjs（Node 主线程，免 worker；legacy 优先）。 */
async function loadPdfJs(): Promise<PdfJsModule> {
  try {
    return (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfJsModule
  } catch {
    // pdfjs-dist 的 build/pdf.mjs 无随包声明，此处显式 cast（类型已由 PdfJsModule 兜底）
    // @ts-expect-error -- 缺声明，见 loadPdfJs 注释
    return (await import('pdfjs-dist/build/pdf.mjs')) as unknown as PdfJsModule
  }
}

/** 抽取全文（每页一段）。 */
export async function extractText(path: string): Promise<PdfResult> {
  const { getDocument } = await loadPdfJs()
  const doc = await getDocument({ data: readBytes(path), isEvalSupported: false, useSystemFonts: true }).promise
  const parts: string[] = []
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i)
    const tc = await page.getTextContent()
    parts.push(tc.items.map((it: PdfJsTextItem) => it.str ?? '').join(''))
  }
  const text = parts.join('\n\n')
  return { ok: true, message: `抽取 ${doc.numPages} 页文本`, data: { pages: doc.numPages, text } }
}

/**
 * 抽取表格：按页内文本项的 y 分组为行、x 间隙拆列（基础启发式）。
 * 返回 { pages: Array<{ page, rows: string[][] }> }。
 */
export async function extractTable(path: string): Promise<PdfResult> {
  const { getDocument } = await loadPdfJs()
  const doc = await getDocument({ data: readBytes(path), isEvalSupported: false, useSystemFonts: true }).promise
  const pagesOut: Array<{ page: number; rows: string[][] }> = []
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i)
    const tc = await page.getTextContent()
    type Item = { str: string; transform?: number[] }
    const items: Item[] = (tc.items as Item[]).filter((it: Item) => it.str && it.str.trim())
    // 按 y（transform[5]）聚类成行，行内按 x（transform[4]）排序，大空隙断列。
    const rowsMap = new Map<number, Item[]>()
    for (const it of items) {
      const y = Math.round(it.transform?.[5] ?? 0)
      if (!rowsMap.has(y)) rowsMap.set(y, [])
      rowsMap.get(y)!.push(it)
    }
    const rows: string[][] = []
    for (const [, rowItems] of [...rowsMap.entries()].sort((a, b) => b[0] - a[0])) {
      rowItems.sort((a, b) => (a.transform?.[4] ?? 0) - (b.transform?.[4] ?? 0))
      // 按 x 间隙拆列（阈值 8pt）
      const cells: string[] = []
      let cell = rowItems[0].str
      let prevX = rowItems[0].transform?.[4] ?? 0
      for (let j = 1; j < rowItems.length; j++) {
        const x = rowItems[j].transform?.[4] ?? 0
        if (x - prevX > 8) { cells.push(cell); cell = '' }
        cell += rowItems[j].str
        prevX = x
      }
      cells.push(cell)
      rows.push(cells)
    }
    pagesOut.push({ page: i, rows })
  }
  return { ok: true, message: `抽取 ${doc.numPages} 页表格（启发式）`, data: { pages: pagesOut } }
}

/**
 * 文本层提取（pdf_parse_ocr 用）：有文本层的 PDF 直接出文本；
 * 纯扫描页（该页无文本）标注「需 OCR（暂未启用）」，不伪造结果。
 */
export async function parseOcrText(path: string): Promise<PdfResult> {
  const { getDocument } = await loadPdfJs()
  const doc = await getDocument({ data: readBytes(path), isEvalSupported: false, useSystemFonts: true }).promise
  const scanned: number[] = []
  const parts: string[] = []
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i)
    const tc = await page.getTextContent()
    const text = tc.items.map((it: PdfJsTextItem) => it.str ?? '').join('').trim()
    if (text.length === 0) scanned.push(i)
    parts.push(text)
  }
  return {
    ok: true,
    message: scanned.length > 0
      ? `第 ${scanned.join(',')} 页为纯扫描页：OCR 暂未启用，请先用 pdf_extract_text 或后续接入 OCR`
      : `已提取 ${doc.numPages} 页文本（含文本层）`,
    data: { scannedPages: scanned, pages: doc.numPages, text: parts.join('\n\n') },
  }
}
