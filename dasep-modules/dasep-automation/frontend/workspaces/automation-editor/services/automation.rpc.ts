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
  // 翻译：几句话 → AutomationInput（结构化抽取）
  translate: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/translate`,
  // 立即运行 / 停止
  run: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/run`,
  runCancel: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/runCancel`,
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
  frequency: Frequency | null;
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

/** create 入参（对齐 backend AutomationCreateArgs；未设置频率传 null，默认创建后停止）。 */
export interface AutomationCreateArgs {
  name: string;
  prompt: string;
  workspace: string;
  frequency: Frequency | null;
  validity: Validity;
  /** 是否创建后直接开启；仅已有频率时传 true（否则保持停止等模型回填）。 */
  enabled?: boolean;
}

/** update 入参（对齐 backend AutomationUpdateArgs；patch 只含可更新字段）。 */
export interface AutomationUpdateArgs {
  automationId: string;
  patch: Partial<
    Pick<AutomationCreateArgs, "name" | "prompt" | "workspace" | "frequency" | "validity" | "enabled">
  >;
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

/** translate 入参：text + 模型（与聊天历史翻译/摘要一致，前端 getModelSelection 传入 provider/model）。 */
export interface AutomationTranslateArgs {
  text: string;
  provider?: string;
  model?: string;
}

/** translate 返回：ok=true 得到合法 AutomationCreateArgs；ok=false 可能带 kind/error/draft 供预览微调。 */
export interface TranslateResultWire {
  ok: boolean;
  value?: AutomationCreateArgs;
  kind?: "model-unavailable" | "invalid-response";
  /** 后端真实错误文案（model-unavailable 时为「模型调用失败：…」等，UI 需展示便于排查）。 */
  error?: string;
  errors?: string[];
  draft?: AutomationCreateArgs;
}

/** run 入参：立即执行一条自动化。 */
export interface AutomationRunArgs {
  automationId: string;
  provider?: string;
  model?: string;
}

/** runCancel 返回。 */
export interface RunCancelResultWire {
  ok: boolean;
  cancelled: boolean;
}

/**
 * 读取「当前模型」选择（localStorage `dasep.currentModel`），与聊天历史翻译/摘要
 * 用的 `dasep-desktop/src/store/modelStore.ts#getModelSelection` 同 key、同结构。
 * 无选择或格式非法返回 null（走后端默认模型回落）。
 */
export function getModelSelection(): { provider: string; model: string } | null {
  try {
    const raw = globalThis.localStorage?.getItem("dasep.currentModel");
    if (!raw) return null;
    const value = JSON.parse(raw) as { provider?: unknown; model?: unknown };
    if (typeof value.provider === "string" && typeof value.model === "string") {
      return { provider: value.provider, model: value.model };
    }
    return null;
  } catch {
    return null;
  }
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
      // ---------- 翻译：几句话 → AutomationInput ----------
      translate: (args: AutomationTranslateArgs) =>
        rpc.call<TranslateResultWire>(AUTOMATION_METHODS.translate, { args }),
      // ---------- 立即运行 / 停止 ----------
      run: (args: AutomationRunArgs) =>
        rpc.call<AutomationRunWire>(AUTOMATION_METHODS.run, { args }),
      runCancel: (runId: string) =>
        rpc.call<RunCancelResultWire>(AUTOMATION_METHODS.runCancel, { args: { runId } }),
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
