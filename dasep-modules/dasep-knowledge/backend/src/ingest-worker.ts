/**
 * 摄取 worker 入口（dasep-knowledge backend / ingest-worker）—— 供 WorkerPool 拉起。
 *
 * 职责：**纯 CPU** 的「解析 + 切片」，运行在独立 worker 线程，不占宿主事件循环。
 * 协议（与 core `WorkerPool` 约定）：收 `{ id, payload: { filePath } }` → 回
 * `{ id, ok: true, result: ParsedDocument }` | `{ id, ok: false, error }`。
 *
 * ⚠️ 本文件顶部 `import '@dasep-ai/doc-engine'` 必须保留：它是**注册 node 解析器**
 * 的副作用（worker 线程是独立模块实例，common 的 parserRegistry 为空，必须先注册）。
 */
import { parentPort } from 'node:worker_threads'
import '@dasep-ai/doc-engine'
import {
    createDocumentParser,
    createMarkdownChunker,
    getDefaultLogger,
    type ParsedDocument,
} from '@dasep-ai/common'

const parser = createDocumentParser({ kind: 'node' })
const chunker = createMarkdownChunker()
const log = getDefaultLogger('dasep-knowledge-ingest-worker')

interface IngestWorkerMessage {
    id: number
    payload: { filePath: string }
}

if (parentPort) {
    parentPort.on('message', (raw: unknown) => {
        void handle(raw as IngestWorkerMessage)
    })
}

async function handle(message: IngestWorkerMessage): Promise<void> {
    const { id, payload } = message
    try {
        const parsed = await parser.parse(payload.filePath)
        const chunks = chunker.chunk(parsed.markdown)
        const doc: ParsedDocument = {
            sourcePath: payload.filePath,
            type: parsed.type,
            title: parsed.title,
            chunks,
        }
        parentPort?.postMessage({ id, ok: true, result: doc })
        log.debug(`worker 解析完成：${payload.filePath}（type=${parsed.type} chunks=${chunks.length}）`, {
            op: 'parse',
            fields: { filePath: payload.filePath, type: parsed.type, chunks: chunks.length },
        })
    } catch (e) {
        log.warn(`worker 解析失败：${payload.filePath}（${String(e)}）`, {
            op: 'parse',
            error: e instanceof Error ? e : undefined,
            fields: { filePath: payload.filePath },
        })
        parentPort?.postMessage({ id, ok: false, error: String(e) })
    }
}
