/**
 * 知识库 DAO（dasep_knowledge_*）—— 空间/分组/条目/切片 的读写。
 *
 * 连接由外部（apply）提供并维持；本 store 只持有 IAppDb，不负责 open/close。
 * updated 存 epoch 毫秒，wire 直接返回；前端展示层换算相对时间文案。
 * item 附带源文件路径（目录摄取 source_path / 落盘 file_path）；chunk 是检索片段
 * （文本 + 标题路径，向量存向量库，chunk 表供 BM25/溯源）。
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

/** item 查询列（统一定义，避免各方法漏列）。 */
const ITEM_COLS = 'item_id, title, kind, space_id, owner, updated, local, created_at, source_path, file_path'

interface RawItemRow {
  item_id: string
  title: string
  kind: string
  space_id: string
  owner: string
  updated: number
  local: number
  created_at: number
  source_path: string
  file_path: string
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
    sourcePath: r.source_path ? r.source_path : undefined,
    filePath: r.file_path ? r.file_path : undefined,
  }
}

async function queryItems(db: IAppDb, sql: string, params: (string | number)[] = []): Promise<KnowledgeItem[]> {
  const rows = await db.query<RawItemRow>(sql, params)
  return rows.map(toItem).filter((r): r is KnowledgeItem => r !== undefined)
}

/** 切片行。 */
export interface KnowledgeChunkRow {
  chunkId: string
  itemId: string
  index: number
  text: string
  headingPath: string[]
}

/** 切片入参（摄取引擎产出的结构感知切片）。 */
export interface KnowledgeChunkInput {
  index: number
  text: string
  headingPath: string[]
}

interface RawChunkRow {
  chunk_id: string
  item_id: string
  idx: number
  text: string
  heading_path: string
}

function toChunk(r: RawChunkRow): KnowledgeChunkRow {
  let headingPath: string[] = []
  try {
    const p = JSON.parse(r.heading_path)
    if (Array.isArray(p)) headingPath = p
  } catch {
    headingPath = []
  }
  return { chunkId: r.chunk_id, itemId: r.item_id, index: r.idx, text: r.text, headingPath }
}

export interface KnowledgeStore {
  listGroups(): Promise<KnowledgeGroup[]>
  listSpaces(): Promise<KnowledgeSpace[]>
  listItemsBySpace(spaceId: string): Promise<KnowledgeItem[]>
  listLocalItems(): Promise<KnowledgeItem[]>
  listRecentItems(limit?: number): Promise<KnowledgeItem[]>
  listAllItems(): Promise<KnowledgeItem[]>
  getItem(itemId: string): Promise<KnowledgeItem | undefined>
  /** 按源文件绝对路径找条目（摄取/删除定位；目录摄取唯一键）。 */
  findItemBySource(sourcePath: string): Promise<KnowledgeItem | undefined>
  createItem(input: KnowledgeItemInput, ctx?: { owner?: string }): Promise<KnowledgeItem>
  renameItem(itemId: string, title: string): Promise<boolean>
  removeItem(itemId: string): Promise<boolean>
  /** 更新条目落盘路径（手动上传：local/ 副本；失败返回 false）。 */
  updateFilePath(itemId: string, filePath: string): Promise<boolean>
  /** 更新条目源文件路径（目录驱动：文件重命名后同步 source_path）。 */
  updateSourcePath(itemId: string, sourcePath: string): Promise<boolean>
  /** 写入一批切片（返回生成的 chunkId 列表，向量 id 与之对应）。 */
  insertChunks(itemId: string, chunks: KnowledgeChunkInput[]): Promise<{ chunkId: string; index: number }[]>
  /** 移除某条目的全部切片（重摄取/删除时清理）。 */
  removeChunksByItem(itemId: string): Promise<void>
  /** 取某条目的切片（溯源/检索回显）。 */
  chunksByItem(itemId: string): Promise<KnowledgeChunkRow[]>
}

/** 组装知识库 DAO。 */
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
      `SELECT ${ITEM_COLS} FROM dasep_knowledge_item WHERE space_id=? ORDER BY updated DESC`,
      [spaceId],
    )
  }

  async function listLocalItems(): Promise<KnowledgeItem[]> {
    return queryItems(
      db,
      `SELECT ${ITEM_COLS} FROM dasep_knowledge_item WHERE local=1 ORDER BY updated DESC`,
    )
  }

  async function listRecentItems(limit = 50): Promise<KnowledgeItem[]> {
    return queryItems(
      db,
      `SELECT ${ITEM_COLS} FROM dasep_knowledge_item ORDER BY updated DESC LIMIT ?`,
      [limit],
    )
  }

  async function listAllItems(): Promise<KnowledgeItem[]> {
    return queryItems(
      db,
      `SELECT ${ITEM_COLS} FROM dasep_knowledge_item ORDER BY updated DESC`,
    )
  }

  async function getItem(itemId: string): Promise<KnowledgeItem | undefined> {
    const list = await queryItems(
      db,
      `SELECT ${ITEM_COLS} FROM dasep_knowledge_item WHERE item_id=?`,
      [itemId],
    )
    return list.length > 0 ? list[0] : undefined
  }

  async function findItemBySource(sourcePath: string): Promise<KnowledgeItem | undefined> {
    const list = await queryItems(
      db,
      `SELECT ${ITEM_COLS} FROM dasep_knowledge_item WHERE source_path=? LIMIT 1`,
      [sourcePath],
    )
    return list.length > 0 ? list[0] : undefined
  }

  async function createItem(input: KnowledgeItemInput, ctx: { owner?: string } = {}): Promise<KnowledgeItem> {
    const itemId = randomUUID()
    const now = Date.now()
    const owner = (ctx.owner ?? input.owner ?? '').trim()
    await db.exec(
      `INSERT INTO dasep_knowledge_item
         (item_id, title, kind, space_id, owner, updated, local, created_at, source_path, file_path)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        itemId,
        input.title,
        input.kind,
        input.spaceId,
        owner,
        now,
        input.spaceId === '' ? 1 : 0,
        now,
        input.sourcePath ?? '',
        input.filePath ?? '',
      ],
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
      sourcePath: input.sourcePath,
      filePath: input.filePath,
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
    // 级联清理切片（向量由调用方经向量库按 chunk id 清理）
    await db.exec('DELETE FROM dasep_knowledge_chunk WHERE item_id=?', [itemId])
    await db.exec('DELETE FROM dasep_knowledge_item WHERE item_id=?', [itemId])
    return true
  }

  async function updateFilePath(itemId: string, filePath: string): Promise<boolean> {
    const rows = await db.query<{ item_id: string }>(
      'SELECT item_id FROM dasep_knowledge_item WHERE item_id=?',
      [itemId],
    )
    if (rows.length === 0) return false
    await db.exec(
      'UPDATE dasep_knowledge_item SET file_path=?, updated=strftime(\'%s\',\'now\')*1000 WHERE item_id=?',
      [filePath, itemId],
    )
    return true
  }

  async function updateSourcePath(itemId: string, sourcePath: string): Promise<boolean> {
    const rows = await db.query<{ item_id: string }>(
      'SELECT item_id FROM dasep_knowledge_item WHERE item_id=?',
      [itemId],
    )
    if (rows.length === 0) return false
    await db.exec(
      'UPDATE dasep_knowledge_item SET source_path=?, file_path=?, updated=strftime(\'%s\',\'now\')*1000 WHERE item_id=?',
      [sourcePath, sourcePath, itemId],
    )
    return true
  }

  async function insertChunks(itemId: string, chunks: KnowledgeChunkInput[]): Promise<{ chunkId: string; index: number }[]> {
    const out: { chunkId: string; index: number }[] = []
    for (const c of chunks) {
      const chunkId = randomUUID()
      await db.exec(
        `INSERT INTO dasep_knowledge_chunk (chunk_id, item_id, idx, text, heading_path) VALUES (?, ?, ?, ?, ?)`,
        [chunkId, itemId, c.index, c.text, JSON.stringify(c.headingPath ?? [])],
      )
      out.push({ chunkId, index: c.index })
    }
    return out
  }

  async function removeChunksByItem(itemId: string): Promise<void> {
    await db.exec('DELETE FROM dasep_knowledge_chunk WHERE item_id=?', [itemId])
  }

  async function chunksByItem(itemId: string): Promise<KnowledgeChunkRow[]> {
    const rows = await db.query<RawChunkRow>(
      'SELECT chunk_id, item_id, idx, text, heading_path FROM dasep_knowledge_chunk WHERE item_id=? ORDER BY idx ASC',
      [itemId],
    )
    return rows.map(toChunk)
  }

  return {
    listGroups,
    listSpaces,
    listItemsBySpace,
    listLocalItems,
    listRecentItems,
    listAllItems,
    getItem,
    findItemBySource,
    createItem,
    renameItem,
    removeItem,
    updateFilePath,
    updateSourcePath,
    insertChunks,
    removeChunksByItem,
    chunksByItem,
  }
}
