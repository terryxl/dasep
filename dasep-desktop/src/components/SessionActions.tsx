import { IconDots, IconPin } from "@dasep-ai/component"
import shell from "@dasep-ai/component/src/styles/layout.module.scss"

/** 会话行悬浮操作：置顶/取消置顶 + 「…」更多（覆盖在时间上方，由 .sess-actions 定位） */
export default function SessionActions({
  pinned,
  onTogglePin,
  onOpenMenu,
}: {
  pinned: boolean;
  onTogglePin: () => void;
  /** 打开「…」菜单；回传被点的按钮，供浮层做 fixed 定位（抗滚动容器裁切）。 */
  onOpenMenu: (anchor: HTMLElement) => void;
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
      <button
        className={shell.sessBtn}
        title="更多操作"
        aria-label="更多操作"
        onClick={(e) => onOpenMenu(e.currentTarget)}
      >
        <IconDots />
      </button>
    </>
  );
}