import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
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

/** 浮层与锚点、视口边缘之间的间隙（px）。 */
const GAP = 4;
const EDGE = 8;

/**
 * 按锚点算浮层坐标（视口坐标系，配 `position: fixed` 用）：
 * 默认贴锚点**正下方、右对齐锚点右缘**；下方放不下且上方更宽裕时**上翻**；
 * 最后整体夹进视口——保证菜单任何位置都完整可见。
 */
function place(anchor: HTMLElement, menu: HTMLElement): { top: number; left: number } {
  const a = anchor.getBoundingClientRect();
  const w = menu.offsetWidth;
  const h = menu.offsetHeight;
  const roomBelow = window.innerHeight - a.bottom - GAP - EDGE;
  const roomAbove = a.top - GAP - EDGE;
  const flip = h > roomBelow && roomAbove > roomBelow;
  const rawTop = flip ? a.top - GAP - h : a.bottom + GAP;
  const top = Math.max(EDGE, Math.min(rawTop, window.innerHeight - EDGE - h));
  const rawLeft = a.right - w;
  const left = Math.max(EDGE, Math.min(rawLeft, window.innerWidth - EDGE - w));
  return { top, left };
}

/**
 * 通用「…」弹出菜单（图标 + 文字平铺展示）：左侧工作空间/会话行与聊天历史操作行共用。
 *
 * 两种定位方式：
 * - **默认**：`.sess-menu` 相对定位，贴在最近的 `position: relative` 祖先下方；
 * - **传 `anchor`**：改用 `position: fixed` 贴该元素定位（自动上翻 + 夹进视口）。
 *   **凡浮层处于滚动容器内必须用这种** —— 相对定位的浮层会被容器的 `overflow`
 *   裁掉（侧栏 `.ws-wrap` 是 `overflow-y: auto`）：靠底部的那几行点开「…」会
 *   完全看不到菜单，表现成「这个按钮没实现」。
 */
export default function MoreMenu({
  items,
  className = "",
  style,
  anchor,
}: {
  items: MoreMenuItem[];
  className?: string;
  style?: CSSProperties;
  /** 定位锚点；给了就改用 fixed 定位（抗滚动容器裁切）。 */
  anchor?: HTMLElement | null;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  // 挂载后立刻量尺寸定位；滚动 / 改窗口时跟随。
  // useLayoutEffect 在浏览器 paint 前跑完，所以「先隐藏 → 量完显示」不会闪。
  useLayoutEffect(() => {
    if (!anchor) return;
    const update = () => {
      const menu = menuRef.current;
      if (menu) setPos(place(anchor, menu));
    };
    update();
    // capture=true：内层滚动容器（.ws-wrap 等）滚动也能收到
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [anchor]);

  const fixedStyle: CSSProperties | undefined = anchor
    ? {
        position: "fixed",
        right: "auto",
        bottom: "auto",
        width: "max-content",
        top: pos ? pos.top : 0,
        left: pos ? pos.left : 0,
        visibility: pos ? "visible" : "hidden",
      }
    : undefined;

  return (
    <div
      ref={menuRef}
      className={[shell.sessMenu, className].filter(Boolean).join(" ")}
      style={anchor ? { ...fixedStyle, ...style } : style}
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
