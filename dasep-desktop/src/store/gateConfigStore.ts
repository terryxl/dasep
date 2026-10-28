/**
 * 任务并发阀门配置（设置 · 通用 · **任务并发阀门**；底层名仍叫 gate）。
 *
 * ★ 落盘 = `~/.dasep/dasep-desktop/config.yml` 的 `taskGate` 键 —— 与「默认工作空间 /
 *   工作步骤展示 / 模型调用链」**同一个文件、同一条桥、同一套读写**：
 *     读 → `client.getDesktopConfig()`，取顶层 `taskGate`；
 *     写 → `client.setDesktopConfig({ taskGate: {...} })`（顶层浅合并 + 原子落盘）。
 *   host 侧闸门按 mtime 热重载这个键（`host/task-center/gate.ts#gateConfig`），
 *   所以「设置页写下去的」与「发送提问前过闸时读到的」是同一份；手改 yml 同样生效。
 *
 * ⚠️ 不要再走 `dasep-task/gate/config`（2026-10-15 踩过这个坑）：那条路把 `enabled` /
 *   `limit` 写进闸门**自己的运行时 json**（`<dasep home>/dasep-task-gate.json`），
 *   而闸门配置**不读**那个文件 —— 表现就是「设置看着保存成功，config.yml 里什么都没有」。
 *   闸门 json 只该放运行时状态（在飞票 / 队列 / 统计）。
 *
 * 解析 / 合并的规则在 {@link ./gateConfigRules.ts}（零依赖，与 host 判定逐条对照测试）。
 *
 * 运行时信息（CPU 核数 / 在飞数 / 排队数 / host 算好的默认上限）**不属于配置**，
 * 从 `gate/status` 顺带取一眼；取不到就只显示配置值（不编造数值，也不把整行判成「不可用」）。
 *
 * 日志：scope `dasep-ui.gateConfig`（与面板的 `dasep-ui.taskCenter` 分开，
 * 便于在 app.log 里分辨这次改动是从设置页还是从面板发出的）。
 */

import { useSyncExternalStore } from "react";
import { createRpcClient } from "@dasep-ai/component";
import type { TaskGateConfigInput } from "@dasep-ai/component/src/chat-view/services/types.ts";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"
import {
  DEFAULT_GATE_VALUES,
  GATE_LIMIT_MAX,
  GATE_LIMIT_MIN,
  mergeGateValues,
  parseGateDoc,
  type GateConfigValues,
} from "./gateConfigRules.ts";

// 规则模块对外沿用同一组导出（调用方只认 store 这一个入口）。
export { DEFAULT_GATE_VALUES, GATE_LIMIT_MAX, GATE_LIMIT_MIN, parseGateDoc };
export type { GateConfigValues };

const client = createRpcClient();
/** ★ 惰性构造：模块顶层零副作用（log.ts 自己也会走 RPC，避免任何加载期环）。 */
const log = () => getDefaultLogger("dasep-ui.gateConfig");
const WHERE = "store/gateConfigStore.ts";

/** config.yml 顶层键（与 host `gate.ts` 同键同形）。 */
const CONFIG_KEY = "taskGate";

/** 运行时信息（`gate/status` 拿不到时为 null）。 */
export interface GateRuntimeInfo {
  readonly cpuCount: number;
  /** 按 CPU 自动时的默认上限（host 算好给的，前端**不自己推公式**）。 */
  readonly defaultLimit: number;
  readonly active: number;
  readonly queue: number;
}

/** 设置页要的快照：配置值（真源 config.yml）+ 可选运行时信息 + 读取失败原因。 */
export interface GateConfigSnapshot {
  /** 配置值；null = 尚未读到（加载中 / config 桥未挂载）。 */
  readonly values: GateConfigValues | null;
  /** 运行时信息；null = 这次没取到（只影响 CPU 提示与在飞计数展示）。 */
  readonly runtime: GateRuntimeInfo | null;
  /** 读取失败原因（空 = 没失败过）；仅用于 UI 上的降级提示。 */
  readonly error: string | null;
}

const listeners = new Set<() => void>();
let snapshot: GateConfigSnapshot = { values: null, runtime: null, error: null };

function emit(): void {
  listeners.forEach((l) => l());
}

/** 订阅快照变化；返回退订函数（配合 useSyncExternalStore）。 */
export function subscribeGateConfig(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前快照（稳定引用，仅在变化时重建）。 */
export function getGateConfig(): GateConfigSnapshot {
  return snapshot;
}

/** React 订阅 hook。 */
export function useGateConfig(): GateConfigSnapshot {
  return useSyncExternalStore(subscribeGateConfig, getGateConfig, getGateConfig);
}

/**
 * 运行时信息是**附加**的：失败只记 debug，不影响配置值的展示
 * （config 桥通了就说明设置页可用，不该因为面板接口抖动而整行报错）。
 */
async function loadRuntime(): Promise<GateRuntimeInfo | null> {
  try {
    const s = await client.taskGateStatus();
    return {
      cpuCount: s.cpuCount,
      defaultLimit: s.defaultLimit,
      active: s.active.length,
      queue: s.queue.length,
    };
  } catch (error: unknown) {
    log().debug("读取闸门运行时信息失败（设置页只显示配置值）", {
      op: "read",
      where: `${WHERE}#loadRuntime`,
      fields: errorFields(error),
    });
    return null;
  }
}

/**
 * 拉一次闸门配置（设置页挂载时调用）。
 * 失败**保留旧值**只记 error（与轮询降级同款：抖动不让控件闪成"不可用"）。
 */
export async function loadGateConfig(): Promise<void> {
  try {
    const config = (await client.getDesktopConfig()) as Record<string, unknown>;
    const values = parseGateDoc(config[CONFIG_KEY]);
    const runtime = await loadRuntime();
    snapshot = { values, runtime, error: null };
    log().debug("读取任务并发阀门配置", {
      op: "read",
      where: `${WHERE}#loadGateConfig`,
      fields: {
        enabled: values.enabled,
        limit: values.limit ?? "auto",
        cpuCount: runtime?.cpuCount ?? null,
        active: runtime?.active ?? null,
        queue: runtime?.queue ?? null,
      },
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    snapshot = { values: snapshot.values, runtime: snapshot.runtime, error: msg };
    log().warn("读取任务并发阀门配置失败（设置页显示为不可用）", {
      op: "read",
      where: `${WHERE}#loadGateConfig`,
      fields: errorFields(error, { kept: snapshot.values !== null }),
    });
  }
  emit();
}

/**
 * 改配置（开关 / 上限；`limit: null` = 回到按 CPU 自动）。
 *
 * ★ 写法与 `workspaceStore#setDefaultWorkspace` 一致：**整体替换 `taskGate` 顶层键**
 *   （两个键始终一起写，避免顶层浅合并时残留旧值），再用返回值落快照。
 * ★ 合并规则见 {@link mergeGateValues}：非法值忽略、**开启时落具体数字**
 *   （`limit` 为 null 时固化 host 算好的 defaultLimit，config.yml 里看得见 8 而不是 null）。
 * @returns true = 已落盘；false = 写入失败（本次未生效，UI 应提示）。
 */
export async function setGateConfig(input: TaskGateConfigInput): Promise<boolean> {
  const base = snapshot.values ?? DEFAULT_GATE_VALUES;
  // 「开启时固化默认上限」要知道 host 的 defaultLimit；首次没取到就现取一次
  // （取不到也不编数字：退回 null，由 host 自己按 CPU 兜底）。
  let runtime = snapshot.runtime;
  if ((input.enabled ?? base.enabled) && runtime === null) runtime = await loadRuntime();
  const next = mergeGateValues(input, base, runtime?.defaultLimit ?? null);
  try {
    const config = (await client.setDesktopConfig({
      [CONFIG_KEY]: { enabled: next.enabled, limit: next.limit },
    })) as Record<string, unknown>;
    // 以**落盘后的整份配置**为准（而不是我们以为写进去的值）—— 手改 yml 的脏值在这里被纠回。
    const values = config[CONFIG_KEY] === undefined ? next : parseGateDoc(config[CONFIG_KEY]);
    snapshot = { values, runtime, error: null };
    log().info("任务并发阀门配置已保存到 config.yml（来自设置 · 通用）", {
      op: "config",
      where: `${WHERE}#setGateConfig`,
      fields: { input, enabled: values.enabled, limit: values.limit ?? "auto" },
    });
    emit();
    return true;
  } catch (error: unknown) {
    // 用户动作失败 = 业务失败：error 级（含 stack）+ 入参，别让它只体现在"点了没反应"。
    // 快照不动（写入失败 ≠ 状态变了）；失败提示由调用方按返回值自己表达。
    getDefaultLogger("dasep-ui.gateConfig").error(`任务并发阀门配置保存失败：${error instanceof Error ? error.message : String(error)}`, {
      op: "config",
      where: `${WHERE}#setGateConfig`,
      fields: errorFields(error, { input }),
    });
    emit();
    return false;
  }
}
