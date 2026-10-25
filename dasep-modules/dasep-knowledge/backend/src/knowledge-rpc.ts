/**
 * 知识库模块 RPC channel（走 dasepRPC：自定义 channel，非 DSH 官方 @Remote）。
 *
 * channel 名 `dasep-knowledge` + 方法表 `<namespace>/<method>`（knowledge/groupList、
 * spaceList、itemListBySpace、itemListLocal、itemListRecent、itemGet、itemCreate、
 * itemRename、itemRemove）。经 dasep-core 的 `registerModuleChannel` 挂到
 * `/api/dasep-knowledge/*`；前端用 dasep-common 的 `createDshRpc().call('dasep-knowledge/knowledge/…', …)`。
 *
 * ⚠️ 契约归属：channel/方法常量与 DTO **只在本模块**（backend 与 frontend 各一份，靠模块内
 * 约定对齐），不放进 dasep-common——知识库是完全独立的模块。
 */
import { getDefaultLogger } from '@dasep-ai/common'
import type { ModuleRpcMethods } from '@dasep-ai/core'
import type { KnowledgeItemInput, KnowledgeKind } from './knowledge.types.js'
import type { KnowledgeStore } from './knowledge-store.js'
import type { KnowledgeDir } from './knowledge-dir.js'

/** 知识库 RPC channel（与 plugin.manifest.yml 的 backend.rpc.channel 同源）。 */
export const KNOWLEDGE_CHANNEL = 'dasep-knowledge' as const

/** 方法命名空间（信封 method 形如 `<channel>/<namespace>/<method>`）。 */
export const KNOWLEDGE_NS = 'knowledge' as const

/** 方法常量（前端 `createDshRpc().call(\`${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/…\`, …)` 同源）。 */
export const KNOWLEDGE_METHODS = {
  groupList: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/groupList`,
  spaceList: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/spaceList`,
  itemListBySpace: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemListBySpace`,
  itemListLocal: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemListLocal`,
  itemListRecent: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemListRecent`,
  itemListAll: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemListAll`,
  itemGet: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemGet`,
  itemCreate: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemCreate`,
  itemRename: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemRename`,
  itemRemove: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/itemRemove`,
  // 目录驱动（真实 local 目录）：扫描 / 新建 / 重命名 / 删除
  dirTree: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirTree`,
  dirCreate: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirCreate`,
  dirRename: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirRename`,
  dirRemove: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirRemove`,
  // 在线编辑（md）：读取 / 写回文件内容
  dirReadFile: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirReadFile`,
  dirWriteFile: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirWriteFile`,
  // 用系统默认程序打开文件（点击列表标题）
  dirOpenExternal: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirOpenExternal`,
  // 在系统文件管理器中定位文件（「打开所在文件夹」）
  dirRevealInFolder: `${KNOWLEDGE_CHANNEL}/${KNOWLEDGE_NS}/dirRevealInFolder`,
} as const

const KIND_SET: ReadonlySet<string> = new Set(['doc', 'sheet', 'skill', 'prompt'])

/** 模块级 logger（写回后重新摄取的失败要落日志，不能静默吞）。 */
const log = () => getDefaultLogger('dasep-knowledge-rpc')

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} 必须为非空字符串`)
  }
  return value.trim()
}

/** 知识库 RPC 方法表依赖（装配时注入）。 */
export interface KnowledgeRpcDeps {
  /** 知识库摄取子进程句柄（转发手动上传摄取）。 */
  ingestPersonal?: { ingestFile(filePath: string): Promise<unknown> }
  /** 运行时启停控制：设置页开关/目录/间隔经 RPC 下发 → 立即启停摄取子进程（不重启 DSH）。 */
  ingestControl?: {
    setEnabled(role: 'personal' | 'scanner', enabled: boolean, restart?: boolean): Promise<unknown>
  }
  /** 手动上传落盘：复制源文件 → local/ 副本 + 摄取 + 写 file_path。 */
  importFile?: (sourcePath: string) => Promise<unknown>
  /** 拖拽落盘：按内容写入 local/<parentRel>/ + 摄取 + 写 file_path（浏览器拖拽拿不到源路径）。 */
  importBuffer?: (parentRel: string, name: string, data: string) => Promise<unknown>
  /** 目录驱动：真实 local 目录的扫描 / 新建 / 重命名 / 删除。 */
  dir?: KnowledgeDir
}

/** 组装知识库方法表（注入 store + 可选子进程句柄）。 */
export function knowledgeChannelMethods(store: KnowledgeStore, deps: KnowledgeRpcDeps = {}): ModuleRpcMethods {
  return {
    'knowledge/groupList': async () => store.listGroups(),
    'knowledge/spaceList': async () => store.listSpaces(),
    'knowledge/itemListBySpace': async (args) => {
      const spaceId = requireString(args.spaceId, 'spaceId')
      return store.listItemsBySpace(spaceId)
    },
    'knowledge/itemListLocal': async () => store.listLocalItems(),
    'knowledge/itemListRecent': async (args) => {
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 50
      return store.listRecentItems(Math.min(limit, 200))
    },
    'knowledge/itemListAll': async () => store.listAllItems(),
    'knowledge/itemGet': async (args) => {
      const itemId = requireString(args.itemId, 'itemId')
      const item = await store.getItem(itemId)
      if (!item) throw new Error(`资料不存在：${itemId}`)
      return item
    },
    'knowledge/itemCreate': async (args) => {
      const title = requireString(args.title, 'title')
      const kind = typeof args.kind === 'string' ? args.kind : ''
      if (!KIND_SET.has(kind)) throw new Error(`未知资料类型：${String(args.kind)}`)
      const spaceId = typeof args.spaceId === 'string' ? args.spaceId : ''
      const input: KnowledgeItemInput = {
        title,
        kind: kind as KnowledgeKind,
        spaceId,
      }
      const owner = typeof args.owner === 'string' ? args.owner : undefined
      return store.createItem(input, owner ? { owner } : {})
    },
    'knowledge/itemRename': async (args) => {
      const itemId = requireString(args.itemId, 'itemId')
      const title = requireString(args.title, 'title')
      const ok = await store.renameItem(itemId, title)
      if (!ok) throw new Error(`资料不存在：${itemId}`)
      return { ok: true }
    },
    'knowledge/itemRemove': async (args) => {
      const itemId = requireString(args.itemId, 'itemId')
      const ok = await store.removeItem(itemId)
      if (!ok) throw new Error(`资料不存在：${itemId}`)
      return { ok: true }
    },
    // 目录驱动（真实 local 目录）：扫描 / 新建 / 重命名 / 删除
    'knowledge/dirTree': async () => {
      if (!deps.dir) throw new Error('目录驱动未就绪（knowledge local）')
      return deps.dir.tree()
    },
    'knowledge/dirCreate': async (args) => {
      if (!deps.dir) throw new Error('目录驱动未就绪（knowledge local）')
      const name = requireString(args.name, 'name')
      const parentRel = typeof args.parentRel === 'string' ? args.parentRel : ''
      const type = args.type === 'sheet' ? 'sheet' : args.type === 'folder' ? 'folder' : 'doc'
      return deps.dir.create(parentRel, name, type)
    },
    'knowledge/dirRename': async (args) => {
      if (!deps.dir) throw new Error('目录驱动未就绪（knowledge local）')
      const relPath = requireString(args.relPath, 'relPath')
      const newName = requireString(args.newName, 'newName')
      return deps.dir.rename(relPath, args.isDir === true, newName)
    },
    'knowledge/dirRemove': async (args) => {
      if (!deps.dir) throw new Error('目录驱动未就绪（knowledge local）')
      const relPath = requireString(args.relPath, 'relPath')
      return deps.dir.remove(relPath, args.isDir === true)
    },
    'knowledge/dirReadFile': async (args) => {
      if (!deps.dir) throw new Error('目录驱动未就绪（knowledge local）')
      const relPath = requireString(args.relPath, 'relPath')
      return deps.dir.readFile(relPath)
    },
    'knowledge/dirWriteFile': async (args) => {
      if (!deps.dir) throw new Error('目录驱动未就绪（knowledge local）')
      const relPath = requireString(args.relPath, 'relPath')
      if (typeof args.content !== 'string') throw new Error('content 必须为字符串')
      const res = await deps.dir.writeFile(relPath, args.content)
      // 写回后重新摄取该文件，让检索索引反映最新内容（fire-and-forget，失败不阻断保存）。
      if (deps.ingestPersonal) {
        void deps.ingestPersonal.ingestFile(res.hostPath).catch((e) => {
          log().warn(`写回后重新摄取失败（文件已保存，索引可能滞后）：${res.hostPath}（${String(e)}）`, {
            op: 'dirWriteFile',
            fields: { relPath, hostPath: res.hostPath },
          })
        })
      }
      return res
    },
    'knowledge/dirOpenExternal': async (args) => {
      if (!deps.dir) throw new Error('目录驱动未就绪（knowledge local）')
      const relPath = requireString(args.relPath, 'relPath')
      return deps.dir.openExternal(relPath)
    },
    'knowledge/dirRevealInFolder': async (args) => {
      if (!deps.dir) throw new Error('目录驱动未就绪（knowledge local）')
      const relPath = requireString(args.relPath, 'relPath')
      return deps.dir.revealInFolder(relPath)
    },
    // 手动上传摄取：转发给 ingest-personal 子进程（parse+chunk+向量/BM25/文本入库）
    'ingest/ingestFile': async (args) => {
      const filePath = requireString(args.filePath, 'filePath')
      if (!deps.ingestPersonal) throw new Error('摄取进程未就绪（ingest-personal）')
      return deps.ingestPersonal.ingestFile(filePath)
    },
    'ingest/status': async () => ({ available: Boolean(deps.ingestPersonal) }),
    // 运行时启停：设置页开关/目录/间隔经 RPC 下发 → 立即启停对应摄取子进程（不轮询 config.yml）
    'ingest/setEnabled': async (args) => {
      const role: 'personal' | 'scanner' | null =
        args.role === 'scanner' ? 'scanner' : args.role === 'personal' ? 'personal' : null
      if (!role) throw new Error('role 必须为 personal 或 scanner')
      if (typeof args.enabled !== 'boolean') throw new Error('enabled 必须为布尔值')
      if (!deps.ingestControl) throw new Error('摄取进程控制未就绪')
      const restart = args.restart === true
      return deps.ingestControl.setEnabled(role, args.enabled, restart)
    },
    // 手动上传落盘：复制源文件 → local/ 副本 + 摄取 + 写 file_path（见 deps.importFile）
    'ingest/importFile': async (args) => {
      const sourcePath = requireString(args.sourcePath, 'sourcePath')
      if (!deps.importFile) throw new Error('手动上传落盘未就绪')
      return deps.importFile(sourcePath)
    },
    // 拖拽落盘：按内容写入 local/<parentRel>/ + 摄取 + 写 file_path
    'ingest/importBuffer': async (args) => {
      const parentRel = typeof args.parentRel === 'string' ? args.parentRel : ''
      const name = requireString(args.name, 'name')
      const data = requireString(args.data, 'data')
      if (!deps.importBuffer) throw new Error('拖拽落盘未就绪')
      return deps.importBuffer(parentRel, name, data)
    },
  }
}
