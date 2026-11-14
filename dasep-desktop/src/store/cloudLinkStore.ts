/**
 * 云链接状态（顶部/侧栏那颗「已连云 / 未连云」胶囊）。
 *
 * ## 数据来源与「不判第二遍」原则
 *
 * 走 dasep-cloud 桥的**只读**快照（`host/dasep-cloud.ts` ← dasep-host 进程写的公告板
 * `~/.dasep/storage/cloud-link.json`）。桥侧已经做过 TTL 保鲜：**过期 / 文件缺失 / 坏文件
 * 一律返回 `state: 'disconnected'`**。所以这里**不再自己判一遍** —— 只认 `state`：
 * `connected` = 青色「已连云」，其余（含拿不到数据）= 灰「未连云」。
 *
 * ⚠️ 别在这里加「读不到就沿用上次结果」的缓存：那会让进程挂掉后界面继续显示「已连云」，
 * 正好把这条链路要解决的问题藏起来。**拿不到 = 未连云**（灰），这才是诚实的。
 * 唯一例外是本模块内避免无变化重渲染（见 {@link same}）——那只是引用稳定性，不是状态缓存。
 *
 * ## 检测时机（2026-11-14 定版：不轮询）
 *
 * **只在页面打开时检测一次。** 原先 60s `setInterval` + 窗口 focus 补拍
 * （见 docs/dasep/task-chat-request-audit.zh.md §4.3 R12）在 122 秒停留窗口里白打 3 次
 * `/api/dasep-cloud/status`；而云链接只在登录 / 登出时变，用户口径是「不要轮询，只在
 * 打开的时候检测一次」。现在：
 *  - 首个订阅者挂载时 `fetchOnce()` 一次；
 *  - 模块级 `checked` 保证页面生命周期内，即便胶囊因切菜单卸载/重挂也不再发第二次；
 *  - 60s 定时器与 `focus` 监听一并移除（不做任何后台补拍）。
 *
 * 代价是登录/登出后不会自动变色 —— 这是本次口径明确接受的取舍；需要即时感知时再说。
 *
 * ## 日志
 *
 * 读失败按「内容变化 + 60s 时间窗」限流（现在只有一次请求，限流保留以防将来增加
 * 手动刷新入口时把 app.log 刷满）。
 */

import { useSyncExternalStore } from "react";
import { createRpcClient } from "@dasep-ai/component";
import type { CloudLinkStatus } from "@dasep-ai/component/src/chat-view/services/types.ts";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"

const client = createRpcClient();
const WHERE = "store/cloudLinkStore.ts";

/** 同类失败的最短重记间隔（ms）。 */
const ERROR_LOG_WINDOW_MS = 60_000;

/** 对外快照（引用只在内容变化时替换，配合 useSyncExternalStore 避免无谓重渲染）。 */
export interface CloudLinkSnapshot {
  /** 成功读到时的状态；读失败为 null（UI 一律按「未连云」显示）。 */
  status: CloudLinkStatus | null;
  /** 读失败原因（诊断用，UI 不显示）。 */
  error: string | null;
}

let snapshot: CloudLinkSnapshot = { status: null, error: null };
const listeners = new Set<() => void>();
/** 页面生命周期内是否已完成「打开时的一次检测」。 */
let checked = false;
let inFlight = false;
let lastLoggedError = { text: "", at: 0 };

function emit(): void {
  listeners.forEach((l) => l());
}

/**
 * 内容是否等价。
 * `ageMs` / `wsState` **不参与比较**：它们每拍都在变（前者必然、后者抖动），
 * 拿它们判等等于每拍都重渲染一次。
 */
function same(a: CloudLinkSnapshot, b: CloudLinkSnapshot): boolean {
  return (
    a.error === b.error &&
    a.status?.state === b.status?.state &&
    a.status?.reason === b.status?.reason &&
    a.status?.at === b.status?.at
  );
}

/** 失败日志限流：内容变了立刻记，内容没变则 60s 内只记第一条。 */
function logFailureThrottled(text: string, error: unknown): void {
  const now = Date.now();
  if (text === lastLoggedError.text && now - lastLoggedError.at < ERROR_LOG_WINDOW_MS) return;
  lastLoggedError = { at: now, text };
  getDefaultLogger("dasep-ui.cloud-link").error(`读取云链接状态失败（按未连云显示）：${error instanceof Error ? error.message : String(error)}`, {
    op: "read",
    where: `${WHERE}#fetchOnce`,
    fields: errorFields(error),
  });
}

async function fetchOnce(): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    const status = await client.getCloudLink();
    const next: CloudLinkSnapshot = { status, error: null };
    if (!same(snapshot, next)) {
      snapshot = next;
      emit();
    }
    // 恢复后清掉限流窗口，下次真失败要能立刻看见。
    lastLoggedError = { text: "", at: 0 };
  } catch (error: unknown) {
    const next: CloudLinkSnapshot = { status: null, error: error instanceof Error ? error.message : String(error) };
    const changed = !same(snapshot, next);
    snapshot = next;
    logFailureThrottled(next.error ?? "未知错误", error);
    if (changed) emit();
  } finally {
    inFlight = false;
  }
}

/**
 * 订阅快照变化（配合 useSyncExternalStore）。
 * 只在首个订阅者到来时发一次检测请求；**没有定时器、没有 focus 监听**（见文件头）。
 */
export function subscribeCloudLink(onChange: () => void): () => void {
  listeners.add(onChange);
  if (!checked) {
    checked = true;
    void fetchOnce();
  }
  return () => {
    listeners.delete(onChange);
  };
}

/** 当前快照（稳定引用）。 */
export function getCloudLinkSnapshot(): CloudLinkSnapshot {
  return snapshot;
}

/**
 * 当前**已连云**判定 —— UI 的唯一判据。
 * 其余四态（未配置 / 未登录 / 快照过期 / 读不到）一律 `false`（灰）。
 */
export function getCloudLinked(): boolean {
  return snapshot.status?.state === "connected";
}

/** React hook：整份快照（含诊断字段，供 tooltip 用）。 */
export function useCloudLink(): CloudLinkSnapshot {
  return useSyncExternalStore(subscribeCloudLink, getCloudLinkSnapshot, getCloudLinkSnapshot);
}
