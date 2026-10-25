/**
 * 本地知识库目录扫描 + 增量 + 调度（dasep-knowledge backend，非插件实现）。
 *
 * 复用 common doc 契约：`createDocumentParser`（dasep-doc-engine 已注册）、
 * `createMarkdownChunker`（结构感知切片）、`DocIngestFingerprint`/`DocIngestState`
 * （增量指纹）。指纹落盘复用 **dasep-storage 的 `IDocIngestStateStore`**
 * （`~/.dasep/storage/doc-ingest-state.<scope>.json`，原子写）。只索引外部文件（本体不动）。
 *
 * 流程（scanOnce）：
 *   递归遍历目录 → 白名单判定（parser.canParse）→ 指纹（mtime+size）比对
 *   → 新增/变化：解析→切片→ingest（embedding+向量+BM25 入库）→ 更新指纹
 *   → 上次有、本次无：ingest.remove（删向量+BM25+条目）
 */
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  createDocumentParser,
  createMarkdownChunker,
  getDefaultLogger,
  type DasepKnowledgeIngest,
  type DocIngestFingerprint,
  type DocIngestState,
  type IDocumentChunker,
  type IDocumentParser,
  type IDocIngestStateStore,
  type ParsedDocument,
} from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-knowledge-scan')

/** 扫描配置（阶段2 由设置页写入；当前为装配期默认/配置）。 */
export interface KnowledgeScanConfig {
  /** 扫描目录（目录摄取：只索引，本体不动）。 */
  dir: string
  /** 固定间隔（秒）。 */
  intervalSeconds: number
}

export interface KnowledgeScannerDeps {
  ingest: DasepKnowledgeIngest
  /** 指纹落盘 store（dasep-storage 提供）。 */
  state: IDocIngestStateStore
  parser?: IDocumentParser
  chunker?: IDocumentChunker
  /** 解析+切片入口；提供则优先使用（如 worker 池），否则用默认 parser+chunker。 */
  parse?: (filePath: string) => Promise<ParsedDocument>
}

export interface ScanResult {
  scanned: number
  ingested: number
  removed: number
}

/** 递归收集目录下全部文件。 */
async function walk(dir: string, acc: string[] = []): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) await walk(p, acc)
    else acc.push(p)
  }
  return acc
}

/** 扫描触发来源：进程启动首轮 / 定时器到期 / RPC 手动触发。 */
export type ScanTrigger = 'startup' | 'interval' | 'manual'

/** 组装扫描器：scanNow 立即扫一次；start 起 interval 调度；stop 停止。 */
export function createKnowledgeScanner(deps: KnowledgeScannerDeps, cfg: KnowledgeScanConfig) {
  const scope = 'personal'
  const parser = deps.parser ?? createDocumentParser({ kind: 'node' })
  const chunker = deps.chunker ?? createMarkdownChunker()
  // 解析+切片：优先用注入的入口（如 worker 池，不占本进程事件循环）；否则默认 parser+chunker。
  const parseFile = deps.parse ?? (async (filePath: string): Promise<ParsedDocument> => {
    const parsed = await parser.parse(filePath)
    const chunks = chunker.chunk(parsed.markdown)
    return { sourcePath: filePath, type: parsed.type, title: parsed.title, chunks }
  })
  let timer: ReturnType<typeof setInterval> | null = null

  async function scanNow(trigger: ScanTrigger = 'interval'): Promise<ScanResult> {
    log().info(`开始扫描（触发=${trigger}）：目录=${cfg.dir}`, { op: 'scan', fields: { dir: cfg.dir, trigger } })
    try {
      const state: DocIngestState =
        (await deps.state.load(scope)) ?? { fingerprints: {}, lastScan: 0 }
      const files = await walk(cfg.dir)
      const current: Record<string, DocIngestFingerprint> = {}
      let ingested = 0
      let removed = 0
      let unchanged = 0

      for (const f of files) {
        if (!parser.canParse(f)) continue
        let s
        try {
          s = await stat(f)
        } catch {
          continue // 文件已消失，交给删除检测
        }
        const fp: DocIngestFingerprint = { mtime: Math.floor(s.mtimeMs), size: s.size }
        current[f] = fp
        const prev = state.fingerprints[f]
        if (prev && prev.mtime === fp.mtime && prev.size === fp.size) {
          unchanged++
          continue // 未变
        }
        // 新增/变化：解析+切片 → 入库
        try {
          const doc = await parseFile(f)
          await deps.ingest.ingest(doc)
          ingested++
        } catch (e) {
          log().warn(`摄取失败：${f}（${String(e)}）`, { op: 'scan', fields: { path: f } })
        }
      }

      // 删除检测：上次有、本次无 → remove
      for (const prevPath of Object.keys(state.fingerprints)) {
        if (!(prevPath in current)) {
          try {
            await deps.ingest.remove(prevPath)
            removed++
          } catch (e) {
            log().warn(`移除失败：${prevPath}（${String(e)}）`, { op: 'scan', fields: { path: prevPath } })
          }
        }
      }

      state.fingerprints = current
      state.lastScan = Date.now()
      await deps.state.save(scope, state)
      log().info(`扫描完成（触发=${trigger}）：目录=${cfg.dir}，文件=${files.length}，新增/更新=${ingested}，未变=${unchanged}，移除=${removed}`, {
        op: 'scan',
        fields: { dir: cfg.dir, trigger, scanned: files.length, ingested, unchanged, removed },
      })
      return { scanned: files.length, ingested, removed }
    } catch (e) {
      // 顶层兜底：目录不可读 / walk 失败等，记录并返回空结果，**不让调度循环抛错（unhandled rejection）**
      log().error(`扫描失败（触发=${trigger}）：目录=${cfg.dir}（${String(e)}）`, {
        op: 'scan',
        error: e instanceof Error ? e : undefined,
        fields: { dir: cfg.dir, trigger },
      })
      return { scanned: 0, ingested: 0, removed: 0 }
    }
  }

  function start(): void {
    if (timer) return
    void scanNow('startup')
    timer = setInterval(() => void scanNow('interval'), Math.max(1, cfg.intervalSeconds) * 1000)
    timer.unref?.()
    log().info(`目录扫描已启动：目录=${cfg.dir}，间隔=${cfg.intervalSeconds}s`, {
      op: 'scan',
      fields: { dir: cfg.dir, intervalSeconds: cfg.intervalSeconds },
    })
  }

  function stop(): void {
    if (timer) {
      clearInterval(timer)
      timer = null
      log().info(`目录扫描已停止：目录=${cfg.dir}`, { op: 'scan', fields: { dir: cfg.dir } })
    }
  }

  return { scanNow, start, stop }
}
