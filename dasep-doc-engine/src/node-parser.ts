/**
 * Node 文档解析器（`IDocumentParser` 的 node 实现）。
 *
 * 按 `detectDocumentType` 分发到各子解析器，统一输出 markdown 中间态
 * （`DocumentParseResult`）。txt/md/code/csv/json 零依赖原生读；html→cheerio；
 * docx→mammoth；xlsx→exceljs；PDF 文本型→pdfjs-dist；图片/扫描件→tesseract.js。
 */

import { basename } from 'node:path'
import { stat } from 'node:fs/promises'
import {
    detectDocumentType,
    type DocumentParseResult,
    type DocumentType,
    type IDocumentParser,
} from '@dasep-ai/common'
import { parseText } from './parsers/text.ts'
import { parseHtml } from './parsers/html.ts'
import { parseDocx } from './parsers/docx.ts'
import { parseXlsx } from './parsers/xlsx.ts'
import { parsePdf } from './parsers/pdf.ts'
import { parseImage } from './parsers/image.ts'
import { parsePptx } from './parsers/pptx.ts'
import { parseOdt } from './parsers/odt.ts'

export class NodeDocumentParser implements IDocumentParser {
    readonly kind = 'node' as const

    canParse(filePath: string): boolean {
        return detectDocumentType(filePath) !== 'unknown'
    }

    async parse(filePath: string): Promise<DocumentParseResult> {
        const type = detectDocumentType(filePath)
        const s = await stat(filePath)
        const title = basename(filePath).replace(/\.[^.]+$/, '')
        const meta = { sourcePath: filePath, mtime: s.mtimeMs, size: s.size }

        switch (type) {
            case 'txt':
            case 'md':
            case 'code':
            case 'csv':
            case 'json':
                return { type, title, markdown: await parseText(filePath, type), meta }
            case 'html':
            case 'xml':
                return { type, title, markdown: await parseHtml(filePath), meta }
            case 'docx':
                return { type, title, markdown: await parseDocx(filePath), meta }
            case 'xlsx':
                return { type, title, markdown: await parseXlsx(filePath), meta }
            case 'pptx':
                return { type, title, markdown: await parsePptx(filePath), meta }
            case 'odt':
                return { type, title, markdown: await parseOdt(filePath), meta }
            case 'pdf':
                return { type, title, markdown: await parsePdf(filePath), meta }
            case 'image':
                return { type, title, markdown: await parseImage(filePath), meta }
            default:
                throw new Error(`[doc-engine] 不支持的文件类型：${filePath}`)
        }
    }
}

/** 供依赖方直接拿到解析器类型（一般不直接用，走 `createDocumentParser`）。 */
export type { DocumentParseResult, DocumentType } from '@dasep-ai/common'
