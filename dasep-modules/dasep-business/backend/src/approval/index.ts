/**
 * 业务审批判定真源 + 中枢注册 + 模块审核 dispatch/channel（dasep-business / backend / approval）—— 入口。
 *
 * - `data/business-catalog.ts`  判定真源：BUSINESS_ASSETS / BUSINESS_OPERATIONS / BUSINESS_VIEWS /
 *                              BUSINESS_CONNECTORS / BUSINESS_SPECS / BUSINESS_CATALOG / revision
 * - `data/approval-policy.ts`   审批策略 APPROVAL_POLICY + POLICY_REVISION（mock 真源，接云端后整目录删）
 * - `register.ts`              buildBusinessWriteRegistrations / registerBusinessTools（注册进审批中枢）
 * - `dispatch.ts`               businessDispatchHandler（模块审核接收：判定 + 建单挂起）
 * - `approval-channel.ts`       businessApprovalChannelMethods（channel `dasep.business.approval`）
 *
 * ⚠️ frontend 的 permission-catalog.ts 是 UI 投影；三处改动必须同步、revision 同版。
 */
export * from '../data/business-catalog.ts'
export * from '../data/approval-policy.ts'
export * from './register.ts'
export * from './dispatch.ts'
export * from './approval-channel.ts'
