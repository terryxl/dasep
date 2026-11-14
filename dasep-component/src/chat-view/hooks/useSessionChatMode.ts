/**
 * 会话模式（仅聊天 / 任务）—— 前端读写 + 下发。
 *
 * ## 语义
 *  - **任务模式**（默认）：正常带工具，输入框下方的「授权」档位照旧生效；
 *  - **仅聊天**：**一个工具都不带**（宿主侧把 wire 工具清单清空），也不弹任何授权确认。
 *
 * ## 存在哪
 *  - 真源：`dasep_session_meta.chat_mode`（列 `chat` / `task`，无记录 = `task`）；
 *  - 进程内镜像：`dasep-common#chat-mode-store`（DSH 进程读它做工具裁剪 / 拦截）；
 *    `sessionMeta/get` 读库时顺带喂、`sessionMeta/setChatMode` 落库时一起更新。
 *
 * ## ★ 读路径（2026-11-14 抽离到会话状态 store）
 *
 * 本 hook **不再自己发 `sessionMeta/get`、也不再用 `useState` 存一份库值**：
 * 显示值直接由 `sessionStateStore` 中「本对话那个实例」的 `meta.chat_mode`（叠加尚未落库的
 * `pending`）派生。进会话时那一行只由 store 加载一次，ModelPicker / 权限 / 工作空间 /
 * useChatSession 读的是同一份。
 *
 * `scope` 把主任务对话 / 数字员工单聊 / 群聊的实例分开；窗口卸载 = 租约归零 = 实例销毁，
 * 下次进来重新读权威数据。草稿流与 follow 执行流不在这个 store 里，不受销毁影响。
 *
 * ## 时序
 *  - 进会话 → store 加载完成 → 派生显示值；库里没有行 = 任务模式；
 *  - 本窗口切模式 → `pending` 立即生效 + 落库（已有会话）；写成功后用返回的权威整行顶掉；
 *  - 新会话（sessionId 还是 null）先只改 `pending`（存在 `main:` 空实例里），
 *    等 `submit` 建完会话由 {@link syncChatModeToSession} 读 pending 落库 ——
 *    否则首条提问仍会按默认档带全套工具。
 */
import { useCallback } from "react";
import { type SessionChatMode, getDefaultLogger } from '@dasep-ai/common';
import { createRpcClient } from "../services/client";
import { errorFields } from "../services/log.ts"
import {
  conversationKey,
  sessionStateOf,
  setPendingSessionMeta,
  replaceSessionMeta,
  useSessionState,
  useSessionStateLease,
  type SessionScope,
} from "../store/sessionStateStore.ts";

const WHERE = "hooks/useSessionChatMode.ts";

/** 日志 scope 与其它会话级 UI 模块区分开，便于按 scope 过滤。 */
const log = () => getDefaultLogger("dasep-ui.chat-mode");

/** 代码默认：任务模式（DB 里没有该会话的行时也用它）。 */
const DEFAULT_MODE: SessionChatMode = "task";

/** 库里取到的原始值 → 合法模式（脏值 / undefined 全部归任务模式）。 */
function normalize(raw: unknown): SessionChatMode {
  return raw === "chat" ? "chat" : DEFAULT_MODE;
}

/**
 * 同步取某窗口**新会话实例**里当前生效的模式（submit 前下发用）。
 * 新会话尚未落库时，用户手选值存在 `scope:` 这个空实例的 `pending` 里。
 */
export function activeChatModeOf(scope: SessionScope = "main"): SessionChatMode {
  const state = sessionStateOf(conversationKey(scope, null));
  return normalize(state.pending.chat_mode ?? state.meta?.chat_mode);
}

export function useSessionChatMode(
  sessionId: string | null | undefined,
  scope: SessionScope = "main",
): {
  mode: SessionChatMode;
  /** 切模式：改 UI + 落库（新会话先存 pending，建会话时补落）。 */
  setMode: (next: SessionChatMode) => Promise<void>;
} {
  const sid = sessionId ?? null;
  const key = conversationKey(scope, sid);
  // 员工窗口（dm/team）没有会话级 UI，只占实例不发 RPC；投影由 follow 快照回写。
  useSessionStateLease(key, sid, true, scope === "main");
  const state = useSessionState(key);
  // 派生而非副本：pending 覆盖权威行，写 RPC 成功或用权威行替换后自动回到库值。
  const mode = normalize(state.pending.chat_mode ?? state.meta?.chat_mode);

  const setMode = useCallback(
    async (next: SessionChatMode) => {
      setPendingSessionMeta(key, { chat_mode: next }); // 乐观：立即反映到本对话所有组件
      if (!sid) return; // 新会话：等 submit 建完会话再落库（见 syncChatModeToSession）
      try {
        const row = await createRpcClient().setSessionChatMode(sid, next);
        replaceSessionMeta(key, row); // 权威整行顶掉 pending，下次进会话不用重读
        log().info("会话模式已切换（已落库）", {
          op: "update",
          where: `${WHERE}#setMode`,
          fields: { sessionId: sid, mode: next },
        });
      } catch (error: unknown) {
        // 界面已切但库没写成功：pending 保留本次显示；下次进会话重新读库会纠正回来。
        log().warn("会话模式落库失败（界面保持选中态，重进会话会以库为准）", {
          op: "update",
          where: `${WHERE}#setMode`,
          fields: errorFields(error, { sessionId: sid, mode: next }),
        });
      }
    },
    [key, sid],
  );

  return { mode, setMode };
}

/**
 * 把「当前手选模式」落到某个会话（落库 + 喂 DSH 进程内镜像）。
 *
 * 必须在 `prompt()` **之前** await：新会话的工具清单在首个 pre-step 就定了，
 * 晚一步这一轮就会按任务模式带全套工具。自身不抛（失败只记 warn，界面选中态不变）。
 *
 * @param scope 窗口归属（主任务 main / 员工单聊 dm），决定从哪个对话实例读手选值。
 */
export async function syncChatModeToSession(sid: string, scope: SessionScope = "main"): Promise<void> {
  const mode = activeChatModeOf(scope);
  try {
    const row = await createRpcClient().setSessionChatMode(sid, mode);
    replaceSessionMeta(conversationKey(scope, sid), row);
  } catch (error: unknown) {
    log().warn("会话模式下发失败（本轮工具集可能仍是任务模式）", {
      op: "apply",
      where: `${WHERE}#syncChatModeToSession`,
      fields: errorFields(error, { sessionId: sid, mode }),
    });
  }
}
