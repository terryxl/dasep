import { useEffect, useRef, useState } from "react";
import { ICONS, MoreMenu, type MoreMenuItem } from "@dasep-ai/component";
import styles from "../../styles/market.module.scss";

/**
 * 卡片右上角 hover 操作浮层（仅已安装的技能 / 提示词渲染，连接器不参与）：
 * - 左侧「使用」图标：交接到聊天输入框（与输入 `/` 选中效果一致）；
 * - 右侧 ⋯ 菜单：停用 / 启用（与详情页 switch 同一数据源 enabled，共用 RPC）、编辑、卸载。
 * 卸载一律由父级走确认弹窗（卸载 = 删除，不可恢复）；系统内置技能不传 onEdit / onRemove
 * （菜单只显示停用/启用）。
 *
 * ⋯ 菜单改用共享组件 `MoreMenu`（与首页工作空间/会话行、聊天历史操作行同一套），
 * 背景与样式完全统一，且 fixed + Portal 定位抗滚动容器裁切。
 */
export default function CardActions({
  enabled,
  onToggleEnabled,
  onEdit,
  onRemove,
  onUse,
  useTitle = "使用：插入聊天输入框",
  onAddItem,
}: {
  enabled?: boolean;
  onToggleEnabled?: (enabled: boolean) => void;
  onEdit?: () => void;
  onRemove?: () => void;
  onUse?: () => void;
  /** 「使用」图标的悬停说明（技能/提示词=插入聊天；连接器=打开详情）。 */
  useTitle?: string;
  /** ⋯ 菜单首项（如连接器卡片的「接入」；技能/提示词不传）。 */
  onAddItem?: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  // 「…」浮层定位锚点（被点的按钮）；卡片在滚动网格里，必须 fixed 定位（MoreMenu 内部处理）。
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  // 点击行外 / 其它卡片菜单 → 收起（与首页会话行菜单一致：MoreMenu Portal 到 body，按 [data-more-menu] 判定）
  useEffect(() => {
    if (!menuOpen) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (wrapRef.current?.contains(t)) return;
      if (t instanceof Element && t.closest("[data-more-menu]")) return;
      setMenuOpen(false);
    };
    document.addEventListener("click", onDoc);
    return () => document.removeEventListener("click", onDoc);
  }, [menuOpen]);

  // Esc 收起菜单（不拦截其它层）
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [menuOpen]);

  const canToggle = enabled !== undefined && onToggleEnabled !== undefined;
  // ⋯ 按钮只要有任意菜单项（接入 / 停用·启用 / 编辑 / 卸载）就显示；未接入的连接器卡片至少含「接入」。
  const hasMenu = onAddItem !== undefined || canToggle || onEdit !== undefined || onRemove !== undefined;

  const items: MoreMenuItem[] = [];
  if (onAddItem !== undefined) {
    items.push({
      key: "add",
      label: "接入",
      icon: ICONS["link"],
      onClick: () => {
        setMenuOpen(false);
        onAddItem();
      },
    });
  }
  if (canToggle) {
    items.push({
      key: "toggle",
      label: enabled ? "停用" : "启用",
      icon: enabled ? ICONS["linkoff"] : ICONS["link"],
      onClick: () => {
        setMenuOpen(false);
        onToggleEnabled(!enabled);
      },
    });
  }
  if (onEdit !== undefined) {
    items.push({
      key: "edit",
      label: "编辑",
      icon: ICONS["pencil"],
      onClick: () => {
        setMenuOpen(false);
        onEdit();
      },
    });
  }
  if (onRemove !== undefined) {
    items.push({
      key: "remove",
      label: "卸载",
      icon: ICONS["trash"],
      danger: true,
      onClick: () => {
        setMenuOpen(false);
        onRemove();
      },
    });
  }

  return (
    <div
      ref={wrapRef}
      className={styles.cardActions}
      onClick={(e) => e.stopPropagation()}
    >
      {onUse !== undefined && (
        <button
          type="button"
          className={styles.cardUse}
          title={useTitle}
          aria-label="使用"
          onClick={() => onUse()}
        >
          {ICONS["reply"]}
        </button>
      )}
      {hasMenu && (
        <button
          type="button"
          className={styles.cardMore}
          aria-label="更多操作"
          aria-expanded={menuOpen}
          onClick={(e) => {
            setAnchor(e.currentTarget);
            setMenuOpen((v) => !v);
          }}
        >
          {ICONS["more"] ?? "⋯"}
        </button>
      )}
      {menuOpen && anchor !== null && items.length > 0 && (
        <MoreMenu anchor={anchor} items={items} align="right" />
      )}
    </div>
  );
}
