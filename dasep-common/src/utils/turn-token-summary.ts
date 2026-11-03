/**
 * turn-token-summary —— 「第 N 轮问答」面板的输入/输出 token 汇总（浏览器安全，零依赖）。
 *
 * 口径（与 dasep-component 的 chainEntries.ts 对齐）：
 *  - 一轮 = 一个 prompt 到下一个 prompt 前的所有 ChainEntry；
 *  - **输入**：优先取该轮内所有 reply 真实 usage 的 inputTokens 合计（ground truth，
 *    含系统提示 + 工具定义 + 上下文 + 正文，非估算）；若整轮没有任何 reply 上报 usage，
 *    则回退为 prompt / inject / request 三类条目的字符估算 token 合计（CHARS_PER_TOKEN≈3.6）。
 *  - **输出**：reply 真实 usage 的 outputTokens 合计 + 无 usage 的 reply 按字符估算的
 *    token 合计。
 *  - attempt / tool / toolResult 不计（无 token 计量）。
 *
 * 为什么放 dasep-common：员工前端（单聊 / 群聊 / 任务审计）与主程序任务对话双端共用
 * ChainLog 面板，汇总逻辑必须单向依赖（component → common），避免循环 import。
 */

/** 字符 → token 估算比（与 chainEntries.ts 同一实测校准值，非计费口径）。 */
export const CHARS_PER_TOKEN = 3.6;

/**
 * 调用链条目的窄结构子集 —— 只取汇总需要的字段，避免 dasep-common 反向依赖
 * dasep-component 的 ChainEntry 类型（依赖方向：component → common 单向）。
 */
export interface TurnTokenEntry {
  /** 聚合类型：prompt | inject | request | attempt | reply | tool | toolResult。 */
  kind: string;
  /**
   * 该条目的输入侧 token 数：
   *  - prompt / inject / request：字符估算（≈，见 CHARS_PER_TOKEN）；
   *  - reply：真实 usage 的 inputTokens（无 usage 时为 null）。
   */
  inputTokens?: number | null;
  /**
   * 该条目的输出侧 token 数：
   *  - reply 有 usage：真实 outputTokens；
   *  - reply 无 usage：字符估算（≈）；
   *  - 非 reply：null / undefined。
   */
  outputTokens?: number | null;
}

/** 一轮的 token 汇总结果。 */
export interface TurnTokenSummary {
  /** 输入 token 合计（真实 usage 优先，否则估算）。 */
  input: number;
  /** 输出 token 合计。 */
  output: number;
  /** 输入是否为估算值（true → 渲染时加 ≈）。 */
  inputEstimated: boolean;
  /** 输出是否为估算值（true → 渲染时加 ≈；混合轮含真实 usage 时为 false）。 */
  outputEstimated: boolean;
  /** 本轮是否有任何 token 数据（false → ChainLog 省略统计片段）。 */
  hasData: boolean;
}

/** 字符数 → 估算 token（≈）。 */
export function estimateTurnTokens(chars: number): number {
  return Math.round(chars / CHARS_PER_TOKEN);
}

/**
 * token 数量格式化 —— 统一以 k 为单位（与 chainEntries.ts 同一口径）：
 * < 10k 给两位小数（0.85k），≥ 10k 给一位（121.7k）。
 */
export function fmtTurnTok(n: number): string {
  const k = n / 1000;
  return `${k < 10 ? k.toFixed(2) : k.toFixed(1)}k`;
}

/**
 * 汇总一轮 entries 的输入 / 输出 token。
 *
 * @param entries —— 一轮内的调用链条目（窄结构子集即可，ChainEntry 天然兼容）。
 * @returns 汇总结果（见 {@link TurnTokenSummary}）。
 */
export function summarizeTurnTokens(entries: readonly TurnTokenEntry[]): TurnTokenSummary {
  let realInput = 0;
  let realOutput = 0;
  let estimatedInput = 0;
  let estimatedOutput = 0;

  for (const e of entries) {
    if (e.kind === "reply") {
      if (e.inputTokens != null) {
        // 真实 usage 上报：inputTokens / outputTokens 都是计费口径真值。
        realInput += e.inputTokens;
        realOutput += e.outputTokens ?? 0;
      } else if (e.outputTokens != null) {
        // 无 usage 的 reply：outputTokens 已按字符估算填好。
        estimatedOutput += e.outputTokens;
      }
    } else if (e.kind === "prompt" || e.kind === "inject" || e.kind === "request") {
      if (e.inputTokens != null) estimatedInput += e.inputTokens;
    }
  }

  const hasRealInput = realInput > 0;
  const input = hasRealInput ? realInput : estimatedInput;
  const output = realOutput + estimatedOutput;
  // 输出只要含真实 usage 就不算「全估算」（混合轮：部分 reply 有 usage、部分没有）。
  const outputEstimated = realOutput === 0 && estimatedOutput > 0;
  const hasData = input > 0 || output > 0;

  return {
    input,
    output,
    inputEstimated: !hasRealInput,
    outputEstimated,
    hasData,
  };
}

/**
 * 把汇总结果格式化为标题后缀片段，例如：
 *  - 双侧都有：`输入≈2.10k / 输出≈0.30k tok`
 *  - 仅输入：`输入≈2.10k tok`
 *  - 仅输出：`输出≈0.30k tok`
 *
 * 估算值加 ≈ 前缀；真实 usage 值不加。hasData=false 时返回空串。
 */
export function formatTurnTokenSummary(s: TurnTokenSummary): string {
  if (!s.hasData) return "";
  const parts: string[] = [];
  if (s.input > 0) {
    parts.push(`输入${s.inputEstimated ? "≈" : ""}${fmtTurnTok(s.input)}`);
  }
  if (s.output > 0) {
    parts.push(`输出${s.outputEstimated ? "≈" : ""}${fmtTurnTok(s.output)}`);
  }
  if (parts.length === 0) return "";
  return parts.join(" / ") + " tok";
}
