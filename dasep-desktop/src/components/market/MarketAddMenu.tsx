import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { MARKET_ICONS } from "./marketIcons";
import type { CreateKind } from "./market.data";
import styles from "../../styles/market.module.scss";

interface MenuItem {
  kind: CreateKind;
  title: string;
  desc: string;
  color: string;
  icon: React.ReactNode;
}

/** 浮层与锚点、视口边缘之间的间隙（px），与 MoreMenu 保持一致。 */
const GAP = 4;
const EDGE = 8;

const ITEMS: MenuItem[] = [
  {
    kind: "prompt",
    title: "创建提示词",
    desc: "把常用步骤沉淀成可复用模板",
    color: "#6d7bff",
    icon: MARKET_ICONS["sparkle"],
  },
  {
    kind: "skill",
    title: "创建技能",
    desc: "编排多步执行的自动化技能",
    color: "#a78bfa",
    icon: MARKET_ICONS["doclines"],
  },
  {
    kind: "upload",
    title: "上传技能",
    desc: "从本地安装包导入已有技能",
    color: "#a78bfa",
    icon: MARKET_ICONS["docdown"],
  },
  {
    kind: "conn",
    title: "创建连接器",
    desc: "接入外部系统与内部服务",
    color: "#22d3ee",
    icon: MARKET_ICONS["globe"],
  },
];

/**
 * 按锚点算浮层坐标（视口坐标系，配 `position: fixed` 用）：默认贴锚点正下方、
 * 右对齐锚点右缘（即按钮左下方展开）；下方放不下且上方更宽裕时上翻，
 * 最后整体夹进视口。与 MoreMenu.place 同一套算法。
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
 * 「＋ 新加」弹出层（独立组件）：就地贴在按钮左下方展开，四个动作。
 * 点外部（含再次点按钮）或 Esc 关闭；选中动作由 `onSelect` 交回页面打开对应表单。
 */
export default function MarketAddMenu({
  anchor,
  onSelect,
  onClose,
}: {
  /** 定位锚点（新加按钮）。 */
  anchor: HTMLElement | null;
  onSelect: (kind: CreateKind) => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    if (!anchor) return;
    const update = () => {
      const menu = menuRef.current;
      if (menu) setPos(place(anchor, menu));
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [anchor]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    const onDown = (e: MouseEvent) => {
      const menu = menuRef.current;
      const t = e.target as Node;
      if (!menu || !anchor) return;
      if (menu.contains(t) || anchor.contains(t)) return;
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("mousedown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mousedown", onDown, true);
    };
  }, [onClose, anchor]);

  const fixedStyle: CSSProperties = anchor
    ? {
        position: "fixed",
        top: pos ? pos.top : 0,
        left: pos ? pos.left : 0,
        visibility: pos ? "visible" : "hidden",
      }
    : {};

  return (
    <div ref={menuRef} className={styles.addMenu} style={fixedStyle} data-add-menu>
      <div className={styles.addTitle}>新建 / 上传</div>
      {ITEMS.map((it) => (
        <button
          key={it.kind}
          type="button"
          className={styles.addItem}
          onClick={() => onSelect(it.kind)}
        >
          <span
            className={styles.addItemIc}
            style={{ color: it.color, background: `${it.color}1f` }}
          >
            {it.icon}
          </span>
          <span className={styles.addItemMain}>
            <span className={styles.addItemTitle}>{it.title}</span>
            <span className={styles.addItemDesc}>{it.desc}</span>
          </span>
        </button>
      ))}
    </div>
  );
}