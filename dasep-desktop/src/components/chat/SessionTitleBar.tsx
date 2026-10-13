import { useRef, useState } from "react";
import chat from "../../styles/chat.module.scss";
import { IconPencil } from "../icons";
import { createRpcClient } from "../../dsh/client.ts";
import { errorFields, uiLogger } from "../../dsh/log.ts";
import {
  refreshSessionList,
  setSessionLocallyTitle,
  useSessionList,
} from "../../data/sessionListStore";
import { sessionDisplayTitle } from "../../data/sessionTitle";
import { toast } from "../../data/toastStore";

const log = uiLogger("dasep-ui.session-title-bar");

/**
 * 聊天页顶部「会话标题栏」：标题居中（粗体大号）+ 行尾编辑图标；点图标就地改名。
 *
 * 独立组件，后续要加东西（面包屑 / 状态标记 / 操作按钮…）直接往这里加，别塞进 ChatHistory。
 *
 * 标题来源与左侧栏**同一份数据**（共享 store 的 `metaRows.user_title`），所以在侧栏改名、
 * 在这里改名，两边立刻一致；不需要额外的会话级 RPC 查询。
 */
export default function SessionTitleBar({ sessionId }: { sessionId: string | null }) {
  const { sessions, metaRows } = useSessionList();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  // 取消标记：Esc 时先置位再 blur，让唯一的提交路径（onBlur）走「取消」分支。
  const cancelRef = useRef(false);

  const item = sessionId ? sessions.find((s) => s.sessionId === sessionId) : undefined;
  const userTitle = sessionId
    ? (metaRows.find((m) => m.session_id === sessionId)?.user_title ?? null)
    : null;
  // 尚无会话（新建中）：标题先占位「新会话」，此时不可改名。
  const title = sessionId ? sessionDisplayTitle(sessionId, { userTitle, blank: item?.blank }) : "新会话";

  const startEdit = () => {
    setDraft(title);
    setEditing(true);
  };

  /** 提交改名：乐观更新共享 store（侧栏/浮层/标题栏一起变），再落库；失败重新拉取还原。 */
  const commit = async () => {
    setEditing(false);
    const next = draft.trim();
    if (!sessionId || !next || next === title) return;
    setSessionLocallyTitle(sessionId, next);
    try {
      await createRpcClient().setSessionTitle(sessionId, next);
      log.info("重命名会话（标题栏）", {
        op: "update",
        where: "components/chat/SessionTitleBar.tsx#commit",
        fields: { sessionId, title: next },
      });
    } catch (err) {
      log.error("重命名持久化失败（标题栏），重新拉取", {
        op: "update",
        where: "components/chat/SessionTitleBar.tsx#commit",
        fields: errorFields(err, { sessionId }),
      });
      toast("标题修改失败，已还原", { kind: "error" });
      void refreshSessionList();
    }
  };

  return (
    <div className={chat.titleBar}>
      {editing ? (
        <input
          className={chat.titleInput}
          autoFocus
          value={draft}
          aria-label="修改会话标题"
          placeholder="输入会话标题…"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              // 提交交给 onBlur，保证只有一条写入路径（不会 Enter + blur 写两次）。
              e.currentTarget.blur();
            } else if (e.key === "Escape") {
              cancelRef.current = true;
              e.currentTarget.blur();
            }
          }}
          onBlur={() => {
            if (cancelRef.current) {
              cancelRef.current = false;
              setEditing(false);
              return;
            }
            void commit();
          }}
        />
      ) : (
        <>
          <span className={chat.titleText} title={title}>
            {title}
          </span>
          {sessionId && (
            <button
              type="button"
              className={chat.titleEdit}
              aria-label="修改标题"
              title="修改标题"
              onClick={() => startEdit()}
            >
              <IconPencil />
            </button>
          )}
        </>
      )}
    </div>
  );
}
