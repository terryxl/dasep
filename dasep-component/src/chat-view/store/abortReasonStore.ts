/**
 * abortReasonStore —— 「本轮为什么中断」的**解析与匹配**（不再做本地持久化）。
 *
 * 2026-11-18 用户定版：**不存 localStorage**。原因由 `sessionMeta/recordAbortReason`
 * 落进 `dasep_session_meta.extra.abortReasons`，随会话数据走 —— 桌面版 / 网页版
 * （1420）、18818、刷新、换机全一致；localStorage 是按 origin 隔离的，网页版根本读不到
 * 桌面版记的那份（这正是用户实报「桌面显示正常、网页只显示『回复中断』」的原因）。
 *
 * 本模块只负责三件事：类型、从 `extra` 解析、按轮匹配。
 */

/** 「用户自己点了停止」的事实陈述（本地点击行为，非推测）。渲染层据此用中性灰，
 *  不能当成"模型出问题"标红。 */
export const MANUAL_STOP_REASON = "你手动停止了本轮对话";

/** 一条留痕：异常收尾发生的时间 + 中文原因（**只放服务端/客户端实际观测到的事实**）。 */
export interface AbortReasonEntry {
  atMs: number;
  reason: string;
  /** 归属轮的 userSeq：精确绑定，避免按时间就近匹配把原因挂错轮。 */
  turnSeq?: number;
}

/** 从 `dasep_session_meta.extra`（JSON 字符串）里解出 `abortReasons`；解析失败返回空数组。
 *  脏条目（缺 atMs / reason 为空）直接丢弃 —— 宁可少显示，也不显示一条来路不明的文字。 */
export function parseAbortReasons(extra: string | null | undefined): readonly AbortReasonEntry[] {
  if (!extra) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(extra);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const raw = (parsed as { abortReasons?: unknown }).abortReasons;
  if (!Array.isArray(raw)) return [];
  const out: AbortReasonEntry[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const atMs = (item as { atMs?: unknown }).atMs;
    const reason = (item as { reason?: unknown }).reason;
    const turnSeq = (item as { turnSeq?: unknown }).turnSeq;
    if (typeof atMs !== "number" || typeof reason !== "string" || reason === "") continue;
    out.push(
      typeof turnSeq === "number" && Number.isFinite(turnSeq)
        ? { atMs, reason, turnSeq }
        : { atMs, reason },
    );
  }
  out.sort((a, b) => b.atMs - a.atMs);
  return out;
}

/**
 * 按「轮」取原因：优先 turnSeq 精确匹配；用不到 seq 时才按时间匹配，且必须**唯一命中**
 * （60s 窗口内只有一条候选）才返回 —— 两条候选宁可返回 null，也不猜是哪条
 * （挂错轮等同于编造原因）。
 */
export function findAbortReasonForTurn(
  entries: readonly AbortReasonEntry[],
  turnSeq: number | null | undefined,
  turnEndMs: number | null | undefined,
): string | null {
  if (typeof turnSeq === "number" && Number.isFinite(turnSeq)) {
    const hit = entries.find((e) => e.turnSeq === turnSeq);
    if (hit != null) return hit.reason;
  }
  if (typeof turnEndMs !== "number") return null;
  const near = entries.filter((e) => Math.abs(e.atMs - turnEndMs) <= 60_000);
  if (near.length === 1) return near[0]!.reason;
  return null;
}

/** 按轮结束时间就近找一条留痕；找不到返回 null（= 没有记录过，例如历史轮或用户手动停止）。 */
export function findAbortReasonIn(
  entries: readonly AbortReasonEntry[],
  turnEndMs: number | null | undefined,
  windowMs = 60_000,
): string | null {
  if (typeof turnEndMs !== "number") return null;
  let best: string | null = null;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    const delta = Math.abs(entry.atMs - turnEndMs);
    if (delta <= windowMs && delta < bestDelta) {
      best = entry.reason;
      bestDelta = delta;
    }
  }
  return best;
}
