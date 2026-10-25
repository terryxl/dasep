/**
 * 知识库后台装配（DSH 进程侧，cordis 插件）—— 参考 dasep-automation-store。
 *
 * 职责（进程化后）：
 *   - 打开**应用业务库**（`~/.dasep/storage/dasep.db`，与本地向量库同文件），幂等建
 *     `dasep_knowledge_*` 表，首次空库播种，创建并持有 `KnowledgeStore` 单例；
 *   - 挂载模块 RPC channel `dasep-knowledge`（item/space/group 管理 + 手动上传摄取转发）；
 *   - 用 core `NodeServiceProcess` 拉起**两个独立摄取子进程**（ingest-personal / ingest-scanner），
 *     把「解析→切片→embedding→向量/BM25 入库」彻底隔离出 DSH 事件循环；崩溃由 ProcessGuard 自动重启。
 *       · ingest-personal ：知识库手动上传/新建摄取（`POST /ingest-file`）；
 *       · ingest-scanner  ：设置定时批量摄取（读 `docPipeline.personal` interval 自调度）。
 *
 * ⚠️ 摄取逻辑不在本进程：vectors/embedding/BM25/scan 全部在子进程内，本装配只做 DAO + RPC + 进程守护。
 */
import { dirname, extname, join, basename, resolve, sep } from 'node:path'
import { mkdirSync } from 'node:fs'
import { copyFile, access, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createAppDbAt, readDesktopConfig } from '@dasep-ai/storage'
import { getDataRoot, getDbRoot, getDefaultLogger } from '@dasep-ai/common'
import { NodeServiceProcess, registerModuleChannel, type ModuleRpcContext } from '@dasep-ai/core'
import { ensureKnowledgeSchema, seedKnowledgeIfEmpty } from './knowledge-schema.js'
import { createKnowledgeStore, type KnowledgeStore } from './knowledge-store.js'
import { createKnowledgeDir } from './knowledge-dir.js'
import { KNOWLEDGE_CHANNEL, knowledgeChannelMethods } from './knowledge-rpc.js'

export const name = 'dasep-knowledge-store'

/** 注入 DSH 服务：webServer（挂路由）+ connection（鉴权裁决）。 */
export const inject = ['webServer', 'connection']

/** 日志定位（仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-modules/dasep-knowledge/backend/src/index.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用）。 */
const log = () => getDefaultLogger('dasep-knowledge-store')

/** 应用业务库路径：`~/.dasep/storage/dasep.db`（与本地向量库同文件）。 */
function resolveDbPath(): string {
  return join(getDbRoot(), 'dasep.db')
}

/** 摄取子进程入口（与本文件同目录，编译后都在 dist/）。 */
function resolveIngestEntry(): string {
  return fileURLToPath(new URL('./ingest-process.js', import.meta.url))
}

/** 知识库本体目录：`~/.dasep/storage/knowledge/local`（手动上传文件落盘处）。 */
function resolveKnowledgeLocalDir(): string {
  return join(getDataRoot(), 'storage', 'knowledge', 'local')
}

/** 模块级 DAO 单例（连接由 IAppDb 维持；未初始化返回 null）。 */
let knowledgeStore: KnowledgeStore | null = null

/** 取知识库 DAO（未初始化返回 null —— 调用方惰性处理，不抛）。 */
export function getKnowledgeStore(): KnowledgeStore | null {
  return knowledgeStore
}

/**
 * 装配：打开库 → 幂等建表 + 空库播种 → 创建 DAO 单例 → 拉起两个摄取子进程 → 挂 RPC channel。
 * @returns 卸载函数（停两子进程 + 卸路由 + 关连接 + 置空单例）。**生命周期由装配器收集**。
 */
export async function apply(ctx: ModuleRpcContext): Promise<() => Promise<void>> {
  const dbPath = resolveDbPath()
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = createAppDbAt(dbPath)
  await db.open()
  const created = await ensureKnowledgeSchema(db)
  const seeded = await seedKnowledgeIfEmpty(db)
  knowledgeStore = createKnowledgeStore(db)

  // ---- 拉起独立摄取子进程（隔离 DSH 事件循环；**按设置开启才拉起**）----
  // 健壮性：子进程崩溃由 ProcessGuard 自动重启；握手失败不阻断 RPC（DAO 仍可用）。
  const entry = resolveIngestEntry()
  const desktop = readDesktopConfig()
  const personal = new NodeServiceProcess({ name: 'ingest-personal', entry, args: ['personal'], logger: log() })
  const scanner = new NodeServiceProcess({ name: 'ingest-scanner', entry, args: ['scanner'], logger: log() })
  // 生命周期日志：启动 / 崩溃自动重启 / 退出 / 放弃重启（卡死处理的关键可追溯信息）
  const watchProc = (proc: NodeServiceProcess, label: string): void => {
    proc.on('start', () => log().info(`摄取子进程 ${label} 已启动（pid 见 ProcessGuard 日志）`, { where: `${WHERE.file}#apply()` }))
    proc.on('restart', () => log().warn(`摄取子进程 ${label} 崩溃，已自动重启`, { where: `${WHERE.file}#apply()` }))
    proc.on('exit', (info) => log().info(`摄取子进程 ${label} 退出（code=${info.code ?? '?'}）`, { where: `${WHERE.file}#apply()` }))
    proc.on('giveup', (info) => log().error(`摄取子进程 ${label} 反复崩溃，放弃重启（code=${info.code ?? '?'}）`, { where: `${WHERE.file}#apply()` }))
  }
  watchProc(personal, 'ingest-personal')
  watchProc(scanner, 'ingest-scanner')
  if (desktop.knowledgePersonal.enabled) {
    await startGraceful(personal, 'ingest-personal')
  } else {
    log().info('知识库摄取未启用，不拉起 ingest-personal（设置·知识库 开启）', { where: `${WHERE.file}#apply()` })
  }
  if (desktop.knowledgeDirScan.enabled) {
    await startGraceful(scanner, 'ingest-scanner')
  } else {
    log().info('定时批量摄取未启用，不拉起 ingest-scanner（设置·知识库 开启）', { where: `${WHERE.file}#apply()` })
  }

  // ---- 挂模块 RPC channel（注入 personal 进程句柄做手动上传转发 + 运行时启停控制）----
  // ingestControl.setEnabled：设置页开关/目录/间隔经 RPC 下发 → 立即启停（不重启 DSH）。
  //   · enabled=false → 优雅停止；enabled=true → 启动（已 running 空操作）。
  //   · restart=true  → 先停再启（目录/间隔改了，重启以应用新 config.yml 值）。
  const routeDispose = registerModuleChannel(
    ctx,
    KNOWLEDGE_CHANNEL,
    knowledgeChannelMethods(knowledgeStore, {
      // 目录驱动：真实 local 目录（扫描/新建/重命名/删除，同步 sqlite 索引）
      dir: createKnowledgeDir(knowledgeStore, resolveKnowledgeLocalDir()),
      ingestPersonal: {
        ingestFile: (filePath) => personal.call('/ingest-file', { filePath }),
      },
      ingestControl: {
        async setEnabled(role: 'personal' | 'scanner', enabled: boolean, restart = false): Promise<unknown> {
          const proc = role === 'personal' ? personal : scanner
          const label = role === 'personal' ? 'ingest-personal' : 'ingest-scanner'
          const action = restart ? '重启（应用新配置）' : enabled ? '启动' : '停止'
          log().info(`设置下发：摄取进程 ${label} ${action}`, {
            where: `${WHERE.file}#ingestControl.setEnabled()`,
            fields: { role, enabled, restart },
          })
          if (restart) {
            await stopGraceful(proc, label)
            if (enabled) await startGraceful(proc, label)
          } else if (enabled) {
            await startGraceful(proc, label)
          } else {
            await stopGraceful(proc, label)
          }
          log().info(`摄取进程 ${label} 当前状态：running=${proc.isRunning} port=${proc.port ?? 'null'}`, {
            where: `${WHERE.file}#ingestControl.setEnabled()`,
            fields: { role, enabled, restart, running: proc.isRunning, port: proc.port ?? null },
          })
          return { role, enabled, restart, running: proc.isRunning, port: proc.port ?? null }
        },
      },
      // 手动上传落盘：复制源文件 → local/ 副本（保留原文件名，重名加序号）→ 摄取 → 写 file_path
      importFile: async (sourcePath: string): Promise<unknown> => {
        const localDir = resolveKnowledgeLocalDir()
        mkdirSync(localDir, { recursive: true })
        const dest = await uniqueDest(localDir, basename(sourcePath))
        await copyFile(sourcePath, dest)
        const res = await personal.call<{ ingested: boolean; chunks: number }>('/ingest-file', { filePath: dest })
        const item = knowledgeStore ? await knowledgeStore.findItemBySource(dest) : undefined
        if (item) await knowledgeStore!.updateFilePath(item.itemId, dest)
        log().info(`手动上传落盘 + 摄取：${dest}（chunks=${res?.chunks ?? 0}）`, {
          where: `${WHERE.file}#importFile()`,
          fields: { sourcePath, dest, chunks: res?.chunks ?? 0, itemId: item?.itemId ?? null },
        })
        return { imported: true, dest, chunks: res?.chunks ?? 0, itemId: item?.itemId ?? null }
      },
      // 拖拽落盘：按内容写入 local/<parentRel>/ + 摄取 + 写 file_path
      // （浏览器 drag & drop 只能拿到 File 内容、拿不到源路径，故走 base64 内容通道；
      //   与 importFile 共用 uniqueDest 重名加序号 + ingest 摄取管线）。
      importBuffer: async (parentRel: string, name: string, data: string): Promise<unknown> => {
        const localDir = resolveKnowledgeLocalDir()
        const root = resolve(localDir)
        const targetDir = parentRel ? resolve(join(localDir, parentRel)) : root
        if (targetDir !== root && !targetDir.startsWith(root + sep)) {
          throw new Error(`目标目录越界：${parentRel}`)
        }
        mkdirSync(targetDir, { recursive: true })
        const clean = name.replace(/[\\/:*?"<>|]/g, '').trim()
        if (clean === '') throw new Error('文件名为空')
        const dest = await uniqueDest(targetDir, clean)
        await writeFile(dest, Buffer.from(data, 'base64'))
        // 摄取 fire-and-forget 语义：摄取子进程未就绪 / 摄取失败**不阻断落盘**
        //（与 dirWriteFile 写回后摄取同策略）——文件已拷入目录即视为成功。
        let chunks = 0
        try {
          const res = await personal.call<{ ingested: boolean; chunks: number }>('/ingest-file', { filePath: dest })
          chunks = res?.chunks ?? 0
        } catch {
          log().warn(`拖拽落盘后摄取失败（文件已保存）：${dest}`, {
            where: `${WHERE.file}#importBuffer()`,
            fields: { dest },
          })
        }
        const item = knowledgeStore ? await knowledgeStore.findItemBySource(dest) : undefined
        if (item) await knowledgeStore!.updateFilePath(item.itemId, dest)
        log().info(`拖拽落盘 + 摄取：${dest}（chunks=${chunks}）`, {
          where: `${WHERE.file}#importBuffer()`,
          fields: { parentRel, name: clean, dest, chunks, itemId: item?.itemId ?? null },
        })
        return { imported: true, dest, chunks, itemId: item?.itemId ?? null }
      },
    }),
  )

  log().debug(
    `知识库就绪：${dbPath}（${created ? '已建表' : '表已存在'}；${seeded ? '已播种' : '数据已存在'}）；` +
      `摄取进程 personal=${personal.port ?? '未就绪'} scanner=${scanner.port ?? '未就绪'}；RPC channel=${KNOWLEDGE_CHANNEL}`,
    { where: `${WHERE.file}#apply()`, dbPath },
  )

  return async () => {
    knowledgeStore = null
    routeDispose()
    await stopGraceful(scanner, 'ingest-scanner')
    await stopGraceful(personal, 'ingest-personal')
    await db.close()
  }
}

/** 取目标目录内不冲突的文件名（重名追加 (n) 序号）。 */
async function uniqueDest(dir: string, name: string): Promise<string> {
  const ext = extname(name)
  const base = ext ? name.slice(0, -ext.length) : name
  let p = join(dir, name)
  let i = 1
  while (true) {
    try {
      await access(p)
    } catch {
      return p
    }
    p = join(dir, `${base} (${i})${ext}`)
    i += 1
  }
}

/** 容错拉起：握手失败/子进程崩溃只记日志，不阻断装配。 */
async function startGraceful(proc: NodeServiceProcess, name: string): Promise<void> {
  try {
    await proc.start()
  } catch (e) {
    log().warn(`摄取子进程 ${name} 启动失败（RPC 仍可用）：${String(e)}`, {
      where: `${WHERE.file}#apply()`,
    })
  }
}

/**
 * 优雅停止摄取子进程：先标记「有意停止」（防 ProcessGuard 把主动退出误判为崩溃而自动拉起，
 * 否则设置页「关闭」后 800ms 子进程又被拉回来），再调 `/stop` 让其**拒新任务 + 等在途摄取
 * （含 worker）完成后自然退出**；超时仍未退出（在途卡死 / 卡在 worker）则强杀兜底
 * （Windows taskkill / Unix SIGTERM）。已停止（isRunning=false）为空操作。
 * 重启场景（restart=true）随后会调 start()，start 会自动清除该标记。
 */
async function stopGraceful(proc: NodeServiceProcess, name: string, waitMs = 30_000): Promise<void> {
  if (!proc.isRunning) return
  // 先标记再发 /stop：子进程可能在 RPC 响应返回前就 process.exit(0)，事后标记来不及。
  proc.markManualStop()
  log().info(`摄取子进程 ${name} 优雅停止：已标记有意停止，发送 /stop…`, { where: `${WHERE.file}#stopGraceful()` })
  try {
    await proc.call('/stop', {})
  } catch (e) {
    log().warn(`摄取子进程 ${name} 优雅停止信号失败（将强杀兜底）：${String(e)}`, {
      where: `${WHERE.file}#stopGraceful()`,
    })
  }
  const exited = await waitUntilExit(proc, waitMs)
  if (!exited) {
    log().warn(`摄取子进程 ${name} 在途未完成超时(${waitMs}ms)，强制停止`, {
      where: `${WHERE.file}#stopGraceful()`,
    })
    await proc.stop()
  } else {
    log().info(`摄取子进程 ${name} 已优雅停止（在途摄取完成）`, { where: `${WHERE.file}#stopGraceful()` })
  }
}

/** 等待子进程自然退出；`ms` 内未退出返回 false。 */
function waitUntilExit(proc: NodeServiceProcess, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (!proc.isRunning) {
      resolve(true)
      return
    }
    let done = false
    let timer: NodeJS.Timeout | undefined
    let off: (() => void) | undefined
    const finish = (value: boolean): void => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      off?.()
      resolve(value)
    }
    timer = setTimeout(() => finish(false), ms)
    off = proc.on('exit', () => finish(true))
  })
}
