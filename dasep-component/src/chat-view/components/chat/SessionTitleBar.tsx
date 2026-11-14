import { useRef, useState, type ReactNode } from "react";
import chat from "../../styles/chat.module.scss";
import { IconPencil, toast } from '@dasep-ai/component'
import { createRpcClient } from "../../services/client.ts";
import { errorFields } from "../../services/log.ts"
import { getDefaultLogger } from "@dasep-ai/common"
import {
  refreshSessionList,
  setSessionLocallyTitle,
  useSessionList,
} from "../../store/sessionListStore";
import { isPlaceholderTitle, sessionDisplayTitle } from "../../store/sessionTitle";

const log = getDefaultLogger("dasep-ui.session-title-bar");

/**
 * 聊天页顶部「会话标题栏」：标题居中（粗体大号）+ 行尾编辑图标；点图标就地改名。
 *
 * 独立组件，后续要加东西（面包屑 / 状态标记 / 操作按钮…）直接往这里加，别塞进 ChatHistory。
 *
 * 标题来源与左侧栏**同一份数据**（共享 store 的 `metaRows.user_title`），所以在侧栏改名、
 * 在这里改名，两边立刻一致；不需要额外的会话级 RPC 查询。
 */
export default function SessionTitleBar({
  sessionId,
  actions,
}: {
  sessionId: string | null;
  /** 标题栏右侧操作区（如聊天页的「分屏」开关）。标题仍保持整窗居中。 */
  actions?: ReactNode;
}) {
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
    // 预填「已落库的自定义标题」（没有就留空），**不预填占位显示名**：
    // 占位名（「会话 session-」/「新会话」）只是没标题时的显示回退值，一旦被落库，
    // 自动标题就会把它当成「已有标题」而永久失效（host autoTitle 判 cached）。
    setDraft(userTitle ?? "");
    setEditing(true);
  };

  /** 提交改名：乐观更新共享 store（侧栏/浮层/标题栏一起变），再落库；失败重新拉取还原。 */
  const commit = async () => {
    setEditing(false);
    const next = draft.trim();
    const persisted = (userTitle ?? "").trim();
    // 与「已落库标题」比对，而不是与显示名比对：显示名可能本来就是占位名，
    // 也可能在编辑期间被自动标题改写（那时早先预填的草稿就不是用户想改的名字了）。
    // 占位名一律拒收 —— 见 store/sessionTitle.ts#isPlaceholderTitle。
    if (!sessionId || !next || next === persisted || isPlaceholderTitle(sessionId, next)) return;
    setSessionLocallyTitle(sessionId, next);
    try {
      await createRpcClient().setSessionTitle(sessionId, next);
    } catch (err) {
      log.error("重命名持久化失败（标题栏），重新拉取", {
        op: "update",
        where: "components/chat/SessionTitleBar.tsx#commit",
        fields: errorFields(err, { sessionId }),
      });
      toast("标题修改失败，已还原", { kind: "error" });
      void refreshSessionList({ force: true });
    }
  };

  return (
    <div className={chat.titleBar}>
      {/* 左占位：与右侧操作区等宽，保证标题在整个窗口里居中 */}
      <div className={chat.titleSide} aria-hidden="true" />
      <div className={chat.titleCenter}>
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
      {/* 右侧操作区（分屏开关等）：网格第三列，永远贴行尾 */}
      <div className={chat.titleActions}>{actions}</div>
    </div>
  );
}
