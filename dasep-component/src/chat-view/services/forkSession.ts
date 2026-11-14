/**
 * 「新会话中继续」的领域模块：fork 派生会话 + 标题派生。
 *
 * 两个 UI 入口共用（解耦点，页面只依赖本文件暴露的函数）：
 *  - **会话级**（侧栏会话「…」菜单）：`forkSessionWithTitle(rpc, sessionId)` ——
 *    不传任何切分点，继承源会话**最近完成回合**前缀（整个会话语义）；
 *  - **消息级**（聊天窗消息「…」菜单）：`forkSessionWithTitle(rpc, sessionId, { fromSeq, atSeq })` ——
 *    只继承 `[fromSeq, atSeq]` 区间（如该轮「提问 + 回复」），不携带更早历史。
 *
 * 职责边界：
 *  - 本模块只做「fork + 标题复制」，不碰 React 状态、不碰路由/打开逻辑；
 *  - 错误**向上抛**，由调用方（useChatSession / 侧栏）决定提示方式；
 *  - 依赖面收窄为 RpcClient 的三个方法（Pick），不引整个客户端类型链以外的概念。
 *
 * 底层契约：`session/fork`（vendor session-controller），派生会话继承 cwd /
 * agentPreset / parentSession；借出事件由 `buildForkSeed` 拷贝（区间裁剪时从 0 重映射 seq）
 * 并追加 `session/end-seed` 标记；mid-turn 切分自动补 synthetic closers。
 */

import type { RpcClient } from './client.ts'
import { getDefaultLogger } from "@dasep-ai/common"

const log = getDefaultLogger('dasep-ui.chat-session.fork');

/** 本模块需要的客户端能力子集（缩小耦合面，便于测试与替换）。 */
export type ForkSessionClient = Pick<RpcClient, 'fork' | 'getSessionMeta' | 'setSessionTitle'>;

/** fork 派生会话标题的后缀，用于在侧栏辨识「由某会话派生」的关系。 */
const FORK_TITLE_SUFFIX = '（分支）';

/** 消息级「新会话中继续」的区间切分点（继承 [fromSeq, atSeq]；字段缺省时按 DSH 语义回退）。 */
export interface ForkRange {
  /** 继承区间的**包含**起点（事件 seq）：如该轮提问的 seq。 */
  readonly fromSeq?: number;
  /** 继承区间的**包含**终点（事件 seq）：如该回复的 seq。 */
  readonly atSeq?: number;
}

/**
 * 从源会话派生一个新会话并返回其 sessionId。
 *
 * @param rpc - 客户端能力子集（fork + 会话元数据读写）。
 * @param sessionId - 源会话 id。
 * @param range - 可选区间切分：`{ fromSeq, atSeq }` 只继承该区间（消息级语义，
 *   如仅「该轮提问 + 回复」）；省略 = 最近完成回合前缀（会话级「整个会话」语义）。
 * @returns 新派生会话的 sessionId。
 * @throws 源会话不存在 / 无完成回合 / 切分点不存在等（见 `session/not-found`、
 *   `session/fork-unavailable`），由调用方转成用户提示。
 */
export async function forkSessionWithTitle(
  rpc: ForkSessionClient,
  sessionId: string,
  range?: ForkRange,
): Promise<string> {
  const { sessionId: childId } = await rpc.fork({
    sessionId,
    // JSON 序列化会丢弃 undefined 字段：只有显式给出的切分点才会到达后端。
    ...(range ? { fromSeq: range.fromSeq, atSeq: range.atSeq } : {}),
  });
  log.info('已派生分支会话', {
    op: 'fork',
    where: 'services/forkSession.ts#forkSessionWithTitle',
    fields: { sessionId, childId, range },
  })

  // 标题派生（best-effort）：源会话有自定义标题时，新会话命名为「标题（分支）」。
  // 任一步失败都只记日志、不影响 fork 结果本身。
  // ★ 这里刻意**不读** sessionStateStore：fork 是一次性动作，且用户可能刚改名，
  //   必须取此刻的权威行；会话状态 store 是「进会话时的一份快照」，可能已滞后。
  //   它也不属于「开屏重复读」路径（只在用户点分支时触发一次），可注入的 rpc 便于单测。
  try {
    const meta = await rpc.getSessionMeta(sessionId);
    const title = meta?.user_title?.trim();
    if (title) {
      await rpc.setSessionTitle(childId, `${title}${FORK_TITLE_SUFFIX}`);
      log.debug('fork 新会话已派生标题', {
        op: 'fork',
        where: 'services/forkSession.ts#forkSessionWithTitle',
        fields: { sessionId, childId, title: `${title}${FORK_TITLE_SUFFIX}` },
      });
    }
  } catch (err: unknown) {
    log.warn('fork 标题派生失败（不影响 fork 结果）', {
      op: 'fork',
      where: 'services/forkSession.ts#forkSessionWithTitle',
      fields: { sessionId, childId, error: err instanceof Error ? err.message : String(err) },
    });
  }

  return childId;
}
