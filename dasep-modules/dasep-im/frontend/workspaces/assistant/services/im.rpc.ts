/**
 * IM RPC 客户端（前端服务层）—— 与 backend/src/im-rpc.ts 的 channel / 方法 / 类型同契约。
 * 通道常量与 DTO 来自 @dasep-ai/common/im（共用契约层），前后端同源，不在此重复定义。
 *
 * 走 dasepRPC：`createDshRpc().call('<channel>/im/<method>', { args })` 命中 DSH 进程侧
 * `registerModuleChannel` 挂的 `/api/dasep-im/*` 路由。
 */
import { useMemo } from 'react'
import { createDshRpc } from '@dasep-ai/common'
import type {
  ImBindingWire,
  ImChannelId,
  ImChannelMeta,
  ImConnection,
  ImQrPayload,
} from '@dasep-ai/common'
import { DASEP_IM_CHANNEL, IM_METHODS } from '@dasep-ai/common'

/** IM RPC channel（与 backend DASEP_IM_CHANNEL 对齐）。 */
export const IM_CHANNEL = DASEP_IM_CHANNEL

/** 绑定入参（externalKey → 员工/团队）。 */
export interface ImBindInput {
  channel: ImChannelId
  externalKey: string
  chatType: 'dm' | 'group'
  targetKind: 'employee' | 'team'
  targetId: string
}

/**
 * IM RPC hook：每次挂载创建一个通用调用器（singleton），暴露模块方法组。
 * 调用失败抛 DshRpcError（code / message / details），由 UI 层 catch 呈现。
 */
export function useImRpc() {
  const rpc = useMemo(() => createDshRpc(), [])
  return useMemo(
    () => ({
      channels: () => rpc.call<ImChannelMeta[]>(IM_METHODS.channels, { args: {} }),
      qrStart: (channel: ImChannelId) =>
        rpc.call<ImQrPayload>(IM_METHODS.qrStart, { args: { channel } }),
      qrPoll: (sessionId: string) =>
        rpc.call<ImQrPayload>(IM_METHODS.qrPoll, { args: { sessionId } }),
      qrCancel: (sessionId: string) =>
        rpc.call<{ cancelled: boolean }>(IM_METHODS.qrCancel, { args: { sessionId } }),
      connections: () => rpc.call<ImConnection[]>(IM_METHODS.connections, { args: {} }),
      disconnect: (channel: ImChannelId) =>
        rpc.call<{ disconnected: boolean }>(IM_METHODS.disconnect, { args: { channel } }),
      bindings: (channel?: ImChannelId) =>
        rpc.call<ImBindingWire[]>(IM_METHODS.bindings, { args: { channel } }),
      bind: (input: ImBindInput) => rpc.call<ImBindingWire>(IM_METHODS.bind, { args: input }),
      unbind: (id: string) => rpc.call<{ removed: boolean }>(IM_METHODS.unbind, { args: { id } }),
    }),
    [rpc],
  )
}

/** dasep-employee 模块 RPC（绑定目标下拉数据源：员工 / 团队列表）。 */
export function useEmployeeRpc() {
  const rpc = useMemo(() => createDshRpc(), [])
  return useMemo(
    () => ({
      employees: () => rpc.call<Array<{ id: string; name: string; status: string }>>('dasep-employee/employee/list', { args: {} }),
      teams: () => rpc.call<Array<{ id: string; name: string }>>('dasep-employee/employee/teamList', { args: {} }),
    }),
    [rpc],
  )
}
