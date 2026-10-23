/**
 * 资料库 DAO（dasep_knowledge_*）—— 空间/分组/条目 的读写。
 *
 * 连接由外部（apply）提供并维持；本 store 只持有 IAppDb，不负责 open/close。
 * updated 存 epoch 毫秒，wire 直接返回；前端展示层换算相对时间文案。
 */
import { randomUUID } from 'node:crypto'
import type { IAppDb } from '@dasep-ai/common'
import type {
  KnowledgeGroup,
  KnowledgeGroupId,
  KnowledgeItem,
  KnowledgeItemInput,
  KnowledgeSpace,
} from './knowledge.types.js'

const KIND_SET: ReadonlySet<string> = new Set(['doc', 'sheet', 'skill', 'prompt'])
const GROUP_SET: ReadonlySet<string> = new Set(['mine', 'team'])

interface RawItemRow {
  item_id: string
  title: string
  kind: string
  space_id: string
  owner: string
  updated: number
  local: number
  created_at: number
}

function toItem(r: RawItemRow): KnowledgeItem | undefined {
  if (!KIND_SET.has(r.kind)) return undefined
  return {
    itemId: r.item_id,
    title: r.title,
    kind: r.kind as KnowledgeItem['kind'],
    spaceId: r.space_id,
    local: r.local === 1,
    owner: r.owner,
    updated: r.updated,
    createdAt: r.created_at,
  }
}

async function queryItems(db: IAppDb, sql: string, params: (string | number)[] = []): Promise<KnowledgeItem[]> {
  const rows = await db.query<RawItemRow>(sql, params)
  return rows.map(toItem).filter((r): r is KnowledgeItem => r !== undefined)
}

export interface KnowledgeStore {
  listGroups(): Promise<KnowledgeGroup[]>
  listSpaces(): Promise<KnowledgeSpace[]>
  listItemsBySpace(spaceId: string): Promise<KnowledgeItem[]>
  listLocalItems(): Promise<KnowledgeItem[]>
  listRecentItems(limit?: number): Promise<KnowledgeItem[]>
  listAllItems(): Promise<KnowledgeItem[]>
  getItem(itemId: string): Promise<KnowledgeItem | undefined>
  createItem(input: KnowledgeItemInput, ctx?: { owner?: string }): Promise<KnowledgeItem>
  renameItem(itemId: string, title: string): Promise<boolean>
  removeItem(itemId: string): Promise<boolean>
}

/** 组装资料库 DAO。 */
export function createKnowledgeStore(db: IAppDb): KnowledgeStore {
  async function listGroups(): Promise<KnowledgeGroup[]> {
    const rows = await db.query<{ group_id: string; title: string; icon: string; sort: number }>(
      'SELECT group_id, title, icon, sort FROM dasep_knowledge_group ORDER BY sort ASC',
    )
    return rows
      .filter((r) => GROUP_SET.has(r.group_id))
      .map((r) => ({ groupId: r.group_id as KnowledgeGroupId, title: r.title, icon: r.icon, sort: r.sort }))
  }

  async function listSpaces(): Promise<KnowledgeSpace[]> {
    const rows = await db.query<{ space_id: string; name: string; group_id: string; sort: number }>(
      'SELECT space_id, name, group_id, sort FROM dasep_knowledge_space ORDER BY sort ASC',
    )
    return rows
      .filter((r) => GROUP_SET.has(r.group_id))
      .map((r) => ({ spaceId: r.space_id, name: r.name, groupId: r.group_id as KnowledgeGroupId, sort: r.sort }))
  }

  async function listItemsBySpace(spaceId: string): Promise<KnowledgeItem[]> {
    return queryItems(
      db,
      'SELECT item_id, title, kind, space_id, owner, updated, local, created_at FROM dasep_knowledge_item WHERE space_id=? ORDER BY updated DESC',
      [spaceId],
    )
  }

  async function listLocalItems(): Promise<KnowledgeItem[]> {
    return queryItems(
      db,
      `SELECT item_id, title, kind, space_id, owner, updated, local, created_at
       FROM dasep_knowledge_item WHERE local=1 ORDER BY updated DESC`,
    )
  }

  async function listRecentItems(limit = 50): Promise<KnowledgeItem[]> {
    return queryItems(
      db,
      `SELECT item_id, title, kind, space_id, owner, updated, local, created_at
       FROM dasep_knowledge_item ORDER BY updated DESC LIMIT ?`,
      [limit],
    )
  }

  async function listAllItems(): Promise<KnowledgeItem[]> {
    return queryItems(
      db,
      'SELECT item_id, title, kind, space_id, owner, updated, local, created_at FROM dasep_knowledge_item ORDER BY updated DESC',
    )
  }

  async function getItem(itemId: string): Promise<KnowledgeItem | undefined> {
    const list = await queryItems(
      db,
      'SELECT item_id, title, kind, space_id, owner, updated, local, created_at FROM dasep_knowledge_item WHERE item_id=?',
      [itemId],
    )
    return list.length > 0 ? list[0] : undefined
  }

  async function createItem(input: KnowledgeItemInput, ctx: { owner?: string } = {}): Promise<KnowledgeItem> {
    const itemId = randomUUID()
    const now = Date.now()
    const owner = (ctx.owner ?? input.owner ?? '').trim()
    await db.exec(
      `INSERT INTO dasep_knowledge_item
         (item_id, title, kind, space_id, owner, updated, local, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [itemId, input.title, input.kind, input.spaceId, owner, now, input.spaceId === '' ? 1 : 0, now],
    )
    return {
      itemId,
      title: input.title,
      kind: input.kind,
      spaceId: input.spaceId,
      local: input.spaceId === '',
      owner,
      updated: now,
      createdAt: now,
    }
  }

  async function renameItem(itemId: string, title: string): Promise<boolean> {
    const rows = await db.query<{ item_id: string }>(
      'SELECT item_id FROM dasep_knowledge_item WHERE item_id=?',
      [itemId],
    )
    if (rows.length === 0) return false
    await db.exec(
      'UPDATE dasep_knowledge_item SET title=?, updated=strftime(\'%s\',\'now\')*1000 WHERE item_id=?',
      [title, itemId],
    )
    return true
  }

  async function removeItem(itemId: string): Promise<boolean> {
    const rows = await db.query<{ item_id: string }>(
      'SELECT item_id FROM dasep_knowledge_item WHERE item_id=?',
      [itemId],
    )
    if (rows.length === 0) return false
    await db.exec('DELETE FROM dasep_knowledge_item WHERE item_id=?', [itemId])
    return true
  }

  return {
    listGroups,
    listSpaces,
    listItemsBySpace,
    listLocalItems,
    listRecentItems,
    listAllItems,
    getItem,
    createItem,
    renameItem,
    removeItem,
  }
}
