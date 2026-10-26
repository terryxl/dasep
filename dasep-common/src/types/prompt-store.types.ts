/**
 * 提示词管理真相源契约（dasep_prompt）—— 前后端 / 宿主共用类型。
 *
 * 定位：提示词**本体与元数据全部入 SQLite**（与 dasep_skill / dasep_approval_task 同库
 * `~/.dasep/storage/dasep.db`），DB 即唯一真相源——提示词是纯文本模板，无执行层，
 * 不需要文件系统落盘（区别于技能：技能需落盘技能根供 DSH watch 执行）。
 *
 * 字段口径 = `dasep_prompt` 表（见 dasep-storage/src/db/prompt-schema.ts）：
 * - name 严格 kebab-case（与 DSH 技能名同规则，主键 / 查重键，为后续 slash 命令复用）；
 * - content 为模板正文（markdown，唯一真相源）；
 * - source / scope / state 预留商户权限与审核演进（P0 默认 user / user / approved）。
 */

/** 来源：bundled=内置 / official=官方市场 / team=团队 / community=社区 / user=用户创建。 */
export type PromptSource = 'bundled' | 'official' | 'team' | 'community' | 'user'

/** 作用域（预留商户统一权限配置）：user=用户级 / project=项目级 / merchant=商户级。 */
export type PromptScope = 'user' | 'project' | 'merchant'

/**
 * 状态（预留审核流程）：pending=待审核 / approved=已通过（P0 创建默认 approved，免审直接可用）/
 * denied=已拒绝。审核接入后按商户策略流转。
 */
export type PromptState = 'pending' | 'approved' | 'denied'

/** dasep_prompt 记录（领域对象，行 → 对象映射见 dasep-storage/src/db/prompt-store.ts）。 */
export interface PromptRecord {
  name: string
  description: string
  /** 模板正文（markdown）——提示词的唯一真相源。 */
  content: string
  category?: string
  tags?: string[]
  version: string
  source: PromptSource
  scope: PromptScope
  state: PromptState
  /** 启用开关（详情右上角 switch）：禁用后聊天 `/` 目录不出现，但记录保留（可再启用）。 */
  enabled: boolean
  installedBy?: string
  createdAt: number
  updatedAt: number
}

/** 创建 / upsert 入参：name/description/content 必填，其余缺省走表默认值。 */
export interface CreatePromptInput {
  name: string
  description: string
  content: string
  category?: string
  tags?: string[]
  version?: string
  source?: PromptSource
  scope?: PromptScope
  state?: PromptState
  enabled?: boolean
  installedBy?: string
}

/** 提示词 DAO 契约（实现层 dasep-storage；宿主经 createPromptStore(db) 取单例）。 */
export interface IPromptStore {
  list(): Promise<PromptRecord[]>
  getByName(name: string): Promise<PromptRecord | undefined>
  /** 按 name 幂等插入 / 更新（更新不动 created_at）。 */
  upsert(input: CreatePromptInput): Promise<PromptRecord>
  /** 删除一条；记录不存在返回 false。 */
  remove(name: string): Promise<boolean>
  count(): Promise<number>
}
