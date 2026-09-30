/**
 * ODT 解析：ODF 文本文档（zip）→ markdown。
 *
 * 只读 `content.xml`：标题（`<text:h outline-level="N">`）转 markdown 标题，
 * 段落（`<text:p>`）转正文行。样式/表格内文本按段落顺序保留；其余（图片/元数据）不抽取。
 * 核心转 markdown 逻辑为纯函数（`parseOdtContentXml`），便于单测；文件解压薄封装在上层。
 */

import { readFile } from 'node:fs/promises'
import JSZip from 'jszip'
import { extractBlocks, extractBlocksWithLevel } from './xml-text.ts'

/** 纯函数：content.xml → markdown。 */
export function parseOdtContentXml(contentXml: string): string {
    const xml = contentXml.replace(/<(text:p|text:h)\s*\/>/g, '')
    const lines: string[] = []
    for (const { text, level } of extractBlocksWithLevel(xml, 'text:h')) {
        lines.push(`${'#'.repeat(Math.max(1, Math.min(6, level)))} ${text}`)
    }
    for (const text of extractBlocks(xml, 'text:p')) {
        lines.push(text)
    }
    return lines.join('\n\n') || '（空文本文档）'
}

/** 文件入口：解压 odt 后交给纯函数。 */
export async function parseOdt(filePath: string): Promise<string> {
    const buffer = await readFile(filePath)
    const zip = await JSZip.loadAsync(buffer)
    const entry = zip.file('content.xml')
    if (!entry) return '（空文本文档：缺少 content.xml）'
    return parseOdtContentXml(await entry.async('string'))
}
