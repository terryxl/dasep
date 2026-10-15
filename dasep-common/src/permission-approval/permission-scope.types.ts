/**
 * 「按用户下发的统一信封」契约：主体范围（`PermissionScope`）+ 版本戳（`RevisionStamp`）。
 *
 * ## 为什么单独一个文件（而不是并进 `authorization.types.ts`）
 *
 * 它是**四个面共用的头部** —— 资产授权（`AuthorizedAssetsDto`）、系统权限
 * （`GetPermissionsDto`）、审批策略（`ApprovalPolicyDto`）、全域数映树（`ReflectTreeDto`）
 * 全部按同一个主体求值、共用同一 `revision`。
 * 塞进授权文件里，会让「系统权限」「审批策略」两个 DTO 都去 import「授权」模块，语义倒挂。
 *
 * ## 与「本地三档权限矩阵」无关（★ 别混）
 *
 * `src/permission/`（`PermissionMatrix` / `PermissionDecisionKind`）是**本地沙箱能力边界**
 * （能不能写文件 / 跑命令 / 访问网络），由平台策略文件驱动、**不随本信封下发**。
 * 本信封是**云端 RBAC**（谁能用哪些资产 / 哪些动作要人批）。
 *
 * 口径：`docs/dasep/unified-permission-rbac.zh.md` §6.1。
 */

/**
 * 主体范围 —— 「这份清单是给谁的」。
 *
 * 前三项是既有三件套（`AuthorizedAssetsDto` / `GetPermissionsDto` 早已有，**字段名不变**）；
 * 后三项是 §6.1 补全（全部可选 ⇒ 旧报文可原样解析）。
 */
export interface PermissionScope {
    /** 租户（SaaS 一级隔离）；★ 本地模式 = `'local'`（§6.7.1 云占位字段） */
    merchantId: string
    /** 当前用户所属部门 */
    departmentId: string
    /**
     * ★ 部门祖先链（含自身，根 → 本部门）。
     *
     * §2.3 修正 1 的 `subjectMatches` 需要它 —— 没有它，客户端**只能**对「精确等于本部门 id」
     * 的规则求值，部门树的**向下继承**退化成「云端单方面算好的事」；§3.5 要求「下一次 A 层
     * 判定按新清单重新求值」，那时拿不到祖先链就只能 fail-closed。
     * **建议下发**（就是本部门祖先的 id 列表，不含敏感信息）。
     */
    departmentPath?: readonly string[]
    /** 当前用户 */
    userId: string
    /**
     * 当前用户的**显示名**（人可读，如「陈伟」）。
     *
     * 与 `userId` 并列而非替代 —— 页面头部 / 审核卡要显示「这是谁的清单」，
     * 而 `userId` 是给判定用的（`subject` 匹配）。
     * 命名沿用既有 `session/cloud-link.ts` 的 `userName`（不另造 `nickname` / `displayName`）。
     * **可选** ⇒ 旧报文可原样解析。
     */
    userName?: string
    /** 角色标签（正交维度，**不构成层级**，§2.2） */
    roles?: readonly string[]
    /** 团队 = 角色组（§2.2 ③ 层「按团队批量授权」的来源） */
    teamIds?: readonly string[]
}

/**
 * 版本戳 —— 「这份清单是哪一版」。
 *
 * ⚠️ **`revision` 必须与「角色 / 团队成员变更」同源**（§3.5 / C2）——
 * 角色变了而 `revision` 没变 ⇒ 整包被当作「未变」丢弃 ⇒ 权限热更新**静默失效**。
 */
export interface RevisionStamp {
    /** 已求值清单的内容版本（幂等依据；未变则整包丢弃） */
    revision: string
    /**
     * ★ 策略版本（授权策略 + 审批策略）。
     *
     * 与 `revision` **并列而非合并** —— 便于分别缓存与回溯：
     * 只有 `policyRevision` 变（改了「要不要批」的规则，但用户资产没变）时，
     * 云端可只让客户端重拉策略，不必整包重发。
     */
    policyRevision?: string
    /** 拉取时间（ISO 8601） */
    fetchedAt: string
}
