/**
 * 业务审批判定真源 + 中枢注册 + 模块审核 dispatch/channel（dasep-business / backend / approval）—— 入口。
 *
 * - `data/business-catalog.ts`  业务目录（**真实数据驱动**）：连接器 / 表单 / 操作 / 授权 / 契约，
 *                             启动期由 `buildReflectCatalog()` 注入；含 `BUSINESS_CATALOG`（审批反查）
 * - `data/approval-policy.ts`   审批策略 APPROVAL_POLICY + POLICY_REVISION（SaaS 策略模板）
 * - `register.ts`              buildBusinessWriteRegistrations / registerBusinessTools（注册进审批中枢）
 * - `dispatch.ts`               businessDispatchHandler（模块审核接收：判定 + 建单挂起）
 * - `approval-channel.ts`       businessApprovalChannelMethods（channel `dasep.business.approval`）
 *
 * ⚠️ 审批只在 **SaaS**（跨用户业务审批）需要；本地不注册写类工具、不建单。
 * ⚠️ frontend 的 permission-catalog.ts 是 UI 投影；三处改动必须同步、revision 同版。
 */
export * from '../data/business-catalog.ts'
export * from '../data/approval-policy.ts'
export * from './register.ts'
export * from './dispatch.ts'
export * from './approval-channel.ts'
