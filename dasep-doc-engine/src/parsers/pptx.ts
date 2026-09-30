/**
 * PPTX 解析：OOXML 演示文稿（zip）→ markdown。
 *
 * 只抽取文本内容：`ppt/slides/slideN.xml` 的段落（`<a:p>`）内文本（`<a:t>`），
 * 按 slide 顺序输出为 `## 幻灯片 N` 分节。图形/版式/备注不抽取（RAG 只关心文字）。
 * 核心转 markdown 逻辑为纯函数（`parsePptxSlides`），便于单测；文件解压薄封装在上层。
 */

import { readFile } from 'node:fs/promises'
import JSZip from 'jszip'
import { decodeXmlEntities } from './xml-text.ts'

const SLIDE_RE = /^ppt\/slides\/slide(\d+)\.xml$/

/** 纯函数：多个 slide XML → markdown（slide 名形如 `ppt/slides/slide1.xml`）。 */
export function parsePptxSlides(slides: Array<{ name: string; xml: string }>): string {
    const ordered = slides
        .filter((s) => SLIDE_RE.test(s.name))
        .sort((a, b) => {
            const na = Number(SLIDE_RE.exec(a.name)![1])
            const nb = Number(SLIDE_RE.exec(b.name)![1])
            return na - nb
        })

    const parts: string[] = []
    const blockRe = /<a:p\b([^>]*)>([\s\S]*?)<\/a:p>/g
    for (const { name, xml } of ordered) {
        // 清掉自闭合空段落，避免正则吞到错误闭合
        const cleaned = xml.replace(/<a:p\s*\/>/g, '')
        const paragraphs: string[] = []
        for (const m of cleaned.matchAll(blockRe)) {
            const text = [...m[2].matchAll(/<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>/g)]
                .map((x) => decodeXmlEntities(x[1]))
                .join('')
                .trim()
            if (text) paragraphs.push(text)
        }
        if (paragraphs.length === 0) continue
        const num = Number(SLIDE_RE.exec(name)![1])
        parts.push(`## 幻灯片 ${num}\n\n${paragraphs.join('\n\n')}`)
    }
    return parts.join('\n\n') || '（空演示文稿）'
}

/** 文件入口：解压 pptx 后交给纯函数。 */
export async function parsePptx(filePath: string): Promise<string> {
    const buffer = await readFile(filePath)
    const zip = await JSZip.loadAsync(buffer)
    const slides: Array<{ name: string; xml: string }> = []
    for (const name of Object.keys(zip.files)) {
        if (!SLIDE_RE.test(name)) continue
        slides.push({ name, xml: await zip.files[name].async('string') })
    }
    return parsePptxSlides(slides)
}
