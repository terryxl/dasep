import { IconDots, IconPin } from "./icons";
import shell from "../styles/layout.module.scss";

/** 会话行悬浮操作：置顶/取消置顶 + 「…」更多（覆盖在时间上方，由 .sess-actions 定位） */
export default function SessionActions({
  pinned,
  onTogglePin,
  onOpenMenu,
}: {
  pinned: boolean;
  onTogglePin: () => void;
  onOpenMenu: () => void;
}) {
  return (
    <>
      <button
        className={pinned ? `${shell.sessBtn} ${shell.pinned}` : shell.sessBtn}
        title={pinned ? "取消置顶" : "置顶"}
        aria-label={pinned ? "取消置顶" : "置顶"}
        onClick={onTogglePin}
      >
        <IconPin />
      </button>
      <button className={shell.sessBtn} title="更多操作" aria-label="更多操作" onClick={onOpenMenu}>
        <IconDots />
      </button>
    </>
  );
}