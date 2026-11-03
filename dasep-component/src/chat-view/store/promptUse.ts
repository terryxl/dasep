/**
 * promptUse —— 市场页「使用」提示词 / 技能后，向聊天输入框交接的一次性通道
 * （模块级单例 + 订阅，与 store/taskRerun.ts 同款骨架）。
 *
 * 与「输入 / 选中提示词」「引用提问」「失败任务重跑」同取舍：
 *   - 只把「/名称」预填进输入框（提示词另登记 name→正文，发送时由 expandPromptRefs 展开成
 *     <prompt> 块；技能只落 /名称，由 DSH 分发），**不自动发送**；
 *   - 消费一次即清（TTL 兜底，避免很久以后切过去突然冒出文字）。
 *
 * 跳到哪个会话由 App 的 `onOpenChat` 决定（当前有会话就复用、没有就新开），
 * 本模块只管「落地内容」，不管导航 —— 与 taskRerun 的分工一致。
 */

import { useSyncExternalStore } from "react";
import { getDefaultLogger } from "@dasep-ai/common";

const log = getDefaultLogger("dasep-ui.prompt-use");

/** 请求的存活时长：超过就没收。 */
const TTL_MS = 60_000;

export interface PendingPromptUse {
  /** 提示词 / 技能名（即 `/` 菜单里的 kebab 小写名）。 */
  readonly name: string;
  /** 提示词正文：仅提示词带，技能为 undefined（只落 /名称 令牌）。 */
  readonly content?: string;
  /** 发起时刻（惰性判 TTL，不靠定时器）。 */
  readonly at: number;
}

let pending: PendingPromptUse | null = null;
let revision = 0;
const listeners = new Set<() => void>();

function emit(): void {
  revision += 1;
  listeners.forEach((l) => l());
}

/** 惰性过期：读到超时的请求就作废（返回 null）。 */
function live(): PendingPromptUse | null {
  if (pending === null) return null;
  if (Date.now() - pending.at > TTL_MS) {
    pending = null;
    return null;
  }
  return pending;
}

/** 登记一次「使用」请求（卡片点「使用」时调用）。不管导航，导航由 App 的 onOpenChat 负责。 */
export function requestPromptUse(name: string, content?: string): void {
  pending = { name, content, at: Date.now() };
  log.info("登记「使用提示词/技能」请求", {
    op: "use",
    where: "store/promptUse.ts#requestPromptUse",
    fields: { name, hasContent: content !== undefined, contentLen: content?.length ?? 0 },
  });
  emit();
}

/** 取走并清空（Chat 填进输入框后调用；重复调用安全）。 */
export function consumePromptUse(): void {
  if (pending === null) return;
  pending = null;
  log.debug("消费「使用提示词/技能」请求", {
    op: "consume",
    where: "store/promptUse.ts#consumePromptUse",
    fields: {},
  });
  emit();
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

function getRevision(): number {
  return revision;
}

/** Hook：订阅当前挂起的「使用」请求（Chat 用它决定何时填充输入框）。 */
export function usePromptUseRequest(): PendingPromptUse | null {
  useSyncExternalStore(subscribe, getRevision);
  return live();
}
