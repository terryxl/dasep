/**
 * composerDraft —— 聊天输入框的草稿（**文本 + 引用条 + 待发送附件**），按聊天窗口分桶，进程内常驻。
 *
 * ## 为什么必须搬出组件 state
 *
 * 两件事在组件 state 里做不到：
 *  1. **切会话**：`App.tsx` 只换 `session` 这个 prop，`<Chat>` 实例复用、`useState` 不重置 ——
 *     在 A 会话打的字会留在 B 会话的输入框里，A 的草稿反而丢了（串窗）。
 *  2. **切页面**：`App.tsx` 是三元渲染（`page === "chat" ? <Chat/> : …`），去全域数映挑数据时
 *     `<Chat>` 整个卸载，state 全销毁 —— 回来只剩后加的那条引用（用户实测）。
 *
 * 所以草稿活在模块作用域：同一个桶键读回同一份，跟组件挂不挂载无关。
 * **不落盘**（用户口径：重启系统即丢，切页面不丢）。
 *
 * ## 桶键
 *
 * 由 `Chat.tsx#useDraftKey` 给出：聊天窗口的稳定身份（会话 id；`""` = 还没落库的新会话窗口）。
 * 侧栏切会话 / Chat 内部 fork 时 prop 与 activeId 会先后脚变化，那边做了"谁变听谁"。
 *
 * ## 附件为什么也在这里
 *
 * 附件条目（`StagedAttachment`）是**渲染**用的，原始 `File` 是**发送时上传**用的。
 * 后者只活在内存里（`files`），跟着条目一起按桶存 —— 否则切页回来 chip 还在、File 已经没了，
 * 发送时静默丢附件（比报错更糟）。
 */
import { useEffect, useSyncExternalStore } from "react";
import { getDefaultLogger, type QuoteRef } from "@dasep-ai/common";

const log = getDefaultLogger("dasep-ui.composer-draft");

/**
 * 聊天输入框里一枚待发送附件（暂存在浏览器侧，发送时才上传拿 receiptId）。
 */
export interface StagedAttachment {
  id: string;
  name: string;
  size: number;
  mediaType: string;
  /** 图片附件的本地预览 URL（blob），非图片为 undefined；移除 / 清空 / 淘汰时 revoke。 */
  previewUrl?: string;
  status: "staged" | "error";
  error?: string;
  /**
   * 工作区文件的**宿主机路径**（`@` 引用进来的条目才有）。
   * 有它 = 「引用」类条目：**不上传**，发送时路径直接进提示词；没有 = 常规附件。
   */
  hostPath?: string;
}

/** 一个聊天窗口的输入框草稿（不可变快照：只在真的变了时才换对象）。 */
export interface ComposerDraft {
  readonly text: string;
  readonly quotes: readonly QuoteRef[];
  readonly attachments: readonly StagedAttachment[];
}

/** 桶上限：会话开得多也不至于无限涨（每份草稿很轻，纯防御）。最久没动的先淘汰。 */
const MAX_DRAFTS = 40;

/** 稳定的空快照：同一空状态必须返回同一引用，否则 useSyncExternalStore 会无限重渲染。 */
const EMPTY_DRAFT: ComposerDraft = { text: "", quotes: [], attachments: [] };
const EMPTY_ATTACHMENTS: readonly StagedAttachment[] = [];

interface Bucket {
  draft: ComposerDraft;
  /** 原始 File（上传用），与本桶 attachments 的 id **一一对应**；不进渲染快照。 */
  files: Map<string, File>;
}

const buckets = new Map<string, Bucket>();
const listeners = new Set<() => void>();
/**
 * 正在被挂载的窗口（桶键 → 引用计数）。
 *
 * 同一时刻可能有**多个聊天窗口**同时存在（多个 Chat 实例各看各的桶），淘汰时绝不能让
 * 其中某个把另几个**正在显示**的草稿给清了 —— 只要还在用就不淘汰（宁可短暂超上限）。
 */
const inUse = new Map<string, number>();

function emit(): void {
  for (const l of listeners) l();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function revokeAll(items: readonly StagedAttachment[]): void {
  for (const it of items) {
    if (it.previewUrl !== undefined) URL.revokeObjectURL(it.previewUrl);
  }
}

/** 淘汰最久没动、且**当前没挂着**的一桶（预览 blob 一并回收）；全都在用就不淘汰。 */
function evictOldest(): void {
  for (const [k, b] of buckets) {
    if ((inUse.get(k) ?? 0) > 0) continue;
    buckets.delete(k);
    revokeAll(b.draft.attachments);
    return;
  }
}

/** 该窗口的草稿快照（无草稿 = 共享的空快照，引用稳定）。 */
export function draftOf(key: string): ComposerDraft {
  return buckets.get(key)?.draft ?? EMPTY_DRAFT;
}

/** 该窗口附件对应的原始 File（发送上传时用；不参与渲染）。 */
export function attachmentFileOf(key: string, id: string): File | undefined {
  return buckets.get(key)?.files.get(id);
}

/**
 * 整份覆盖：空草稿 → 删桶（顺带丢掉 files）；否则写入并刷新 LRU 位置。
 *
 * @param files - 省略 = 沿用桶里原有的 File 表（只改了文本 / 引用时）。
 */
function commit(key: string, next: ComposerDraft, files?: Map<string, File>): void {
  if (next.text === "" && next.quotes.length === 0 && next.attachments.length === 0) {
    buckets.delete(key);
    emit();
    return;
  }
  const prev = buckets.get(key);
  // Map 的插入序 = LRU 序：先删再插，把这枚推到最新
  if (prev !== undefined) buckets.delete(key);
  else if (buckets.size >= MAX_DRAFTS) evictOldest();
  buckets.set(key, { draft: next, files: files ?? prev?.files ?? new Map() });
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

/** 订阅某窗口的草稿（Chat 挂载即读回，卸载不丢）。 */
export function useComposerDraft(key: string): ComposerDraft {
  useLease(key);
  return useSyncExternalStore(
    subscribe,
    () => draftOf(key),
    () => EMPTY_DRAFT,
  );
}

/** 订阅某窗口的附件条目（`useChatAttachments` 用：粒度更细，文本改动不惊动它）。 */
export function useDraftAttachments(key: string): readonly StagedAttachment[] {
  useLease(key);
  return useSyncExternalStore(
    subscribe,
    () => draftOf(key).attachments,
    () => EMPTY_ATTACHMENTS,
  );
}

/** 输入框正文（受控：每次按键都会走这里）。 */
export function setDraftText(key: string, text: string): void {
  const cur = draftOf(key);
  if (cur.text === text) return;
  commit(key, { ...cur, text });
}

/** 覆盖引用条（空数组 = 清掉）。 */
export function setDraftQuotes(key: string, next: readonly QuoteRef[]): void {
  const cur = draftOf(key);
  if (cur.quotes.length === 0 && next.length === 0) return;
  commit(key, { ...cur, quotes: next });
}

/** 基于当前引用条改（增 / 删 / 原地更新一条）：返回同一数组即视为没变。 */
export function updateDraftQuotes(key: string, fn: (cur: readonly QuoteRef[]) => readonly QuoteRef[]): void {
  const cur = draftOf(key).quotes;
  const next = fn(cur);
  if (next === cur) return;
  setDraftQuotes(key, next);
}

/**
 * 追加附件条目（拖拽 / `+` 选择 / 粘贴 / `@` 引用工作区文件四条路都汇到这里）。
 *
 * `hostPath` 条目按路径去重（用户来回 `@` 同一个文件是常态）；本地文件不去重（同名不同文件合法）。
 *
 * @param files - 新条目的原始 File（`@` 引用条目没有 File，省略即可）。
 */
export function addDraftAttachments(
  key: string,
  incoming: readonly StagedAttachment[],
  files?: ReadonlyMap<string, File>,
): void {
  const cur = draftOf(key);
  const paths = new Set(cur.attachments.map((a) => a.hostPath).filter((p): p is string => p !== undefined));
  const added = incoming.filter((a) => {
    if (a.hostPath === undefined) return true;
    if (paths.has(a.hostPath)) return false;
    paths.add(a.hostPath);
    return true;
  });
  if (added.length === 0) return;
  const nextFiles = new Map(buckets.get(key)?.files ?? []);
  if (files !== undefined) for (const [id, f] of files) nextFiles.set(id, f);
  commit(key, { ...cur, attachments: [...cur.attachments, ...added] }, nextFiles);
  log.debug("草稿追加附件", {
    op: "add",
    where: "store/composerDraft.ts#addDraftAttachments",
    fields: { key, added: added.length },
  });
}

/** 移除一枚：返回被移除的条目（调用方据此 revoke 预览 URL）。 */
export function removeDraftAttachment(key: string, id: string): StagedAttachment | undefined {
  const cur = draftOf(key);
  const gone = cur.attachments.find((a) => a.id === id);
  if (gone === undefined) return undefined;
  const nextFiles = new Map(buckets.get(key)?.files ?? []);
  nextFiles.delete(id);
  commit(key, { ...cur, attachments: cur.attachments.filter((a) => a.id !== id) }, nextFiles);
  log.debug("草稿移除附件", {
    op: "remove",
    where: "store/composerDraft.ts#removeDraftAttachment",
    fields: { key, id },
  });
  return gone;
}

/** 改一枚的字段（上传失败标 error 用）。 */
export function patchDraftAttachment(key: string, id: string, patch: Partial<StagedAttachment>): void {
  const cur = draftOf(key);
  const idx = cur.attachments.findIndex((a) => a.id === id);
  if (idx === -1) return;
  const next = [...cur.attachments];
  next[idx] = { ...next[idx], ...patch };
  commit(key, { ...cur, attachments: next });
}

/** 清空附件（发送成功后）：返回被清掉的条目（调用方据此 revoke 预览 URL）。 */
export function clearDraftAttachments(key: string): readonly StagedAttachment[] {
  const cur = draftOf(key);
  if (cur.attachments.length === 0) return EMPTY_ATTACHMENTS;
  const gone = cur.attachments;
  commit(key, { ...cur, attachments: [] }, new Map());
  log.debug("草稿清空附件", {
    op: "clear",
    where: "store/composerDraft.ts#clearDraftAttachments",
    fields: { key, count: gone.length },
  });
  return gone;
}

/**
 * 把草稿从一桶搬到另一桶（`""` → 新会话的真实 id）。
 *
 * 场景：新会话窗口里点发送 → 真实 id 是在 submit 途中才回来的。这之前用户又敲的字 /
 * 又挂的引用都落在 `""` 桶里，id 一到位就没人再读它了（等于丢）。发送本身清过的桶是空的，
 * 所以这里只在**目标桶为空**时搬（正常情况），两边都有内容就保守不动，留给用户自己看。
 */
export function moveDraft(fromKey: string, toKey: string): void {
  if (fromKey === toKey) return;
  const from = buckets.get(fromKey);
  if (from === undefined) return;
  const to = buckets.get(toKey);
  if (to !== undefined) {
    const busy = to.draft.text !== "" || to.draft.quotes.length > 0 || to.draft.attachments.length > 0;
    if (busy) return;
    buckets.delete(toKey);
  }
  buckets.delete(fromKey);
  buckets.set(toKey, { draft: from.draft, files: from.files });
  log.debug("草稿迁移窗口", {
    op: "move",
    where: "store/composerDraft.ts#moveDraft",
    fields: { fromKey, toKey },
  });
  emit();
}
