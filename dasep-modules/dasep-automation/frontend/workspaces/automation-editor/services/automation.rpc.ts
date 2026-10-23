/**
 * 自动化 RPC 客户端（前端服务层）—— 与 backend/src/automation-rpc.ts 的 channel/方法/类型同契约。
 *
 * ⚠️ 契约归属：channel / 方法常量与 DTO **只在本模块**（backend 与 frontend 各一份，靠模块内
 * 约定对齐），**不放进 dasep-common**。走 dasepRPC：`createDshRpc().call('<channel>/<namespace>/<method>', { args })`
 * 命中 DSH 进程侧 `registerModuleChannel` 挂的 `/api/dasep-automation/*` 路由（信封解析 + 鉴权 + 分发）。
 *
 * 本文件是模块前端**服务层**（services），供各页面 / 组件调用；不属于组件目录。
 */
import { useMemo } from "react";
import { createDshRpc } from "@dasep-ai/common";
import type { Frequency, Validity } from "./automation.data";

/** 自动化 RPC channel（与 backend AUTOMATION_CHANNEL 对齐）。 */
export const AUTOMATION_CHANNEL = "dasep-automation" as const;

/** 方法命名空间（与 backend AUTOMATION_NS 对齐）。 */
export const AUTOMATION_NS = "automation" as const;

/** 方法常量（与 backend AUTOMATION_METHODS 对齐）。 */
export const AUTOMATION_METHODS = {
  create: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/create`,
  list: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/list`,
  get: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/get`,
  update: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/update`,
  setEnabled: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/setEnabled`,
  remove: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/remove`,
  // 执行历史（dasep_automation_run）
  runList: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/runList`,
  runGet: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/runGet`,
  runRemove: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/runRemove`,
} as const;

/** wire 上的自动化条目（backend Automation 形状；JSON 列已反序列化）。 */
export interface AutomationWire {
  automationId: string;
  tenantId: string;
  userId?: string;
  name: string;
  prompt: string;
  workspace: string;
  frequency: Frequency;
  validity: Validity;
  enabled: boolean;
  status: "idle" | "running" | "error";
  runCount: number;
  lastRunAt?: number;
  nextRunAt?: number;
  lastError?: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

/** create 入参（对齐 backend AutomationCreateArgs）。 */
export interface AutomationCreateArgs {
  name: string;
  prompt: string;
  workspace: string;
  frequency: Frequency;
  validity: Validity;
}

/** update 入参（对齐 backend AutomationUpdateArgs；patch 只含可更新字段）。 */
export interface AutomationUpdateArgs {
  automationId: string;
  patch: Partial<Pick<AutomationCreateArgs, "name" | "prompt" | "workspace" | "frequency" | "validity">>;
  expectedRevision: number;
}

/** setEnabled 入参（对齐 backend AutomationSetEnabledArgs）。 */
export interface AutomationSetEnabledArgs {
  automationId: string;
  enabled: boolean;
  expectedRevision: number;
}

/** RPC 返回值（写方法）。 */
export interface RpcAck {
  ok: true;
}

/** wire 上的单次执行记录（backend AutomationRun 形状）。 */
export interface AutomationRunWire {
  runId: string;
  automationId: string;
  tenantId: string;
  userId?: string;
  triggerType: "manual" | "schedule";
  status: "running" | "success" | "error";
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  output?: string;
  error?: string;
  createdAt: number;
}

/** runList 入参（对齐 backend）。 */
export interface AutomationRunListArgs {
  automationId: string;
  limit?: number;
}

/**
 * 自动化 RPC hook：每次挂载创建一个通用调用器（singleton），暴露模块方法组。
 * 调用失败抛 DshRpcError（code/message/details），由 UI 层 catch 呈现。
 */
export function useAutomationRpc() {
  const rpc = useMemo(() => createDshRpc(), []);
  return useMemo(
    () => ({
      create: (args: AutomationCreateArgs) =>
        rpc.call<AutomationWire>(AUTOMATION_METHODS.create, { args }),
      list: () => rpc.call<AutomationWire[]>(AUTOMATION_METHODS.list, { args: {} }),
      get: (automationId: string) =>
        rpc.call<AutomationWire>(AUTOMATION_METHODS.get, { args: { automationId } }),
      update: (args: AutomationUpdateArgs) =>
        rpc.call<RpcAck>(AUTOMATION_METHODS.update, { args }),
      setEnabled: (args: AutomationSetEnabledArgs) =>
        rpc.call<RpcAck>(AUTOMATION_METHODS.setEnabled, { args }),
      remove: (automationId: string) =>
        rpc.call<RpcAck>(AUTOMATION_METHODS.remove, { args: { automationId } }),
      // ---------- 执行历史 ----------
      runList: (args: AutomationRunListArgs) =>
        rpc.call<AutomationRunWire[]>(AUTOMATION_METHODS.runList, { args }),
      runGet: (runId: string) =>
        rpc.call<AutomationRunWire>(AUTOMATION_METHODS.runGet, { args: { runId } }),
      runRemove: (runId: string) =>
        rpc.call<RpcAck>(AUTOMATION_METHODS.runRemove, { args: { runId } }),
    }),
    [rpc],
  );
}
