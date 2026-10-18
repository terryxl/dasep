/**
 * docx-engine —— docx 技能的真实后端（新建 / 读取 / 批量替换 / 模板填充 / 目录 / 修订对比 / 导出）。
 *
 * 归口：dasep-desktop 自有引擎（不依赖 dasep-doc-engine）。依赖 docx + mammoth + jszip。
 * 安全：word_batch_replace / word_template_fill / word_toc_generate 是**写操作**（workspace-write），
 * 由 skill-guard 按权限矩阵放行；替换/模板/目录均基于 OOXML 文本节点操作，不触碰样式骨架。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, extname, basename } from 'node:path'
import JSZip from 'jszip'
import {
  Document, Packer, Paragraph, TextRun, HeadingLevel,
  Table, TableRow, TableCell, WidthType,
} from 'docx'

export interface DocxResult {
  ok: boolean
  message: string
  data?: Record<string, unknown>
}

/* ───────────────────────────── 读取 ───────────────────────────── */

/** docx → 纯文本（mammoth extractRawText）。 */
export async function readDocxText(path: string): Promise<string> {
  const mammoth = await import('mammoth')
  const result = await mammoth.extractRawText({ path })
  return result.value.trim()
}

/* ─────────────────────────── 新建（md 子集 → docx）─────────────────────────── */

interface Block {
  kind: 'heading' | 'para' | 'bullet' | 'numbered' | 'table' | 'blank'
  level?: number
  text?: string
  rows?: string[][]
}

/** 把 markdown 子集（# 标题 / - * 列表 / 1. 列表 / | 表格 / 普通段落）解析成块。 */
function parseBlocks(content: string): Block[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0
  const peekIsTable = (j: number) => j < lines.length && /^\s*\|/.test(lines[j])
  while (i < lines.length) {
    const line = lines[i]
    const m = /^(#{1,6})\s+(.*)$/.exec(line)
    if (m) { blocks.push({ kind: 'heading', level: m[1].length, text: m[2] }); i++; continue }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) { items.push(lines[i].replace(/^\s*[-*]\s+/, '')); i++ }
      blocks.push(...items.map((t) => ({ kind: 'bullet' as const, text: t })))
      continue
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) { items.push(lines[i].replace(/^\s*\d+[.)]\s+/, '')); i++ }
      blocks.push(...items.map((t) => ({ kind: 'numbered' as const, text: t })))
      continue
    }
    if (peekIsTable(i)) {
      const rows: string[][] = []
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        const cells = lines[i].split('|').slice(1, -1).map((c) => c.trim())
        if (!cells.every((c) => /^:?-+:?$/.test(c))) rows.push(cells) // 跳过分隔行
        i++
      }
      blocks.push({ kind: 'table', rows })
      continue
    }
    if (line.trim() === '') { blocks.push({ kind: 'blank' }); i++; continue }
    blocks.push({ kind: 'para', text: line })
    i++
  }
  return blocks
}

/** 简化 md：把 **粗** *斜* 转成对应 TextRun 片段。 */
function textRuns(text: string): TextRun[] {
  const runs: TextRun[] = []
  const re = /(\*\*[^*]+\*\*|\*[^*]+\*)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) runs.push(new TextRun({ text: text.slice(last, m.index) }))
    const tok = m[0]
    if (tok.startsWith('**')) runs.push(new TextRun({ text: tok.slice(2, -2), bold: true }))
    else runs.push(new TextRun({ text: tok.slice(1, -1), italics: true }))
    last = m.index + tok.length
  }
  if (last < text.length) runs.push(new TextRun({ text: text.slice(last) }))
  return runs.length > 0 ? runs : [new TextRun({ text })]
}

type DocHeading = 'Heading1' | 'Heading2' | 'Heading3' | 'Heading4' | 'Heading5' | 'Heading6'
const HEADING_LEVELS: Record<number, DocHeading> = {
  1: 'Heading1', 2: 'Heading2', 3: 'Heading3', 4: 'Heading4', 5: 'Heading5', 6: 'Heading6',
}
function blockToParagraphs(b: Block): (Paragraph | Table)[] {
  switch (b.kind) {
    case 'heading':
      return [new Paragraph({ heading: HEADING_LEVELS[b.level ?? 1] ?? 'Heading1', children: textRuns(b.text ?? '') })]
    case 'bullet':
      return [new Paragraph({ bullet: { level: 0 }, children: textRuns(b.text ?? '') })]
    case 'numbered':
      return [new Paragraph({ numbering: { reference: 'doc-list', level: 0 }, children: textRuns(b.text ?? '') })]
    case 'para':
      return [new Paragraph({ children: textRuns(b.text ?? '') })]
    case 'table': {
      const rows = (b.rows ?? []).map((cells) => {
        const cellPct = Math.max(cells.length, 1)
        return new TableRow({
          tableHeader: false,
          children: cells.map((c) => new TableCell({
            width: { size: 100 / cellPct, type: WidthType.PERCENTAGE },
            children: [new Paragraph(c)],
          })),
        })
      })
      return [new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows })]
    }
    default:
      return []
  }
}

/** 新建 docx；template 为可选的企业模板（同名 docx 路径存在时，取其正文作为前置段落）。 */
export async function createDocx(output: string, content: string, template?: string): Promise<DocxResult> {
  const blocks = parseBlocks(content)
  const children: (Paragraph | Table)[] = []
  if (template && existsSync(template) && extname(template).toLowerCase() === '.docx') {
    const tpl = await readDocxText(template)
    children.push(new Paragraph({ heading: HeadingLevel.TITLE, children: textRuns(basename(template, '.docx')) }))
    children.push(new Paragraph(tpl))
    children.push(new Paragraph(''))
  }
  for (const b of blocks) children.push(...blockToParagraphs(b))
  const doc = new Document({
    numbering: { config: [{ reference: 'doc-list', levels: [{ level: 0, format: 'decimal', text: '%1.', alignment: 'start' }] }] },
    sections: [{ children }],
  })
  const buffer = await Packer.toBuffer(doc)
  writeFileSync(output, buffer)
  return { ok: true, message: `已生成 Word → ${output}`, data: { output } }
}

/* ─────────────────── OOXML 文本操作（jszip：替换 / 模板 / 目录）─────────────────── */

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

async function readDocumentXml(path: string): Promise<{ zip: JSZip; xml: string }> {
  const data = readFileSync(path)
  const zip = await JSZip.loadAsync(data)
  const xml = await zip.file('word/document.xml')!.async('string')
  return { zip, xml }
}

async function writeDocumentXml(zip: JSZip, path: string, xml: string): Promise<void> {
  zip.file('word/document.xml', xml)
  const out = await zip.generateAsync({ type: 'nodebuffer' })
  writeFileSync(path, out)
}

/** 批量替换（in-place；key/value 均做 XML 转义后匹配文本节点）。 */
export async function batchReplaceDocx(path: string, replacements: Record<string, string>): Promise<DocxResult> {
  const { zip, xml } = await readDocumentXml(path)
  let result = xml
  let count = 0
  for (const [k, v] of Object.entries(replacements)) {
    const key = escapeXml(k)
    if (!result.includes(key)) continue
    result = result.split(key).join(escapeXml(v))
    count++
  }
  await writeDocumentXml(zip, path, result)
  return { ok: true, message: `已替换 ${count} 个词条 → ${path}`, data: { replacements: count, output: path } }
}

/** 模板填充：替换 {{字段}} / {字段} 占位，输出到 `<template>-filled.docx`。 */
export async function templateFillDocx(templatePath: string, fields: Record<string, string>): Promise<DocxResult> {
  const { zip, xml } = await readDocumentXml(templatePath)
  let result = xml
  let count = 0
  for (const [k, v] of Object.entries(fields)) {
    for (const pat of [`{{${k}}}`, `{${k}}`]) {
      const key = escapeXml(pat)
      if (!result.includes(key)) continue
      result = result.split(key).join(escapeXml(v))
      count++
    }
  }
  const output = templatePath.replace(/\.docx$/i, '-filled.docx')
  await writeDocumentXml(zip, output, result)
  return { ok: true, message: `已填充 ${count} 个字段 → ${output}`, data: { fields: count, output } }
}

/** 解析 docx 标题（pStyle=HeadingN 的 <w:t> 文本），返回层级化标题。 */
function parseHeadings(xml: string): Array<{ level: number; text: string }> {
  const heads: Array<{ level: number; text: string }> = []
  // 匹配 <w:p>...</w:p>，内含 pStyle HeadingN
  const paraRe = /<w:p\b[\s\S]*?<\/w:p>/g
  for (const m of xml.match(paraRe) ?? []) {
    const style = /<w:pStyle w:val="Heading(\d+)"\s*\/>/.exec(m)
    if (!style) continue
    const text = [...m.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)].map((t) => t[1]).join('').trim()
    if (text !== '') heads.push({ level: Number(style[1]), text })
  }
  return heads
}

/** 生成目录：把标题清单插到正文开头（<w:body> 之后，合法位置）。 */
export async function tocGenerateDocx(path: string): Promise<DocxResult> {
  const { zip, xml } = await readDocumentXml(path)
  const heads = parseHeadings(xml)
  if (heads.length === 0) throw new Error('文档未检测到标题（Heading1..6），无法生成目录')
  const lines = heads.map((h) => '  '.repeat(h.level - 1) + h.text)
  const tocParagraphs = [
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>目录</w:t></w:r></w:p>',
    ...lines.map((t) => `<w:p><w:r><w:t>${escapeXml(t)}</w:t></w:r></w:p>`),
    '<w:p><w:r><w:t></w:t></w:r></w:p>',
  ].join('')
  const result = xml.replace(/<w:body>/, `<w:body>${tocParagraphs}`)
  await writeDocumentXml(zip, path, result)
  return { ok: true, message: `已生成 ${heads.length} 条目录 → ${path}`, data: { entries: heads.length, output: path } }
}

/* ───────────────────────────── 修订对比（LCS diff）──────────────────────────── */

/** 行级 LCS diff：返回 增 / 删 / 改 摘要。 */
export async function revisionCompareDocx(base: string, target: string): Promise<DocxResult> {
  const a = (await readDocxText(base)).split('\n').filter((l) => l.trim() !== '')
  const b = (await readDocxText(target)).split('\n').filter((l) => l.trim() !== '')
  // 最长公共子序列（LCS）DP
  const n = a.length, m = b.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  const added: string[] = [], removed: string[] = []
  let i = 0, j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) { i++; j++ }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { removed.push(a[i]); i++ }
    else { added.push(b[j]); j++ }
  }
  while (i < n) removed.push(a[i++])
  while (j < m) added.push(b[j++])
  return {
    ok: true,
    message: `对比完成：+${added.length} / -${removed.length} 行`,
    data: { addedLines: added, removedLines: removed, added: added.length, removed: removed.length },
  }
}

/* ───────────────────────────── 导出 / 合并 ───────────────────────────── */

/** 多文档合并/导出：读全部为文本，按 format 处理（docx→生成合并 docx，text→拼接文本）。 */
export async function exportDocx(paths: string[], format: string, output?: string): Promise<DocxResult> {
  const texts: string[] = []
  for (const p of paths) {
    const ext = extname(p).toLowerCase()
    texts.push(ext === '.docx' ? await readDocxText(p) : readFileSync(p, 'utf8'))
  }
  const merged = texts.join('\n\n')
  if ((format || '').toLowerCase() === 'docx') {
    if (!output) throw new Error('导出为 docx 需要 output 输出路径')
    await createDocx(output, merged)
    return { ok: true, message: `已合并 ${paths.length} 份文档 → ${output}`, data: { output } }
  }
  return { ok: true, message: `已合并 ${paths.length} 份文档（纯文本）`, data: { text: merged } }
}
