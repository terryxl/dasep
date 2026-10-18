/**
 * doc-extract —— 共享文档文本抽取器（doc-summary / office-translate / ppt 提炼 复用）。
 *
 * 按扩展名分发：.pdf → pdf-engine（pdfjs）；.docx → mammoth；.pptx → jszip 解析 a:t；
 * .md/.txt/.csv 等 → 直接 UTF-8 读取；也支持内联 text（不走文件系统）。
 * 归口：dasep-desktop 自有解析，不依赖 dasep-doc-engine（后者留给知识库）。
 */
import { readFileSync, existsSync } from 'node:fs'
import { extname, basename } from 'node:path'
import { extractText as pdfExtractText } from './pdf-engine.ts'

export interface ExtractedDoc {
  /** 来源名（内联为 'inline'，文件为 basename）。 */
  name: string
  text: string
}

/** 解析单篇文档（path 与 text 二选一；path 优先）。 */
export async function extractDocText(input: { path?: string; text?: string }): Promise<ExtractedDoc> {
  if (typeof input.text === 'string' && input.text.trim() !== '') return { name: 'inline', text: input.text }
  const p = input.path
  if (typeof p !== 'string' || p === '') throw new Error('缺少文档路径或内联文本')
  if (!existsSync(p)) throw new Error(`文档不存在：${p}`)
  const ext = extname(p).toLowerCase()
  switch (ext) {
    case '.pdf': {
      const r = await pdfExtractText(p)
      return { name: basename(p), text: (r.data?.text as string) ?? '' }
    }
    case '.docx':
      return { name: basename(p), text: await extractDocxText(p) }
    case '.pptx':
      return { name: basename(p), text: await extractPptxText(p) }
    default:
      return { name: basename(p), text: readFileSync(p, 'utf8') }
  }
}

/** 批量抽取：逐篇解析，失败单篇不拖垮整体（错误并入 text 前缀）。 */
export async function extractDocs(inputs: Array<{ path?: string; text?: string }>): Promise<ExtractedDoc[]> {
  const out: ExtractedDoc[] = []
  for (const item of inputs) {
    try {
      out.push(await extractDocText(item))
    } catch (error) {
      out.push({
        name: item.path ?? 'inline',
        text: `[解析失败] ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
  return out
}

/** docx → 纯文本（mammoth extractRawText）。 */
async function extractDocxText(path: string): Promise<string> {
  const mammoth = await import('mammoth')
  const result = await mammoth.extractRawText({ path })
  return result.value
}

/** pptx → 每页文本（jszip 解析 slide xml 里的 <a:t> 文本节点）。 */
async function extractPptxText(path: string): Promise<string> {
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(readFileSync(path))
  const slideNames = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => slideNum(a) - slideNum(b))
  const parts: string[] = []
  for (const name of slideNames) {
    const xml = await zip.file(name)!.async('string')
    const texts = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)]
      .map((m) => m[1].trim())
      .filter((t) => t !== '')
    if (texts.length > 0) parts.push(texts.join(' | '))
  }
  return parts.join('\n')
}

function slideNum(name: string): number {
  const m = /slide(\d+)\.xml$/.exec(name)
  return m ? Number(m[1]) : 0
}
