/**
 * 「一句话建团队」共享契约（零依赖纯类型 + 常量）。
 *
 * 这个文件刻意不 import 任何模块：它经 `domain/index.ts` 桶导出给**前端**复用，
 * 一旦牵连 ticket-core / node:fs，前端 tsc 会去检查一堆无关文件（见 domain/index.ts 注释）。
 * 文案真源在 `skills/team-builder/`，这里只放字段名与阈值。
 */

/** 内置技能名（DB `dasep_skill.name` 与 SKILL.md frontmatter 同名，kebab-case）。 */
export const TEAM_BUILDER_SKILL_NAME = 'dasep-employee-team-builder'

/** DB 种子用的技能元信息（与 SKILL.md frontmatter 对齐）。 */
export const TEAM_BUILDER_SKILL_DESCRIPTION =
  '一句话协助创建数字员工团队。从用户的业务自述推导岗位，为每个员工配好技能、能力白名单与人设，创建团队群并把员工拉进群。适用于任何行业、任何规模的业务。'
export const TEAM_BUILDER_SKILL_WHEN_TO_USE =
  '用户描述自己的业务（做什么、日常环节、想让数字员工分担的事）并要求「帮我建个团队 / 组建团队 / 创建数字员工团队 / 按这个业务配几个人 / 组建一个小组」时使用。'

/** 一次最多建几个业务员工（不含内置管家）。 */
export const TEAM_DRAFT_MAX_EMPLOYEES = 6

/** 用户原文入参上限，与群聊消息上限同量级。 */
export const TEAM_DRAFT_MAX_BUSINESS_CHARS = 2000

/**
 * 群级提示词长度上限（2026-11-25）。
 *
 * 为什么卡在 2000 字：这段每轮都进系统提示（群会话里每名员工都带），
 * 超过这个量级就不是「设定」而是「手册」，会把身份与边界挤到后面、还白烧 token。
 * 长文档应该进团队知识库/工作空间，群设定只留「对象 / 数据口径 / 权限与发布 / 交付去处」四项。
 */
export const TEAM_PROMPT_MAX_CHARS = 2000

/**
 * 这里**没有**岗位模板 / 默认岗位常量：岗位与团队名一律由模型从用户自述推导，
 * 可用能力与技能清单在每次请求时从权限矩阵、dasep_skill 现读注入提示词。
 */

/** 三档权限。与 `config/permission-matrix.json` 的 policy 键一致。 */
export type TeamProvisionSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** 草案里的一个员工（前端确认卡与提交接口共用）。 */
export interface TeamDraftEmployee {
  /** 岗位唯一标识（模型生成，kebab-case），仅用于去重与前端展示，不落库。 */
  key: string
  name: string
  role: string
  persona: string
  capabilities: string[]
  skills: string[]
  tags: string[]
  sandboxMode: TeamProvisionSandboxMode
}

/** 团队草案。 */
export interface TeamDraft {
  teamName: string
  /** 用户原文，仅用于人设上下文与审计留痕。 */
  business: string
  /**
   * 群级提示词（2026-11-25）：这个团队「服务对象 / 数据口径 / 权限与发布 / 交付去处」。
   * 由模型从业务自述里提炼，建群时一次落库；空/缺省 = 不注入（用户可以事后在群设置里补）。
   */
  teamPrompt?: string
  employees: TeamDraftEmployee[]
  quota?: Record<string, number>
}

/** 落库后每个员工的结果。 */
export interface TeamProvisionEmployeeResult {
  key: string
  id: string
  name: string
  /** 实际写入的技能（已过滤掉未安装的）。 */
  skills: string[]
  /** 实际写入的能力白名单（已归一成在册工具名）。 */
  capabilities: string[]
}

/** 落库结果。 */
export interface TeamProvisionResult {
  teamId: string
  teamName: string
  /** 服务端强制指定的 Lead（内置管家）。 */
  leadEmployeeId: string
  employees: TeamProvisionEmployeeResult[]
  /** 业务员工数 + 1（内置管家）。 */
  memberCount: number
}

/** 草案校验结果。 */
export interface TeamDraftValidation {
  ok: boolean
  errors: string[]
  /** ok=true 时为清洗后的草案；否则 undefined。 */
  draft?: TeamDraft
}

/**
 * 异常日志的统一上下文：错误文案 + 调用栈。
 *
 * 「一句话建团队」跨 RPC → 生成器 → LLM → 校验 → 事务五层，任何一层抛错都要能
 * 直接看出是哪一层、哪次请求；只记 `String(err)` 会丢掉 stack，排查时只能靠猜。
 * 零依赖纯函数，前后端都能用（经 domain barrel 导出）。
 */
export function errorContext(err: unknown): { error: string; stack: string } {
  return {
    error: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? (err.stack ?? '') : '',
  }
}

/** 业务自述的日志摘要：够定位「用户当时说了什么」，又不把 2000 字全文塞进日志文件。 */
export function businessExcerpt(business: string, max = 200): string {
  return business.slice(0, max)
}
