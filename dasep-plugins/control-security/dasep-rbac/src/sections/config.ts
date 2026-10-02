/** 授权判定装配契约（§3.1.1：契约独立于装配入口）。 */

/** cordis.yml 中声明的全部配置项 */
export interface RbacConfig {
  /** 未命中任何规则时的默认结论（建议 deny）（默认 false） */
  default_allow?: boolean
  /** 高危资产新建授权默认拒绝（默认 true） */
  high_risk_default_deny?: boolean
  /** 角色作为正交标签时是否取并集（默认 true） */
  enable_role_union?: boolean
  /** 临时授权到期前预警提前量（默认 24） */
  temporary_grant_warn_hours?: number
}
