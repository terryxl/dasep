/**
 * 纯文本类解析：txt / md / markdown / log / csv / json / code。
 *
 * txt/md 原样作为 markdown；code 包成代码块；json 包成 ```json；csv 转 markdown 表格。
 */

import { readFile } from 'node:fs/promises'
import type { DocumentType } from '@dasep-ai/common'

export async function parseText(filePath: string, type: DocumentType): Promise<string> {
    const raw = await readFile(filePath, 'utf-8')
    switch (type) {
        case 'code':
            return '```\n' + raw + '\n```'
        case 'json':
            return '```json\n' + raw + '\n```'
        case 'csv':
            return csvToMarkdown(raw)
        case 'md':
            return raw
        default: // txt / log
            return raw
    }
}

function csvToMarkdown(csv: string): string {
    const rows = csv.split(/\r?\n/).filter((r) => r.trim() !== '')
    if (rows.length === 0) return ''
    const cells = (line: string): string[] => line.split(',').map((c) => c.trim())
    const header = cells(rows[0])
    const lines: string[] = [
        `| ${header.join(' | ')} |`,
        `| ${header.map(() => '---').join(' | ')} |`,
        ...rows.slice(1).map((r) => `| ${cells(r).join(' | ')} |`),
    ]
    return lines.join('\n')
}
