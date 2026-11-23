/**
 * 权限 + 审批对象模型 —— 云端下发的「当前用户权限对象模型」（口径文档 §六）。
 *
 * ## 这个目录装什么
 *
 * | 文件 | 装什么 | 回答的问题 |
 * |---|---|---|
 * | `authorization.types.ts` | 资产授权契约（`AuthorizationEntry` / `AuthorizedAssetKind` / 判定读面） | **授权什么**（5 类 kind） |
 * | `permission-scope.types.ts` | 共用信封 `PermissionScope` / `RevisionStamp` | 这份清单是给**谁**的、哪一版 |
 * | `asset-catalog.types.ts` | 资产目录四类（连接器 / 模块 / 表单 / 操作） | **这是什么**（人可读归属） |
 * | `approval-policy.types.ts` | `ApprovalRule` / `ApproverSpec` / `ApprovalMatch` | **这次要不要人批、谁来批** |
 * | `approval-task.types.ts` | `ApprovalSubject` / `ApprovalTask` | **审的是什么、单据长什么样**（跨天落盘） |
 * | `approval-policy.dto.ts` | `ApprovalPolicyDto` | 审批策略的 wire 报文 |
 * | `reflect-tree.dto.ts` | `ReflectTreeDto` | 全域数映左树（**派生视图**） |
 * | `asset-eval.ts` | `evalAssets` / `viewAccess` / `buildReflectTree` / `locateView` / **`searchViews`** | **把上面几份数据算成树与读面**（纯函数；云端下发树时用不到） |
 * | `business-tools.ts` | `BUSINESS_TABLE_TOOL_IDS` / `isBusinessTableTool` | **哪些工具属业务轴**（⇒ 一律不进 `permission-matrix.json`） |
 *
 * ## ★ 与 `src/permission/` 不是一回事（别合）
 *
 * | | `src/permission/` | 本目录 |
 * |---|---|---|
 * | 回答 | **这次工具调用能不能过** | **这个员工能用哪些资产、哪些动作要人批** |
 * | 真源 | `config/permission-matrix.json`（**本地平台策略**） | **云端下发**（`revision` / `policyRevision`） |
 * | 词表 | `allow` / `ask` / `deny` / `hide` / `sandbox` | 授权 `prompt…operation` + 审批 `pass/approve/redact/limit/block` |
 * | 驱动 | 沙箱档位（只读 / 工作区写 / 完全访问） | 登录主体（租户 / 部门 / 团队 / 用户） |
 * | 形态 | 契约 + **加载器 + 引擎** | 目前**只有契约**（引擎后续落） |
 *
 * 两者只在 `tools/pre-execute` 的「五源 meet」**交汇**（任一不过即拦）—— **交汇 ≠ 同源**：
 * 前者的心智是「**这台机器的操作纪律**」（只读档不许写盘），
 * 后者是「**这个员工的公司授权 + 审批规则**」（销售能导出订单，但要主管批）。
 *
 * ⭐ 业务表工具（`dasep_table_list` / `dasep_export_xlsx` / `dasep_table_update` /
 * `dasep_table_delete`）**只走本目录这条轴**，因此**一个都不许写进 `permission-matrix.json`
 * 的 `toolGroups`** —— 清单与判据见 `business-tools.ts`（沙箱档位不参评业务授权）。
 *
 * ## 落点说明
 *
 * 本批 7 个文件**全部收在本目录**（含 2 个 wire 报文 DTO + 1 个从 `types/` 迁入的资产授权契约）—— 它们是**一个整包**
 * （同一 `revision`、同一主体、一次求值），放一起才看得清全貌。
 *
 * ⚠️ 这**有意偏离**了「所有云端报文一律放 `src/dtos/`」的既有约定（2026-10-15 用户拍板）：
 * `dtos/` 里那 6 个既有报文（authorization / permission / model-config / telemetry /
 * error-report / login）**一个不动**；`dtos/authorization.dto.ts` 与 `dtos/permission.dto.ts`
 * 只是被**扩展**（头部纳入共用信封 `PermissionScope`），仍留原地。
 */

export * from './authorization.types.ts'
export * from './permission-scope.types.ts'
export * from './asset-catalog.types.ts'
export * from './approval-policy.types.ts'
export * from './approval-task.types.ts'
export * from './approval-policy.dto.ts'
export * from './reflect-tree.dto.ts'
export * from './asset-eval.ts'
export * from './approval-eval.ts'
export * from './execution-eval.ts'
export * from './approval-task-builder.ts'
export * from './effect-runner.ts'
export * from './self-confirm.ts'
export * from './business-tools.ts'
export * from './business-approval-config.ts'
export * from './business-approval-overrides.ts'
export * from './business-approval-audit.ts'
export * from './risk-level.ts'
export * from './business-authorization.ts'
export * from './approver-matching.ts'
export * from './module-approval.types.ts'
