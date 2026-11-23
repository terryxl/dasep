/**
 * 业务审批判定真源 + 中枢注册 + 模块审核 dispatch/channel（dasep-business / backend / approval）—— 入口。
 *
 * - `data/business-catalog.ts`  业务目录（**真实数据驱动**）：连接器 / 表单 / 操作 / 授权 / 契约，
 *                             启动期由 `buildReflectCatalog()` 注入；含 `BUSINESS_CATALOG`（审批反查）
 * - `register.ts`              buildBusinessWriteRegistrations / registerBusinessTools（注册进审批中枢）
 * - `dispatch.ts`               businessDispatchHandler（模块审核接收：判定 + 建单挂起）
 * - `approval-channel.ts`       businessApprovalChannelMethods（channel `dasep.business.approval`）
 *
 * ★ 审批策略**不在本模块**：唯一真源是 `config/business-approval.json`
 *   （`@dasep-ai/common#businessApprovalPolicy()` 编译成 `ApprovalPolicyDto`）。
 *   本模块只消费它，不再自带策略常量。
 *
 * ⚠️ 2026-11-19 起本地写操作也建单（页面按钮与对话同一出口）。
 */
export * from '../data/business-catalog.ts'
export * from './register.ts'
export * from './dispatch.ts'
export * from './approval-channel.ts'
