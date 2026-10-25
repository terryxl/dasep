/**
 * 知识库摄取子进程入口（dasep-knowledge backend / ingest-process）。
 *
 * 由 DSH 主进程（backend）经 core `NodeServiceProcess` 用 node 拉起（编译后 .js）：
 *   node dist/ingest-process.js <role>
 * 其中 role ∈ { personal, scanner }：
 *   - personal ：知识库摄取（手动上传/新建）。暴露 `POST /ingest-file {filePath}`；
 *   - scanner  ：设置定时批量摄取。读 `docPipeline.personal`，interval 自调度扫描。
 *
 * 本进程**独立于 DSH 事件循环**，内部再用 core `WorkerPool` 把「解析+切片」（纯 CPU）丢到
 * worker 线程，主线程只做 HTTP + embedding(IO) + 入库(IO)。崩溃由 ProcessGuard 自动重启，
 * 与 DSH / 另一端互不影响。
 *
 * 启动即打印握手行 `__DASEP_IPC__ <port>`，供 NodeServiceProcess 捕获端口后走 HTTP RPC。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'
import '@dasep-ai/doc-engine' // 注册 node 解析器（供 scanner 默认 parser.canParse 用）
import {
  createAppDbAt,
  createConfigService,
  createDocIngestStateStore,
  createKnowledgeIndexStore,
  readDesktopConfig,
  VectorStoreFactory,
} from '@dasep-ai/storage'
import type { IConfigService } from '@dasep-ai/common'
import {
  getDataRoot,
  getDbRoot,
  getDefaultLogger,
  HttpEmbeddingClient,
  type EmbeddingClient,
  type ParsedDocument,
} from '@dasep-ai/common'
import { WorkerPool } from '@dasep-ai/core'
import { ensureKnowledgeSchema, seedKnowledgeIfEmpty } from './knowledge-schema.js'
import { createKnowledgeStore, type KnowledgeStore } from './knowledge-store.js'
import { createKnowledgeIngest } from './knowledge-ingest.js'
import { createKnowledgeScanner } from './knowledge-scan.js'

type IngestRole = 'personal' | 'scanner'

/** 本进程的 role（argv[2]）。 */
const role = (process.argv[2] as IngestRole) ?? 'personal'
const log = () => getDefaultLogger(`dasep-knowledge-ingest-${role}`)

/** 无 embedding 源时显式降级：不向量化，仅保留文本切片 / BM25。 */
const noopEmbed: EmbeddingClient = { embed: async () => [] }

/** 应用业务库：`~/.dasep/storage/dasep.db`（与向量库同文件）。 */
function resolveDbPath(): string {
  return join(getDbRoot(), 'dasep.db')
}

/** worker 入口（与本文件同目录，编译后都在 dist/）。 */
function resolveWorkerEntry(): string {
  return fileURLToPath(new URL('./ingest-worker.js', import.meta.url))
}

/** 读 app.json `embedding.external` → HttpEmbeddingClient；未配置 → noop（显式降级）。 */
async function resolveEmbedding(config: IConfigService): Promise<EmbeddingClient> {
  try {
    const g = await config.readGlobal()
    const ext = (g as { embedding?: { external?: { baseUrl?: string; apiKey?: string; model?: string } } })
      ?.embedding?.external
    if (ext?.baseUrl) return new HttpEmbeddingClient(ext.baseUrl, ext.apiKey, ext.model)
  } catch {
    // 读不到不视为错误：单机未配 embedding → noop
  }
  return noopEmbed
}

/** 读 app.json `docPipeline.personal` 扫描配置；未配目录 → null（不启动扫描）。 */
/** 知识库本体目录：`~/.dasep/storage/knowledge/local`（personal 进程定时扫描它）。 */
function resolveKnowledgeLocalDir(): string {
  return join(getDataRoot(), 'storage', 'knowledge', 'local')
}

/** JSON 响应信封（与 DSH 官方一致）：{ ok, value | error }。 */
function respondJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function main(): Promise<void> {
  const dbPath = resolveDbPath()
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = createAppDbAt(dbPath)
  await db.open()
  await ensureKnowledgeSchema(db)
  await seedKnowledgeIfEmpty(db)
  const store = createKnowledgeStore(db)

  // 摄取装配
  const config = createConfigService()
  const vectors = await new VectorStoreFactory().createLocal()
  const embed = await resolveEmbedding(config)
  const index = createKnowledgeIndexStore()
  const state = createDocIngestStateStore()
  const ingest = createKnowledgeIngest({ store, vectors, embed, index })

  // worker 池：parse+chunk 丢 worker 线程，不占本进程事件循环。
  // 每任务 60s 超时兜底：worker 卡死（解析 hang）→ terminate 该 worker 并重建。
  const pool = new WorkerPool({ entry: resolveWorkerEntry(), size: 2 })
  const parseFile = (filePath: string): Promise<ParsedDocument> => pool.run<ParsedDocument>({ filePath }, 60_000)

  // 按 role 自调度：personal 扫左侧库本体 local/；scanner 扫设置目录（config.yml 的 knowledgeDirScan）
  const desktop = readDesktopConfig()
  let scanner: ReturnType<typeof createKnowledgeScanner> | null = null
  if (role === 'personal') {
    const dir = resolveKnowledgeLocalDir()
    mkdirSync(dir, { recursive: true })
    scanner = createKnowledgeScanner(
      { ingest, state, parse: parseFile },
      { dir, intervalSeconds: desktop.knowledgePersonal.intervalSeconds },
    )
    scanner.start()
    log().info(`知识库摄取已启动：dir=${dir}，interval=${desktop.knowledgePersonal.intervalSeconds}s`, {
      op: 'start',
      fields: { role, dir },
    })
  } else if (role === 'scanner') {
    const dir = (desktop.knowledgeDirScan.dir ?? '').trim()
    if (dir) {
      scanner = createKnowledgeScanner(
        { ingest, state, parse: parseFile },
        { dir, intervalSeconds: desktop.knowledgeDirScan.intervalSeconds },
      )
      scanner.start()
      log().info(`定时批量摄取已启动：dir=${dir}，interval=${desktop.knowledgeDirScan.intervalSeconds}s`, {
        op: 'start',
        fields: { role, dir },
      })
    } else {
      log().info('未配置扫描目录（knowledgeDirScan.dir 为空），定时批量摄取未启动', { op: 'start', fields: { role } })
    }
  }

  // ---- 优雅停止协议 ----
  // 主进程 stop 时先调 `POST /stop`：置 stopping、停定时扫描、拒新任务；在途摄取（含 worker）
  // 完成后（pending 归零）本进程自行 exit(0)。主进程等不到自然退出（在途卡死）会超时强杀兜底。
  let stopping = false
  let pending = 0
  let shuttingDown = false

  const handle = async (pathname: string, payload: Record<string, unknown>): Promise<unknown> => {
    switch (pathname) {
      case '/status':
        return { role, active: true }
      case '/ingest-file': {
        const filePath = typeof payload.filePath === 'string' ? payload.filePath : ''
        if (!filePath) throw new Error('filePath 缺失')
        log().info(`收到手动上传摄取：${filePath}`, { op: 'ingest-file', fields: { filePath } })
        const doc = await parseFile(filePath)
        await ingest.ingest(doc)
        log().info(`手动上传摄取完成：${filePath}（chunks=${doc.chunks.length}）`, {
          op: 'ingest-file',
          fields: { filePath, chunks: doc.chunks.length },
        })
        return { ingested: true, chunks: doc.chunks.length }
      }
      case '/scan-now': {
        if (!scanner) throw new Error('定时批量摄取未配置（knowledgeDirScan.dir 为空）')
        return scanner.scanNow('manual')
      }
      default:
        throw new Error(`未知方法：${pathname}`)
    }
  }

  const dispatch = async (pathname: string, payload: Record<string, unknown>): Promise<unknown> => {
    if (pathname === '/stop') {
      log().info(`收到停止请求：拒新任务，等待在途摄取完成（pending=${pending}）`, { op: 'stop', fields: { role, pending } })
      stopping = true
      scanner?.stop()
      if (pending === 0) void shutdown()
      return { ok: true, stopping: true, pending }
    }
    if (stopping) throw new Error('摄取进程正在停止，拒绝新任务')
    pending++
    try {
      return await handle(pathname, payload)
    } catch (e) {
      log().warn(`摄取子进程 RPC 失败：${pathname}（${String(e)}）`, {
        op: 'rpc',
        error: e instanceof Error ? e : undefined,
        fields: { pathname },
      })
      throw e
    } finally {
      pending--
      if (stopping && pending === 0) void shutdown()
    }
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method !== 'POST') {
      respondJson(res, 405, { ok: false, error: { message: 'method not allowed' } })
      return
    }
    let body = ''
    req.on('data', (c: Buffer) => {
      body += c.toString()
    })
    req.on('end', () => {
      let payload: Record<string, unknown> = {}
      if (body) {
        try {
          payload = JSON.parse(body) as Record<string, unknown>
        } catch {
          payload = {}
        }
      }
      dispatch(url.pathname, payload)
        .then((value) => respondJson(res, 200, { ok: true, value }))
        .catch((e) => respondJson(res, 200, { ok: false, error: { message: String(e) } }))
    })
  })

  // 握手：打印端口供 NodeServiceProcess 捕获
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address() as AddressInfo
    console.log(`__DASEP_IPC__ ${addr.port}`)
    log().info(`摄取子进程就绪：role=${role} port=${addr.port} db=${dbPath}`, {
      op: 'listen',
      fields: { role, port: addr.port },
    })
  })

  // 优雅退出：停定时扫描 → 关 HTTP → 收 worker 池 → 关库 → 退出。
  // pending 归零才被调用（在途 worker 任务已完成），pool.close() 不会打断在途摄取。
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    scanner?.stop()
    server.close()
    await pool.close()
    await db.close()
    log().info(`摄取子进程优雅退出：role=${role}`, { op: 'exit', fields: { role } })
    process.exit(0)
  }

  // 信号兜底：直接收到 SIGTERM/SIGINT（如无先调 /stop）同样走优雅停止 —— 拒新 + 等在途。
  const gracefulSignal = (): void => {
    stopping = true
    scanner?.stop()
    if (pending === 0) void shutdown()
  }
  process.on('SIGTERM', gracefulSignal)
  process.on('SIGINT', gracefulSignal)
}

void main().catch((e) => {
  log().error(`摄取子进程启动失败：${String(e)}`, { error: e instanceof Error ? e : e })
  process.exit(1)
})
