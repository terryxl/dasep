/**
 * 知识库（knowledge）领域契约（dasep-common，零依赖，浏览器安全）。
 *
 * 定位：知识库模块「前后端共享契约」的**单一真源**，杜绝 backend/frontend 各写一份。
 * 数据模型对齐桌面现有知识库（dasep-desktop/data/library.ts）：
 * 左侧「最近 / 本地产物 / 我的空间·团队空间（分组 → 空间）」两级结构，
 * 右侧是空间/分组下的文档条目。字段口径 = 本文件类型。
 *
 * 口径与 backend `dasep-knowledge/knowledge.types.ts`、前端 `knowledge.rpc.ts` 一致。
 */

/** 资料类型：文档 / 表格 / 技能 / 提示词。 */
export type KnowledgeKind = 'doc' | 'sheet' | 'skill' | 'prompt'

/** 空间分组：我的空间 / 团队空间。 */
export type KnowledgeGroupId = 'mine' | 'team'

/** 空间分组（我的空间 / 团队空间）。 */
export interface KnowledgeGroup {
  groupId: KnowledgeGroupId
  title: string
  icon: string
  sort: number
}

/** 空间（文件夹），归属某个分组。 */
export interface KnowledgeSpace {
  spaceId: string
  name: string
  groupId: KnowledgeGroupId
  sort: number
}

/** 资料条目（文档 / 表格 / 技能 / 提示词）。 */
export interface KnowledgeItem {
  itemId: string
  title: string
  kind: KnowledgeKind
  /** 所属空间 id；本地产物（无空间归属）为空串。 */
  spaceId: string
  /** 是否本地产物（spaceId 为空串且 local=1）。 */
  local: boolean
  /** 更新人。 */
  owner: string
  /** 更新时间（epoch 毫秒，展示层转相对文案）。 */
  updated: number
  createdAt: number
  /** 源文件绝对路径（目录摄取：只索引外部文件，本体不动）。 */
  sourcePath?: string
  /** 落盘路径（手动上传/创建：storage/knowledge/local 下，相对或绝对）。 */
  filePath?: string
}

/** 创建条目入参。 */
export interface KnowledgeItemInput {
  title: string
  kind: KnowledgeKind
  spaceId: string
  owner?: string
  /** 源文件绝对路径（目录摄取：只索引外部文件，本体不动）。 */
  sourcePath?: string
  /** 落盘路径（手动上传/创建：storage/knowledge/local 下，相对或绝对）。 */
  filePath?: string
}

/** 条目 wire 返回：updated 转 epoch 毫秒，前端展示层换算相对时间。 */
export type KnowledgeItemWire = KnowledgeItem

/** 资料类型白名单（校验用）。 */
export const KNOWLEDGE_KINDS: readonly KnowledgeKind[] = ['doc', 'sheet', 'skill', 'prompt'] as const
