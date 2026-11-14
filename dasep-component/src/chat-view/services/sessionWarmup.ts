/**
 * sessionWarmup —— 侧栏悬停预热：把「点开老会话首次要 ~2s」的 vendor 冷加载提前做掉。
 *
 * 实测（2026-11-14，281 会话库）：
 *  - 老会话首次 `session/page` / follow snapshot 服务端 ~2s，**与响应体积无关**
 *    （2KB 快照也要 2s）——是 vendor 冷状态下重建会话 journal 的成本；
 *  - 同一会话热过一次后 ~370ms，且至少 8s 内不失效（进程内缓存）；
 *  - 今天活跃过的会话 13~21ms（本来就是热的）。
 *
 * 开屏 follow（useChatSession#openFollowStream）与本预热共用同一份服务端缓存，
 * 所以预热只需用**完全相同的窗口**（500 条消息 / 至少 2 轮）发一次 `session/page`，
 * 结果直接丢弃，不做任何本地缓存。点击时 follow snapshot 命中热缓存 ≈370ms。
 *
 * 侧栏每一行（工作空间分组 / 置顶）都在 SessionRow 悬停 ~150ms 后调用本函数。
 */

import { createRpcClient, type RpcClient } from "./client.ts";

/** 本次应用运行内已预热成功的会话（进程缓存有效期内不重复预热）。 */
const warmed = new Set<string>();
/** 在途预热去重 + 并发上限计数。 */
const inFlight = new Set<string>();
/** 并发上限：防止快速扫过侧栏时把 DSH 网关打满（每个冷预热要占 ~2s 服务端 CPU）。 */
const MAX_CONCURRENT = 2;

let rpc: RpcClient | null = null;

/**
 * 预热一个会话的历史窗口（fire-and-forget，失败静默）。
 *
 * 重复调用安全：已成功 / 在途的会话直接返回；并发超限时本次放弃，
 * 会话未被记入 warmed，之后再次悬停仍可重试。
 */
export function warmSessionHistory(sessionId: string): void {
  if (!sessionId || warmed.has(sessionId) || inFlight.has(sessionId)) return;
  if (inFlight.size >= MAX_CONCURRENT) return;
  inFlight.add(sessionId);
  void (async () => {
    try {
      rpc ??= createRpcClient();
      await rpc.page({
        address: { kind: "session", sessionId },
        // ⚠️ 窗口必须与 useChatSession 开屏 follow 完全一致（500/50/2）：
        // vendor 的会话状态缓存按会话整体粒度生效，同窗口只是语义对齐，保证
        // 点击后 snapshot 走的就是这份热缓存。
        maxMessages: 500,
        turnWindow: { minMessages: 50, minTurns: 2 },
      });
      warmed.add(sessionId);
    } catch {
      // 预热失败静默：点击路径自己会正常加载，下次悬停仍可重试。
    } finally {
      inFlight.delete(sessionId);
    }
  })();
}
