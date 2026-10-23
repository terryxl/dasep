/**
 * 解析 + 切片流水线：单个文件 → 统一 markdown → 结构感知切片 → ParsedDocument。
 *
 * 解析器/切片器经 `dasep-common` 的 `createDocumentParser` / `createMarkdownChunker`
 * 取（`dasep-doc-engine` 已注册 node 实现；python 增强后接，同接口）。
 */

import {
    createDocumentParser,
    createMarkdownChunker,
    type DocPipelineConfig,
    type ParsedDocument,
} from '@dasep-ai/common'

/** 解析 + 切片一个文件，产出 ParsedDocument（交给 knowledge-ingest 入库）。 */
export async function parseAndChunk(
    cfg: DocPipelineConfig,
    filePath: string,
): Promise<ParsedDocument> {
    const parser = createDocumentParser(cfg.parser)
    const result = await parser.parse(filePath)
    const chunker = createMarkdownChunker(cfg.chunker)
    const chunks = chunker.chunk(result.markdown)
    return { sourcePath: filePath, type: result.type, title: result.title, chunks }
}
