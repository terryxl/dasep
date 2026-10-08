/**
 * DshClient / DasepClient / createRpcClient —— DASE Desktop 调后端的标准适配层。
 *
 * 分两层，页面只经 `createRpcClient()` 拿组合客户端：
 * 1. `createDshClient()` —— DSH 官方 @Remote 端点（channel=`session`）；
 * 2. `createDasepClient()` —— DASEP 工具 API（channel=`dasep`，独立于官方 RPC，
 *    由 `dasep-desktop/host/dasep-tools.ts` 插件承载，见 docs/dasep/tools-api.zh.md）。
 *
 * 范式（后续新增功能照此扩展）：
 * 1. 页面代码只依赖本文件暴露的方法，不直接拼 RPC；
 * 2. 官方方法 = 一个 DSH @Remote 端点；工具方法 = 一个 dasep channel 方法，
 *    方法名与 payload 集中管理在这里；
 * 3. 上游接口变更时，只需改本文件 + types.ts 两处。
 *
 * 端点来源（只读参考 vendor/deepseek-harness）：
 * - session/modelCatalog、session/create、session/selectModel、session/list
 *   → packages/api/session-controller/src/index.ts（@Remote 装饰器）
 * 注意：RPC 端点一律用「斜杠」格式 `<namespace>/<method>`（与官方
 * createWebConnectionRpc 的 route 拼装一致），点分形式会被服务端拒配。
 */

import { createDshRpc, type DshRpcCaller } from './rpc.ts'
// 运行时值（channel/方法名常量）走子路径 `dasep-common/dsh-tools`（纯常量文件，无 node 依赖，
// 不会把 common 顶层 index 链拖进浏览器 bundle）；类型走顶层（type-only，编译期擦除）。
import { DASEP_TOOLS_CHANNEL, DASEP_TOOLS_METHODS } from 'dasep-common/dsh-tools'
import type { UploadDayLogsResult } from 'dasep-common'
import type {
  ModelCatalog,
  SessionCreateRequest,
  SessionCreateValue,
  SessionListItem,
  SessionSelectModelRequest,
  SessionSelectModelValue,
} from './types.ts'

/** DSH 官方控制器通道前缀（与官方客户端一致）。 */
const CHANNEL = 'session'

/** DSH 官方 RPC 客户端面（channel=`session`）。 */
export interface DshClient {
  /** 读取模型目录：可用分组 + 全局默认选择 + 失败分组。 */
  modelCatalog(): Promise<ModelCatalog>
  /** 创建（或幂等采用）一个会话，返回 sessionId。 */
  createSession(request?: SessionCreateRequest): Promise<SessionCreateValue>
  /** 为指定会话选择模型；DSH 会在后台把该选择持久化为新全局默认。 */
  selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue>
  /** 列出可见会话（按活跃度排序）。 */
  listSessions(): Promise<readonly SessionListItem[]>
}

/** DASEP 工具 API 客户端面（channel=`dasep`）。后续新增工具方法都加在这里。 */
export interface DasepClient {
  /** 工具 API：按日期压缩 ~/.dasep/logs/<dateKey> 目录并上传 SaaS。 */
  uploadDayLogs(date: string): Promise<UploadDayLogsResult>
}

/** 对外统一暴露的组合客户端：官方 RPC + DASEP 工具 API。 */
export type RpcClient = DshClient & DasepClient

/**
 * 构建 DSH 官方客户端。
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
  }
}

/**
 * 构建 DASEP 工具 API 客户端（channel 与方法名来自 common 契约，单一事实源）。
 * @param rpc - 可选注入的 RPC 调用器（默认使用页面同源的标准实现）。
 */
export function createDasepClient(rpc?: DshRpcCaller): DasepClient {
  const caller = rpc ?? createDshRpc()
  return {
    uploadDayLogs: (date: string) =>
      caller.call<UploadDayLogsResult>(
        `${DASEP_TOOLS_CHANNEL}/${DASEP_TOOLS_METHODS.uploadDayLogs}`,
        { args: { date } },
      ),
  }
}

/**
 * 对外统一入口：官方 RPC + DASEP 工具 API 的组合客户端（共享同一调用器）。
 * @param rpc - 可选注入的 RPC 调用器（默认使用页面同源的标准实现）。
 */
export function createRpcClient(rpc?: DshRpcCaller): RpcClient {
  const caller = rpc ?? createDshRpc()
  return { ...createDshClient(caller), ...createDasepClient(caller) }
}
