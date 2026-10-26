/**
 * 技能管理真相源契约（dasep_skill）—— 前后端 / 宿主共用类型。
 *
 * 定位：技能**元数据与状态**入 SQLite（与 dasep_approval_task 同库 `~/.dasep/storage/dasep.db`），
 * 支撑展示 / 检索 / 查重 / 后期商户权限与安装审核；**执行面仍是 DSH 文件系统**
 * （skill-filesystem 扫描 `<skill>/SKILL.md` + watch 热发现），install_path 即两者关联点。
 *
 * 字段口径 = `dasep_skill` 表（见 dasep-storage/src/db/skill-schema.ts）：
 * - name 严格 kebab-case（对齐 DSH `^[a-z0-9]+(?:-[a-z0-9]+)*$`，表主键 / 查重键）；
 * - source / scope / state 预留商户权限与审核演进（P0 只使用 bundled|user / user / installed）；
 * - tags 检索用（展示筛选 / 后续 BM25）。
 */

/** 调用策略（对齐 DSH SKILL.md frontmatter 的 invocation 面）。 */
export interface SkillInvocation {
  modelInvocable: boolean
  userInvocable: boolean
}

/** 来源：bundled=内置打包 / official=官方市场 / team=团队 / community=社区 / user=用户自装。 */
export type SkillSource = 'bundled' | 'official' | 'team' | 'community' | 'user'

/** 作用域（预留商户统一权限配置）：user=用户级 / project=项目级 / merchant=商户级。 */
export type SkillScope = 'user' | 'project' | 'merchant'

/**
 * 安装状态（预留审核流程）：installed=已生效 / pending=待审核 / approved=已通过（待生效）/
 * denied=已拒绝 / update=待更新。P0 安装器只产生 installed；审核接入后按商户策略流转。
 */
export type SkillState = 'installed' | 'pending' | 'approved' | 'denied' | 'update'

/** 风险等级（对齐 dasep-desktop/assets/skill-pack.json 的 risk 口径）。 */
export type SkillRisk = 'low' | 'medium' | 'high'

/** dasep_skill 记录（领域对象，行 → 对象映射见 dasep-storage/src/db/skill-store.ts）。 */
export interface SkillRecord {
  name: string
  description: string
  whenToUse?: string
  invocation: SkillInvocation
  source: SkillSource
  scope: SkillScope
  state: SkillState
  /** 启用开关（详情右上角 switch）：禁用后聊天 `/` 目录不出现，但技能文件保留（可再启用）。 */
  enabled: boolean
  version: string
  /** 磁盘技能根下的绝对路径（执行面关联点；bundled 技能指向 assets 目录）。 */
  installPath: string
  /** SKILL.md 内容 sha256（查重 / 变更识别用）。 */
  fileHash: string
  tags?: string[]
  risk: SkillRisk
  installedBy?: string
  createdAt: number
  updatedAt: number
}

/** upsert 入参：name/description 必填，其余缺省走表默认值。 */
export interface SkillRecordInput {
  name: string
  description: string
  whenToUse?: string
  invocation?: SkillInvocation
  source?: SkillSource
  scope?: SkillScope
  state?: SkillState
  enabled?: boolean
  version?: string
  installPath?: string
  fileHash?: string
  tags?: string[]
  risk?: SkillRisk
  installedBy?: string
}

/** 技能 DAO 契约（实现层 dasep-storage；宿主经 createSkillStore(db) 取单例）。 */
export interface ISkillStore {
  list(): Promise<SkillRecord[]>
  getByName(name: string): Promise<SkillRecord | undefined>
  /** 按 name 幂等插入 / 更新（更新不动 created_at）。 */
  upsert(input: SkillRecordInput): Promise<SkillRecord>
  /** 删除一条；记录不存在返回 false。 */
  remove(name: string): Promise<boolean>
  count(): Promise<number>
}
