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
 * ## 轮询
 *
 * **有订阅者才轮询**（同 taskCenterStore）：默认 60s 一拍，无订阅者时停表，
 * 窗口重新获得焦点时**立刻补一拍**。
 * 60s 的选择：写侧 10s 一写、桥侧 TTL 30s —— 纯等轮询最坏 ~90s 才感知到变化，
 * 但云链接只在登录 / 登出时变（低频事件），且「登录完切回窗口」这一下就由焦点补拍兜住了，
 * 不必为此每 15s 白打一次接口。
 *
 * ## 日志
 *
 * 读失败在轮询路径上会重复发生（桥还没加载 / dasep-host 没起），故**按内容变化 + 60s
 * 时间窗限流**，不然后台每次轮询一条错误能把 app.log 刷满。
 */

import { useSyncExternalStore } from "react";
import { createRpcClient } from "@dasep-ai/component";
import type { CloudLinkStatus } from "@dasep-ai/component/src/chat-view/services/types.ts";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"

const client = createRpcClient();
const WHERE = "store/cloudLinkStore.ts";

/** 轮询周期（ms）。 */
const POLL_MS = 60_000;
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
let timer: ReturnType<typeof setInterval> | null = null;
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

/** 窗口重新获得焦点时补一拍：轮询放到 60s 后，「登录完切回窗口」不必再等一分钟。 */
function onWindowFocus(): void {
  void fetchOnce();
}

/** 订阅快照变化（配合 useSyncExternalStore）；首个订阅者到来时开表，最后一个走了停表。 */
export function subscribeCloudLink(onChange: () => void): () => void {
  listeners.add(onChange);
  if (listeners.size === 1 && timer === null) {
    void fetchOnce();
    timer = setInterval(() => void fetchOnce(), POLL_MS);
    window.addEventListener("focus", onWindowFocus);
  }
  return () => {
    listeners.delete(onChange);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
      window.removeEventListener("focus", onWindowFocus);
    }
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
