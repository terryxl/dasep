/**
 * 本地知识库摄取引擎（dasep-knowledge backend，非插件实现）。
 *
 * 实现 dasep-common 的 `DasepKnowledgeIngest` 契约（ingest / remove / flush），
 * 由目录扫描（knowledge-scan.ts）消费。职责：
 *   - ingest：按源文件绝对路径 upsert 条目 → 切片入库（store）→ embedding → 向量入库；
 *   - remove：删除某源文件的向量 + 条目（级联切片）；
 *   - embedding 失败/不可用：**显式降级**（仍建 item + chunk 文本，向量缺失，检索靠文本），不静默。
 *
 * 复用（不自研）：切片由 common `createMarkdownChunker` 产出（扫描层），解析由
 * dasep-doc-engine（createDocumentParser）产出，embedding 由 common `EmbeddingClient`
 * 承担，向量库由 dasep-storage `SqliteVectorStore` 承担。
 */
import type {
  DasepKnowledgeIndexStore,
  DasepKnowledgeIngest,
  EmbeddingClient,
  IVectorStore,
  ParsedDocument,
} from '@dasep-ai/common'
import type { KnowledgeKind } from '@dasep-ai/common'
import { getDefaultLogger } from '@dasep-ai/common'
import type { KnowledgeStore } from './knowledge-store.js'

const log = () => getDefaultLogger('dasep-knowledge-ingest')

/** DocumentType → KnowledgeKind 映射（md/txt/docx/pdf/html/image → doc；xlsx/csv → sheet；code → skill）。 */
const TYPE_TO_KIND: Readonly<Record<string, KnowledgeKind>> = {
  txt: 'doc',
  md: 'doc',
  markdown: 'doc',
  docx: 'doc',
  odt: 'doc',
  html: 'doc',
  htm: 'doc',
  pdf: 'doc',
  image: 'doc',
  xlsx: 'sheet',
  csv: 'sheet',
  code: 'skill',
}

export interface KnowledgeIngestDeps {
  store: KnowledgeStore
  vectors: IVectorStore
  embed: EmbeddingClient
  /** BM25 关键词索引（可选；未提供则跳过关键词段，仅向量/文本）。 */
  index?: DasepKnowledgeIndexStore
}

/** 组装本地摄取引擎。 */
export function createKnowledgeIngest({ store, vectors, embed, index }: KnowledgeIngestDeps): DasepKnowledgeIngest {
  return {
    async ingest(doc: ParsedDocument): Promise<void> {
      const kind = TYPE_TO_KIND[doc.type] ?? 'doc'
      log().info(`摄取开始：${doc.sourcePath}（type=${doc.type} kind=${kind} chunks=${doc.chunks.length}）`, {
        op: 'ingest',
        fields: { sourcePath: doc.sourcePath, type: doc.type, kind, chunks: doc.chunks.length },
      })
      let degraded = false
      try {
        // 1. upsert 条目（按 source_path 定位；重摄取删旧切片、更新标题）
        let item = await store.findItemBySource(doc.sourcePath)
        if (item) {
          await store.removeChunksByItem(item.itemId)
          await store.renameItem(item.itemId, doc.title)
        } else {
          item = await store.createItem({
            title: doc.title,
            kind,
            spaceId: '',
            sourcePath: doc.sourcePath,
          })
        }

        // 2. 切片入库（文本 + 标题路径；向量 id 与 chunk id 一一对应）
        const chunkRows = await store.insertChunks(
          item.itemId,
          doc.chunks.map((c, i) => ({
            index: c.index ?? i,
            text: c.text,
            headingPath: c.headingPath ?? [],
          })),
        )
        if (chunkRows.length === 0) {
          log().debug(`摄取跳过（无切片）：${doc.sourcePath}`, { op: 'ingest', fields: { sourcePath: doc.sourcePath } })
          return
        }

        // 2.5 BM25 关键词索引（可选；补向量召回不中的关键词段）
        if (index) {
          const byIndex = new Map(doc.chunks.map((c, i) => [c.index ?? i, c]))
          for (const r of chunkRows) {
            const src = byIndex.get(r.index)
            await index.indexChunk({
              sourcePath: doc.sourcePath,
              chunkId: r.chunkId,
              text: src?.text ?? '',
              headingPath: src?.headingPath?.join(' / '),
            })
          }
        }

        // 3. embedding + 向量入库；失败显式降级（保留 item+chunk 文本）
        try {
          const vecs = await embed.embed(doc.chunks.map((c) => c.text))
          const records = chunkRows.map((r, i) => ({
            id: r.chunkId,
            vector: vecs[i],
            text: doc.chunks[i].text,
            metadata: { item_id: item.itemId, source_path: doc.sourcePath },
          }))
          const res = await vectors.upsert(records)
          if (res.failed.length > 0) {
            log().warn(`向量写入部分失败：${res.failed.map((f) => f.id).join(',')}`, {
              op: 'ingest',
              fields: { sourcePath: doc.sourcePath },
            })
          }
        } catch (e) {
          degraded = true
          log().warn(`向量化降级（仅保留文本切片）：${String(e)}`, {
            op: 'ingest',
            fields: { sourcePath: doc.sourcePath },
          })
        }

        log().info(`摄取完成：${doc.sourcePath}（chunks=${chunkRows.length}${degraded ? '，向量降级' : ''}）`, {
          op: 'ingest',
          fields: { sourcePath: doc.sourcePath, chunks: chunkRows.length, degraded },
        })
      } catch (e) {
        log().error(`摄取失败：${doc.sourcePath}（${String(e)}）`, {
          op: 'ingest',
          error: e instanceof Error ? e : undefined,
          fields: { sourcePath: doc.sourcePath },
        })
        throw e // 由调用方（scan / ingest-file）继续处理/记录
      }
    },

    async remove(sourcePath: string): Promise<void> {
      const item = await store.findItemBySource(sourcePath)
      if (!item) return
      const chunks = await store.chunksByItem(item.itemId)
      if (chunks.length > 0) {
        try {
          await vectors.delete(chunks.map((c) => c.chunkId))
        } catch (e) {
          log().warn(`删除向量失败：${String(e)}`, { op: 'remove', fields: { sourcePath } })
        }
      }
      if (index) {
        try {
          await index.removeSource(sourcePath)
        } catch (e) {
          log().warn(`删除 BM25 索引失败：${String(e)}`, { op: 'remove', fields: { sourcePath } })
        }
      }
      await store.removeItem(item.itemId)
    },

    async flush(): Promise<void> {
      // 本地摄入即时落库，无需攒批 flush
    },
  }
}
