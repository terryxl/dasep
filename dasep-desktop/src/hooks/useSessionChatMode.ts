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
 * ## 时序（与 `useSessionPermission` 同一套问题，解法也一致）
 *  - 进会话 → `sessionMeta/get` → 读到什么就显示什么；库里没有行 = 任务模式；
 *  - 本窗口切模式 → 立刻改 UI + 落库（已有会话）；
 *  - 新会话（sessionId 还是 null）先只改 `activeMode`，等 `submit` 建完会话再
 *    {@link syncChatModeToSession} 落库 —— 否则首条提问仍会按默认档带全套工具。
 */
import { useCallback, useEffect, useState } from "react";
import type { SessionChatMode } from "dasep-common";
import { createRpcClient } from "../services/client";
import { errorFields } from "../services/log.ts"
import { getDefaultLogger } from "dasep-common"

const WHERE = "hooks/useSessionChatMode.ts";

/** 日志 scope 与其它会话级 UI 模块区分开，便于按 scope 过滤。 */
const log = () => getDefaultLogger("dasep-ui.chat-mode");

/** 代码默认：任务模式（DB 里没有该会话的行时也用它）。 */
const DEFAULT_MODE: SessionChatMode = "task";

/**
 * 本次 app 运行期间用户手选的模式（模块级、不落盘）。
 *
 * 只服务一个场景：**新会话还没建**时用户就把模式切了 —— 这个选择没有 sessionId 可落库，
 * 只能先存内存，等 {@link syncChatModeToSession} 拿到 sid 再写。已有会话一律以库为准。
 */
let activeMode: SessionChatMode = DEFAULT_MODE;

/** 库里取到的原始值 → 合法模式（脏值 / undefined 全部归任务模式）。 */
function normalize(raw: unknown): SessionChatMode {
  return raw === "chat" ? "chat" : DEFAULT_MODE;
}

export function useSessionChatMode(sessionId: string | null | undefined): {
  mode: SessionChatMode;
  /** 切模式：改 UI + 落库（新会话先存内存，建会话时补落）。 */
  setMode: (next: SessionChatMode) => Promise<void>;
} {
  const [mode, setModeState] = useState<SessionChatMode>(DEFAULT_MODE);

  /**
   * 进入会话：读库回显。
   *  - 无会话 → 回默认（任务模式），同时把「手选值」清掉 —— 否则上一个会话残留的
   *    仅聊天会被带进新建的会话（用户没选过却莫名其妙不能干活）。
   *  - 有会话 → 以库为准；读不到库（RPC 失败）时保持当前显示，不猜。
   */
  useEffect(() => {
    if (!sessionId) {
      activeMode = DEFAULT_MODE;
      setModeState(DEFAULT_MODE);
      return;
    }
    let alive = true;
    void (async () => {
      try {
        const row = await createRpcClient().getSessionMeta(sessionId);
        if (!alive) return;
        const next = normalize(row?.chat_mode);
        activeMode = next;
        setModeState(next);
        log().debug("会话模式已读取", {
          op: "read",
          where: `${WHERE}#useEffect`,
          fields: { sessionId, mode: next, hasRow: row !== undefined },
        });
      } catch (error: unknown) {
        // 读不到只降级（界面保持当前值）：模式读错方向很危险 —— 猜成「仅聊天」会让工具
        // 静默消失，猜成「任务」则与库里不一致；两者都比「先不动」更糟。
        log().warn("读取会话模式失败（界面保持当前值）", {
          op: "read",
          where: `${WHERE}#useEffect`,
          fields: errorFields(error, { sessionId }),
        });
      }
    })();
    return () => {
      alive = false;
    };
  }, [sessionId]);

  const setMode = useCallback(
    async (next: SessionChatMode) => {
      activeMode = next;
      setModeState(next);
      if (!sessionId) return; // 新会话：等 submit 建完会话再落库（见 syncChatModeToSession）
      try {
        await createRpcClient().setSessionChatMode(sessionId, next);
        log().info("会话模式已切换（已落库）", {
          op: "update",
          where: `${WHERE}#setMode`,
          fields: { sessionId, mode: next },
        });
      } catch (error: unknown) {
        // 界面已切但库没写成功：下一轮 `get` 会把它纠正回库里的值，属于可见且可恢复的失败。
        log().warn("会话模式落库失败（界面保持选中态，重进会话会以库为准）", {
          op: "update",
          where: `${WHERE}#setMode`,
          fields: errorFields(error, { sessionId, mode: next }),
        });
      }
    },
    [sessionId],
  );

  return { mode, setMode };
}

/**
 * 把「当前手选模式」落到某个会话（落库 + 喂 DSH 进程内镜像）。
 *
 * 必须在 `prompt()` **之前** await：新会话的工具清单在首个 pre-step 就定了，
 * 晚一步这一轮就会按任务模式带全套工具。自身不抛（失败只记 warn，界面选中态不变）。
 */
export async function syncChatModeToSession(sid: string): Promise<void> {
  try {
    await createRpcClient().setSessionChatMode(sid, activeMode);
  } catch (error: unknown) {
    log().warn("会话模式下发失败（本轮工具集可能仍是任务模式）", {
      op: "apply",
      where: `${WHERE}#syncChatModeToSession`,
      fields: errorFields(error, { sessionId: sid, mode: activeMode }),
    });
  }
}
