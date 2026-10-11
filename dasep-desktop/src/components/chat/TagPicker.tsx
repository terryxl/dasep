import { useLayoutEffect, useRef, useState } from "react";
import shell from "../../styles/layout.module.scss";
import { ICONS } from "../icons";

/** 标签选项（固定 3 个，均不超过 6 字）。 */
export const TAG_OPTIONS = ["原始材料", "待复核", "重点条款"] as const;

/** 弹出层与触发按钮 / 视口边缘之间的间隙（px）。 */
const GAP = 4;
const EDGE = 8;

/** 按触发按钮算弹出层坐标（视口坐标系，配 `position: fixed`）：
 * 默认贴按钮**正下方**、左对齐按钮左缘；下方放不下且上方更宽裕时**上翻**；最后夹进视口。 */
function place(anchor: HTMLElement, menu: HTMLElement): { top: number; left: number } {
  const a = anchor.getBoundingClientRect();
  const w = menu.offsetWidth;
  const h = menu.offsetHeight;
  const roomBelow = window.innerHeight - a.bottom - GAP - EDGE;
  const roomAbove = a.top - GAP - EDGE;
  const flip = h > roomBelow && roomAbove > roomBelow;
  const rawTop = flip ? a.top - GAP - h : a.bottom + GAP;
  const top = Math.max(EDGE, Math.min(rawTop, window.innerHeight - EDGE - h));
  const left = Math.max(EDGE, Math.min(a.left, window.innerWidth - EDGE - w));
  return { top, left };
}

/**
 * 标签选择弹出层：样式与「…」三点菜单层一致（复用 .sess-menu / .sess-menu-item）。
 * 显示固定选项（原始材料 / 待复核 / 重点条款），**可多选**：点击切换选中，不自动关闭；
 * 点选项外 / Esc 关闭。定位在触发按钮下方。
 */
export default function TagPicker({
  anchor,
  value,
  onChange,
  onClose,
}: {
  anchor: HTMLElement | null;
  /** 已选标签。 */
  value: string[];
  /** 点击某个标签（切换选中/取消）。 */
  onChange: (tag: string) => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  // 挂载后立刻量尺寸定位；滚动 / 改窗口时跟随
  useLayoutEffect(() => {
    if (!anchor) return;
    const update = () => {
      const m = menuRef.current;
      if (m) setPos(place(anchor, m));
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [anchor]);

  // 点选项外部 / Esc 关闭（点按钮本身与选项内部不关闭）
  useLayoutEffect(() => {
    if (!anchor) return;
    const onDoc = (e: MouseEvent) => {
      const node = e.target as Node;
      if (menuRef.current?.contains(node)) return;
      if (anchor.contains(node)) return;
      onClose();
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onEsc);
    };
  }, [anchor, onClose]);

  return (
    <div
      ref={menuRef}
      className={shell.sessMenu}
      style={{
        position: "fixed",
        right: "auto",
        bottom: "auto",
        minWidth: 132,
        top: pos ? pos.top : 0,
        left: pos ? pos.left : 0,
        visibility: pos ? "visible" : "hidden",
        zIndex: 70,
      }}
      data-tag-picker
      onClick={(e) => e.stopPropagation()}
    >
      {TAG_OPTIONS.map((t) => {
        const on = value.includes(t);
        return (
          <div
            key={t}
            className={shell.sessMenuItem}
            data-active={on ? "true" : undefined}
            onClick={() => onChange(t)}
          >
            <span>{t}</span>
            {on && (
              <span
                style={{
                  marginLeft: "auto",
                  display: "inline-flex",
                  alignItems: "center",
                  color: "var(--brand)",
                }}
              >
                {ICONS["check"]}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
