/**
 * DshClient —— DASE Desktop 调 DSH 的标准适配层。
 *
 * 范式（后续新增功能照此扩展）：
 * 1. 页面代码只依赖本文件暴露的方法，不直接拼 RPC；
 * 2. 每个方法 = 一个 DSH @Remote 端点（方法名与 payload 集中管理在这里）；
 * 3. 上游（DSH）接口变更时，只需改本文件 + types.ts 两处。
 *
 * 端点来源（只读参考 vendor/deepseek-harness）：
 * - session/modelCatalog、session/create、session/selectModel、session/list
 *   → packages/api/session-controller/src/index.ts（@Remote 装饰器）
 * 注意：RPC 端点一律用「斜杠」格式 `<namespace>/<method>`（与官方
 * createWebConnectionRpc 的 route 拼装一致），点分形式会被服务端拒配。
 */

import { createDshRpc, type DshRpcCaller } from './rpc.ts'
import type {
  ModelCatalog,
  SessionCreateRequest,
  SessionCreateValue,
  SessionListItem,
  SessionSelectModelRequest,
  SessionSelectModelValue,
  UploadDayLogsResult,
} from './types.ts'

/** 当前 DSH 使用的控制器通道前缀（与官方客户端一致）。 */
const CHANNEL = 'session'

/** DASEP 工具 API 通道（独立于官方 channel，见 dasep-tools 插件）。 */
const TOOLS_CHANNEL = 'dasep'

export interface DshClient {
  /** 读取模型目录：可用分组 + 全局默认选择 + 失败分组。 */
  modelCatalog(): Promise<ModelCatalog>
  /** 创建（或幂等采用）一个会话，返回 sessionId。 */
  createSession(request?: SessionCreateRequest): Promise<SessionCreateValue>
  /** 为指定会话选择模型；DSH 会在后台把该选择持久化为新全局默认。 */
  selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue>
  /** 列出可见会话（按活跃度排序）。 */
  listSessions(): Promise<readonly SessionListItem[]>
  /** 工具 API：按日期压缩 ~/.dasep/logs/<dateKey> 目录并上传 SaaS（channel=dasep）。 */
  uploadDayLogs(date: string): Promise<UploadDayLogsResult>
}

/**
 * 构建 DshClient 实例。
 * @param rpc - 可选注入的 RPC 调用器（默认使用页面同源的标准实现）。
 */
export function createDshClient(rpc?: DshRpcCaller): DshClient {
  const caller = rpc ?? createDshRpc()
  // DSH Remote 端点约定：payload 必须是恰好一个 plain-object 的 args 字段，
  // args 的 key 为方法参数名（见 api/gateway 的 remoteRequest 校验）。
  return {
    modelCatalog: () => caller.call<ModelCatalog>(`${CHANNEL}/modelCatalog`, { args: {} }),
    createSession: (request = {}) => caller.call<SessionCreateValue>(`${CHANNEL}/create`, { args: { request } }),
    selectModel: (request) => caller.call<SessionSelectModelValue>(`${CHANNEL}/selectModel`, { args: { request } }),
    listSessions: () => caller.call<readonly SessionListItem[]>(`${CHANNEL}/list`, { args: {} }),
    uploadDayLogs: (date: string) =>
      caller.call<UploadDayLogsResult>(`${TOOLS_CHANNEL}/${'logs/uploadDay'}`, { args: { date } }),
  }
}
