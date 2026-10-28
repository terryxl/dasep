/**
 * 任务并发阀门的**纯规则**（零依赖，不 import react / client / log）。
 *
 * 为什么要单独一个文件：这套「config.yml 的 `taskGate` 怎么解析、怎么合并」的判定
 * **必须与 host `host/task-center/gate.ts#parseGateConfig` 逐条一致** —— 否则会出现
 * 「设置页显示 8、闸门按 12 放行」这种前后端各说各话，而且只在特定脏值下复现。
 * 抽成零依赖模块，Node 侧就能直接 import 做对照测试（见 .workbuddy/scratch/gate-config-smoke.mjs），
 * 不用为了 import 一个函数去桩浏览器全局。
 *
 * 三个旋钮的语义（全仓库统一口径，别在各处重写）：
 *   - `enabled: false`      → 闸门关闭：不排队、不限制（超额的直接跑）。
 *   - `enabled: true` + 具体 `limit` → 该数字就是同时在跑的任务上限。
 *   - `enabled: true` + `limit: null` → **按 CPU 自动**（host 算好 defaultLimit 给前端显示）。
 *     ⚠️ `null` 只应出现在「从没配过（文件缺键）」或用户手改的文件里；用户点开关/步进器
 *     之后一律**落具体数字**（见 {@link mergeGateValues}）。
 */

import type { TaskGateConfigInput } from "@dasep-ai/component/src/chat-view/services/types.ts";

/** 并发上限可调范围（与 host `GATE_LIMIT_MIN/MAX` 对齐）。 */
export const GATE_LIMIT_MIN = 1;
export const GATE_LIMIT_MAX = 32;

/** 用户可见的两个旋钮（= config.yml 的 `taskGate` 片段）。`limit: null` = 按 CPU 自动。 */
export interface GateConfigValues {
  readonly enabled: boolean;
  readonly limit: number | null;
}

/** 与 host `DEFAULT_GATE_CONFIG` 对齐：缺键 / 脏值 → 开启 + 按 CPU 自动。 */
export const DEFAULT_GATE_VALUES: GateConfigValues = { enabled: true, limit: null };

/** 上限 clamp（手改 yml / 前端传参都不能把闸门关死或开到失控）。 */
export function clampGateLimit(n: number): number {
  return Math.min(GATE_LIMIT_MAX, Math.max(GATE_LIMIT_MIN, Math.round(n)));
}

/**
 * 解析 config.yml 的 `taskGate` 片段。
 *
 * ★ 判定与 host `gate.ts#parseGateConfig` **逐条一致**：**两个键都合法才认**，
 *   否则整体回落默认（不"尽力而为一半"，避免半截配置被当成有效值）。
 */
export function parseGateDoc(raw: unknown): GateConfigValues {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return DEFAULT_GATE_VALUES;
  const o = raw as Record<string, unknown>;
  if (o.enabled !== true && o.enabled !== false) return DEFAULT_GATE_VALUES;
  const rawLimit = o.limit;
  if (rawLimit !== null && !(typeof rawLimit === "number" && Number.isFinite(rawLimit)))
    return DEFAULT_GATE_VALUES;
  return { enabled: o.enabled, limit: rawLimit === null ? null : clampGateLimit(rawLimit) };
}

/**
 * 把一次改动合并成要落盘的两个键。
 *
 * 规则：
 *   - 非法 `limit`（NaN / 非数）→ **忽略该字段**（保持原值），不能因为坏入参把闸门改坏；
 *   - ★ **开启时必落具体数字**：`enabled` 为 true 而 `limit` 还是 `null` 时，用 host 算好的
 *     `defaultLimit` 固化下来（用户要的是「config.yml 里看得见 8」，不是留个 null）。
 *     `defaultLimit` 取不到（host 未就绪）才退回 `null` —— 宁可留空，也不编一个可能错的数。
 */
export function mergeGateValues(
  input: TaskGateConfigInput,
  base: GateConfigValues,
  defaultLimit: number | null,
): GateConfigValues {
  const enabled = input.enabled ?? base.enabled;
  let limit: number | null =
    input.limit === undefined
      ? base.limit
      : input.limit === null
        ? null
        : typeof input.limit === "number" && Number.isFinite(input.limit)
          ? clampGateLimit(input.limit)
          : base.limit;
  if (enabled && limit === null && defaultLimit !== null) limit = clampGateLimit(defaultLimit);
  return { enabled, limit };
}
