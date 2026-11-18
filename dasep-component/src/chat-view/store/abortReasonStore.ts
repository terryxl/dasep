/**
 * abortReasonStore —— 「客户端自动停止」原因的**本地留痕**。
 *
 * 为什么需要独立存储：DSH 的 `turn/end` 只有三种 reason（error / aborted / interrupted），
 * 我们客户端的两条自动停止路径（30s 首帧超时、静默看门狗）都是先 `client.cancel()`，
 * 服务端一律记成 `aborted(user)`，与「用户手动点停止」完全不可区分，投影层 `endMessage`
 * 也恒为 null。原因只存在于调用栈里那一下——页面刷新 / 切会话回来就没了，气泡上只剩
 * 「回复中断」四个字（2026-11-15 用户实报「没保存下来」）。
 *
 * 这里把「哪一轮、什么时候、为什么停的」按 sessionId 落到 localStorage：
 *  - 写入：自动停止发生的那一刻（`rememberAbortReason`）；
 *  - 读取：渲染时按轮的 `endAt` 就近匹配（`findAbortReason`）。
 *
 * 匹配口径：`|entry.atMs - turnEndMs| ≤ MATCH_WINDOW_MS`，取最近一条。自动停止的
 * cancel 与随后的 `turn/end` 在同一秒内发生，窗口给 3 分钟足够宽松，也不会把
 * 「几十分钟前另一轮的超时」误挂到当前轮上。
 *
 * ⚠️ 只存客户端自己的判定结果，不回写 DSH 会话记录（vendor 侧没有这个字段，
 *    也不该为了一个展示原因去改事件协议）。
 */

/** 就近匹配窗口：自动停止 → turn/end 基本同秒，给 3 分钟冗余。 */
const MATCH_WINDOW_MS = 180_000;

/** 每个会话最多留几条（只用于展示最近几轮，旧的自动清理）。 */
const MAX_ENTRIES = 6;

const KEY_PREFIX = "dasep.abortReason.";

/** 「用户自己点了停止」的事实陈述（本地点击行为，非推测）。渲染层据此用中性灰，
 *  不能当成"模型出问题"标红。 */
export const MANUAL_STOP_REASON = "你手动停止了本轮对话";

/** 一条留痕：异常收尾发生的时间 + 中文原因（**只放服务端/客户端实际观测到的事实**）。 */
export interface AbortReasonEntry {
  atMs: number;
  reason: string;
  /** 归属轮的 userSeq（2026-11-18 加）：精确绑定，避免按时间就近匹配把原因挂错轮。 */
  turnSeq?: number;
}

/** localStorage 在非浏览器环境（SSR / 单测）可能不存在，全部走保护访问。 */
function safeStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

function keyOf(sessionId: string): string {
  return `${KEY_PREFIX}${sessionId}`;
}

/** 读出某会话的全部留痕（按时间倒序、已按上限裁剪；解析失败返回空数组）。 */
export function listAbortReasons(sessionId: string | null): readonly AbortReasonEntry[] {
  if (!sessionId) return [];
  const store = safeStorage();
  if (!store) return [];
  try {
    const raw = store.getItem(keyOf(sessionId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: AbortReasonEntry[] = [];
    for (const item of parsed) {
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
  } catch {
    return [];
  }
}

/** 记下一条异常收尾原因（sessionId 为空则丢弃——新会话还没绑定时无处可挂）。
 *  `turnSeq` 传当前轮的 userSeq：渲染时按轮精确取回，不靠时间猜。 */
export function rememberAbortReason(
  sessionId: string | null,
  reason: string,
  atMs: number = Date.now(),
  turnSeq?: number | null,
): void {
  if (!sessionId || reason === "") return;
  const store = safeStorage();
  if (!store) return;
  try {
    const prev = listAbortReasons(sessionId);
    const entry: AbortReasonEntry =
      typeof turnSeq === "number" && Number.isFinite(turnSeq) ? { atMs, reason, turnSeq } : { atMs, reason };
    const next: AbortReasonEntry[] = [entry, ...prev]
      // 同一次停止可能被两条路径都写（首帧超时 + 看门狗），10s 内视为同一条，只留最新。
      .filter((e, i, arr) => i === 0 || Math.abs(arr[0]!.atMs - e.atMs) > 10_000)
      .slice(0, MAX_ENTRIES);
    store.setItem(keyOf(sessionId), JSON.stringify(next));
  } catch {
    // 配额满 / 隐私模式：留痕失败不影响主链路，静默忽略。
  }
}

/**
 * 按「轮」取原因（2026-11-18）：优先 turnSeq 精确匹配；旧留痕没有 turnSeq 时才退回到
 * 时间就近匹配（60s 窗口）。找不到就返回 null —— 调用方必须能接受"没有原因"，
 * 不允许拿别的轮的原因或推测补位。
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
  // 只有「不带 turnSeq 的旧留痕」才按时间匹配，窗口 60s（异常收尾与 turn/end 基本同刻）。
  const legacy = entries.filter((e) => e.turnSeq === undefined);
  return findAbortReasonIn(legacy, turnEndMs, 60_000);
}

/** 按轮结束时间就近找一条留痕；找不到返回 null（= 用户手动停止或历史轮）。 */
export function findAbortReason(
  sessionId: string | null,
  turnEndMs: number | null | undefined,
): string | null {
  return findAbortReasonIn(listAbortReasons(sessionId), turnEndMs);
}

/** 同上，但输入是已经读好的留痕列表（渲染层一次读取、多轮匹配，避免逐轮打 localStorage）。
 *  `windowMs` 可收紧匹配窗口：报错轮（429 重试耗尽）与 turn/end 几乎同刻，用 60s 足够，
 *  避免一条留痕挂到几分钟后正常结束的其它轮上。 */
export function findAbortReasonIn(
  entries: readonly AbortReasonEntry[],
  turnEndMs: number | null | undefined,
  windowMs: number = MATCH_WINDOW_MS,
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
