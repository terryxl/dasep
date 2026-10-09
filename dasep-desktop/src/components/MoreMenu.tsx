import type { CSSProperties, ReactNode } from "react";
import shell from "../styles/layout.module.scss";

export interface MoreMenuItem {
  key: string;
  label: string;
  icon: ReactNode;
  onClick: () => void;
  danger?: boolean;
  active?: boolean;
  /** 禁用（置灰不可点）；被禁用的条目不会触发 onClick。 */
  disabled?: boolean;
  /** 悬浮时在条目上方显示的补充提示 */
  tip?: string;
}

/** 通用「…」弹出菜单（图标 + 文字平铺展示）：左侧工作空间会话行与聊天历史操作行共用。
 *  默认按 .sess-menu 相对定位；传入 style 可改为跟随鼠标等自由定位。 */
export default function MoreMenu({
  items,
  className = "",
  style,
}: {
  items: MoreMenuItem[];
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <div
      className={[shell.sessMenu, className].filter(Boolean).join(" ")}
      style={style}
      data-more-menu
      onClick={(e) => e.stopPropagation()}
    >
      {items.map((it) => (
        <div
          key={it.key}
          className={it.danger ? `${shell.sessMenuItem} ${shell.danger}` : shell.sessMenuItem}
          data-active={it.active ? "true" : undefined}
          data-disabled={it.disabled ? "true" : undefined}
          data-tip={it.tip || undefined}
          onClick={it.disabled ? undefined : it.onClick}
        >
          {it.icon}
          <span>{it.label}</span>
        </div>
      ))}
    </div>
  );
}
