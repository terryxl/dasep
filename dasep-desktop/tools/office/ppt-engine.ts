/**
 * ppt-engine —— ppt-maker 技能的真实后端。
 *
 * 归口：dasep-desktop 自有引擎。生成用 pptxgenjs（按大纲 → 幻灯片）；
 * 提炼用 jszip 解析 slide xml 的 <a:t> 文本。
 */
import { readFileSync, writeFileSync } from 'node:fs'

export interface PptResult {
  ok: boolean
  message: string
  data?: Record<string, unknown>
}

/** 解析 pptx：返回每页 { page, title, bullets }。 */
export async function extractPpt(path: string): Promise<PptResult> {
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(readFileSync(path))
  const slideNames = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => slideNum(a) - slideNum(b))
  const slides: Array<{ page: number; title: string; bullets: string[] }> = []
  for (const name of slideNames) {
    const xml = await zip.file(name)!.async('string')
    const texts = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => m[1].trim()).filter((t) => t !== '')
    if (texts.length === 0) continue
    // 跳过页脚计数器（如 "1 / 2"），把它当页眉而非标题
    let titleIdx = 0
    while (titleIdx < texts.length && /^\d+\s*\/\s*\d+$/.test(texts[titleIdx])) titleIdx++
    if (titleIdx >= texts.length) continue
    const title = texts[titleIdx]
    const bullets = texts.filter((_, idx) => idx !== titleIdx)
    slides.push({ page: slideNum(name), title, bullets })
  }
  return { ok: true, message: `提炼 ${slides.length} 页核心观点`, data: { slides } }
}

/** 大纲文本（# 标题或空行分节；每节首行为标题，其余为要点）→ 幻灯片数组。 */
function parseOutline(outline: string): Array<{ title: string; bullets: string[] }> {
  const slides: Array<{ title: string; bullets: string[] }> = []
  let current: { title: string; bullets: string[] } | null = null
  const push = () => { if (current) { slides.push(current); current = null } }
  for (const rawLine of outline.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim()
    if (line === '') { push(); continue }
    const heading = /^#{1,3}\s+(.*)$/.exec(line)
    if (heading) { push(); current = { title: heading[1], bullets: [] }; continue }
    // 新的分节：上一个已有要点，且此行不是要点
    const isBullet = /^[-*•]\s+/.test(line) || /^\d+[.)]\s+/.test(line)
    if (current === null || (!isBullet && current.bullets.length > 0)) {
      push()
      current = { title: line, bullets: [] }
    } else {
      current.bullets.push(line.replace(/^[-*•]\s+/, '').replace(/^\d+[.)]\s+/, ''))
    }
  }
  push()
  return slides
}

/** 按大纲生成 .pptx；template 为企业母版（可留空，用内置简洁版式）。 */
export async function generatePpt(outline: string, output: string, template?: string): Promise<PptResult> {
  const PptxGenJS = (await import('pptxgenjs')).default
  const slides = parseOutline(outline)
  if (slides.length === 0) throw new Error('大纲为空：未解析到任何幻灯片')
  const pptx = new PptxGenJS()
  pptx.defineLayout({ name: 'WIDE', width: 13.33, height: 7.5 })
  pptx.layout = 'WIDE'
  const accent = { color: '1F4E79' }
  for (const [i, s] of slides.entries()) {
    const slide = pptx.addSlide()
    slide.background = { color: 'FFFFFF' }
    slide.addText(`${i + 1} / ${slides.length}`, { x: 0.6, y: 0.2, w: 1.5, h: 0.3, fontSize: 10, color: '999999' })
    slide.addText(s.title, { x: 0.6, y: 0.6, w: 12, h: 1.0, fontSize: 30, bold: true, color: accent.color })
    slide.addShape(pptx.ShapeType.line, { x: 0.6, y: 1.7, w: 12, h: 0, line: { color: accent.color, width: 1.5 } })
    const bullets = s.bullets.length > 0 ? s.bullets : ['（本页无要点，请补充）']
    slide.addText(bullets.map((b) => `• ${b}`).join('\n'), {
      x: 0.8, y: 2.0, w: 11.7, h: 4.9, fontSize: 18,
      paraSpaceAfter: 12, color: '333333', valign: 'top',
    })
  }
  const buffer = await pptx.write({ outputType: 'nodebuffer' }) as unknown as Buffer
  writeFileSync(output, buffer)
  return { ok: true, message: `已生成 ${slides.length} 页 PPT → ${output}`, data: { output, slides: slides.length, template: template ?? 'builtin' } }
}

function slideNum(name: string): number {
  const m = /slide(\d+)\.xml$/.exec(name)
  return m ? Number(m[1]) : 0
}
