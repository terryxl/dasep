/**
 * followupDraftStore —— 执行中追加草稿的**进程内分桶存储**（React 订阅层）。
 *
 * 纯逻辑与类型在 `@dasep-ai/common` 的 `chat/followupDraft`（FollowupDraft /
 * followupDraftReducer），本文件只做「按聊天窗口分桶 + 订阅」：
 *  - 桶键与 composerDraft 同一套（`Chat.tsx#useDraftKey`：会话 id，`""` = 新会话窗口）；
 *  - 与草稿 / 引用 / 附件同理：切会话 / 切页面不丢，不落盘；
 *  - 交互编排（入队时机、发送、编辑回填、关闭）在 `dasep-desktop/src/pages/Chat.tsx`。
 */
import { useEffect, useSyncExternalStore } from "react";
import { followupDraftReducer, getDefaultLogger, sanitizeValue, type FollowupDraft, type FollowupDraftAction } from "@dasep-ai/common";

const log = getDefaultLogger("dasep-ui.followup-draft");

/** 桶上限：窗口开得多也不至于无限涨（每条草稿很轻，纯防御）。 */
const MAX_BUCKETS = 40;

const buckets = new Map<string, readonly FollowupDraft[]>();
const listeners = new Set<() => void>();
/** 正在被挂载的窗口（桶键 → 引用计数）；淘汰时绝不清正在显示的那一桶。 */
const inUse = new Map<string, number>();

/** 稳定的空快照：同一空状态必须返回同一引用，否则 useSyncExternalStore 无限重渲染。 */
const EMPTY: readonly FollowupDraft[] = [];

function emit(): void {
  for (const l of listeners) l();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function draftListOf(key: string): readonly FollowupDraft[] {
  return buckets.get(key) ?? EMPTY;
}

/** 淘汰最久没动、且当前没挂着的一桶；全都在用就不淘汰。 */
function evictOldest(): void {
  for (const [k] of buckets) {
    if ((inUse.get(k) ?? 0) > 0) continue;
    buckets.delete(k);
    return;
  }
}

function commit(key: string, drafts: readonly FollowupDraft[]): void {
  if (drafts.length === 0) {
    buckets.delete(key);
  } else {
    const prev = buckets.get(key);
    // Map 插入序 = LRU 序：先删再插，把这枚推到最新
    if (prev !== undefined) buckets.delete(key);
    else if (buckets.size >= MAX_BUCKETS) evictOldest();
    buckets.set(key, drafts);
  }
  emit();
}

/** 挂载期间占住该桶：多窗口并存时，别把别人**正在显示**的草稿淘汰掉。 */
function useLease(key: string): void {
  useEffect(() => {
    inUse.set(key, (inUse.get(key) ?? 0) + 1);
    return () => {
      const n = (inUse.get(key) ?? 1) - 1;
      if (n <= 0) inUse.delete(key);
      else inUse.set(key, n);
    };
  }, [key]);
}

/** 订阅某窗口的追加草稿列表（Chat 挂载即读回，卸载不丢）。 */
export function useFollowupDrafts(key: string): readonly FollowupDraft[] {
  useLease(key);
  return useSyncExternalStore(
    subscribe,
    () => draftListOf(key),
    () => EMPTY,
  );
}

/** 对某窗口的追加草稿队列施加一个纯 reducer 动作。 */
export function dispatchFollowupDraft(key: string, action: FollowupDraftAction): void {
  commit(key, followupDraftReducer(draftListOf(key), action));
  log.debug("追加草稿状态变更", {
    op: "dispatch",
    where: "store/followupDraftStore.ts#dispatchFollowupDraft",
    fields: { key, action: sanitizeValue(action) },
  });
}
