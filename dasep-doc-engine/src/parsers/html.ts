/** HTML / XML 解析：去脚本样式，保留标题/列表/代码/表格结构 → markdown。 */

import { readFile } from 'node:fs/promises'
import { htmlToMarkdown } from './html-to-md.ts'

export async function parseHtml(filePath: string): Promise<string> {
    const raw = await readFile(filePath, 'utf-8')
    return htmlToMarkdown(raw)
}
