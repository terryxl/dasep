import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { shell, ICONS } from "@dasep-ai/component";
import chat from "../../styles/chat.module.scss";
import { tagColorVar, type ChatTag } from "../../store/chatTags";
import { getDefaultLogger } from '@dasep-ai/common'
const log = getDefaultLogger("dasep-ui.tag-picker")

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
 * 选项来自**真实数据**（`options`：由 chatTagsStore 从 config.yml 的 `chatTags` 读出，
 * 缺失回内置默认），每个标签带自己的颜色与图标。
 * **可多选**：点击切换选中，不自动关闭；点选项外 / Esc 关闭。定位在触发按钮下方。
 * 通过 Portal 挂到 `document.body`：`position: fixed` 的包含块一旦被祖先的
 * `transform` / `content-visibility`（消息轮次 `.turn` 带 `content-visibility: auto`）
 * 影响会退化成「相对该祖先」，浮层坐标被算偏 —— Portal 后 fixed 才真正相对视口。
 */
export default function TagPicker({
  anchor,
  options,
  value,
  onChange,
  onClose,
}: {
  anchor: HTMLElement | null;
  /** 可选标签（真实配置来源）。 */
  options: readonly ChatTag[];
  /** 已选标签 id。 */
  value: readonly string[];
  /** 点击某个标签（切换选中/取消），回传标签 id。 */
  onChange: (id: string) => void;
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

  return createPortal(
    <div
      ref={menuRef}
      className={shell.sessMenu}
      style={{
        position: "fixed",
        right: "auto",
        bottom: "auto",
        minWidth: 156,
        top: pos ? pos.top : 0,
        left: pos ? pos.left : 0,
        visibility: pos ? "visible" : "hidden",
        zIndex: 70,
      }}
      data-tag-picker
      onClick={(e) => e.stopPropagation()}
    >
      {options.map((t) => {
        const on = value.includes(t.id);
        return (
          <div
            key={t.id}
            className={shell.sessMenuItem}
            data-active={on ? "true" : undefined}
            onClick={() => {
              const on = value.includes(t.id);
              log.info("用户切换标签", { op: "toggle-tag", where: "components/chat/TagPicker.tsx#tagClick", fields: { tagId: t.id, next: !on } });
              onChange(t.id);
            }}
          >
            <span
              className={chat.tagOptDot}
              style={{ background: `var(${tagColorVar(t.color)})` }}
            />
            <span className={chat.tagOptIc}>{ICONS[t.icon] ?? ICONS["tag"]}</span>
            <span className={chat.tagOptName}>{t.name}</span>
            {on && <span className={chat.tagOptCheck}>{ICONS["check"]}</span>}
          </div>
        );
      })}
      {options.length === 0 && <div className={shell.sessMenuItem}>暂无标签</div>}
    </div>,
    document.body,
  );
}
