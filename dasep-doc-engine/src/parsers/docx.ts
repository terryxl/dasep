/** DOCX 解析：mammoth 转 html → markdown。 */

import { readFile } from 'node:fs/promises'
import mammoth from 'mammoth'
import { htmlToMarkdown } from './html-to-md.ts'

export async function parseDocx(filePath: string): Promise<string> {
    const buffer = await readFile(filePath)
    const { value: html } = await mammoth.convertToHtml({ buffer })
    return htmlToMarkdown(html)
}
