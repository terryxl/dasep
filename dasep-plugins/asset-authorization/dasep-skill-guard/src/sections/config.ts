/** skill / 连接器授权强制点契约（§3.1.1：契约独立于装配入口）。 */

/** cordis.yml 中声明的全部配置项（一期授权拦截不消费它们，保留声明以与 cordis.yml 对齐） */
export interface SkillGuardConfig {
  /** 写类操作强制审核，平台级不可关闭（A-12）（默认 true） */
  enforce_write_approval?: boolean
  /** 写类工具的 HTTP 方法特征（默认 ["POST","PUT","PATCH","DELETE"]） */
  write_tool_patterns?: unknown[]
  /** 只读类是否可配置免审（默认 true） */
  read_only_no_approval?: boolean
  /** 子智能体继承且不可剥离工具过滤器（默认 true） */
  child_scope_inherit?: boolean
  /** 是否拦截源码中的疑似凭证明文（默认 true） */
  block_credential_literal?: boolean
}
