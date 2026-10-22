/**
 * 业务审批判定真源 + 中枢注册（dasep-business / backend / approval）—— 入口。
 *
 * - `business-catalog.ts`  判定真源：BUSINESS_ASSETS / BUSINESS_OPERATIONS / BUSINESS_VIEWS /
 *                          BUSINESS_CONNECTORS / BUSINESS_SPECS / BUSINESS_CATALOG / revision
 * - `approval-policy.ts`  审批策略 APPROVAL_POLICY + POLICY_REVISION（由桌面 data/ 迁移）
 * - `register.ts`          buildBusinessWriteRegistrations / registerBusinessTools（注册进审批中枢）
 *
 * ⚠️ frontend 的 permission-catalog.ts 是 UI 投影；两处改动必须同步、revision 同版。
 */
export * from './business-catalog.ts'
export * from './approval-policy.ts'
export * from './register.ts'
