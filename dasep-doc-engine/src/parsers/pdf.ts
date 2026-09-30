/** PDF 文本型解析：pdfjs-dist（Mozilla 官方）提取文本层 → markdown 段落。
 *  扫描件 / 复杂版面不在本路径（走 image OCR 或可选 Python 增强）。 */

import { readFile } from 'node:fs/promises'

export async function parsePdf(filePath: string): Promise<string> {
    // 用 legacy 构建（Node 环境兼容，worker 走 fake worker）
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const data = new Uint8Array(await readFile(filePath))
    const doc = await pdfjs.getDocument({ data, isEvalSupported: false }).promise
    try {
        const pages: string[] = []
        for (let i = 1; i <= doc.numPages; i++) {
            const page = await doc.getPage(i)
            const content = await page.getTextContent()
            const text = content.items
                .map((it) => ((it as { str?: string }).str ?? '').trim())
                .filter((s) => s !== '')
                .join(' ')
            pages.push(text)
        }
        return pages.filter((t) => t.trim() !== '').join('\n\n')
    } finally {
        await doc.destroy()
    }
}
