/**
 * 资料库模块 RPC channel（走 dasepRPC：自定义 channel，非 DSH 官方 @Remote）。
 *
 * channel 名 `dasep-knowledge` + 方法表 `<namespace>/<method>`（knowledge/groupList、
 * spaceList、itemListBySpace、itemListLocal、itemListRecent、itemGet、itemCreate、
 * itemRename、itemRemove）。经 dasep-core 的 `registerModuleChannel` 挂到
 * `/api/dasep-knowledge/*`；前端用 dasep-common 的 `createDshRpc().call('dasep-knowledge/knowledge/…', …)`。
 *
 * ⚠️ 契约归属：channel/方法常量与 DTO **只在本模块**（backend 与 frontend 各一份，靠模块内
 * 约定对齐），不放进 dasep-common——资料库是完全独立的模块。
 */
import type { ModuleRpcMethods } from '@dasep-ai/core'
import type { KnowledgeItemInput, KnowledgeKind } from './knowledge.types.js'
import type { KnowledgeStore } from './knowledge-store.js'

/** 资料库 RPC channel（与 plugin.manifest.yml 的 backend.rpc.channel 同源）。 */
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
} as const

const KIND_SET: ReadonlySet<string> = new Set(['doc', 'sheet', 'skill', 'prompt'])

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} 必须为非空字符串`)
  }
  return value.trim()
}

/** 组装资料库方法表（注入 store）。 */
export function knowledgeChannelMethods(store: KnowledgeStore): ModuleRpcMethods {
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
  }
}
