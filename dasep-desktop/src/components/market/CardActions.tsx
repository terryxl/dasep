import { useEffect, useRef, useState } from "react";
import { ICONS } from "@dasep-ai/component";
import styles from "../../styles/market.module.scss";

/**
 * 卡片右上角 hover 操作浮层（仅已安装的技能 / 提示词渲染，连接器不参与）：
 * - 左侧「使用」图标：交接到聊天输入框（与输入 `/` 选中效果一致）；
 * - 右侧 ⋯ 菜单：停用 / 启用（与详情页 switch 同一数据源 enabled，共用 RPC）、编辑、卸载。
 * 卸载一律由父级走确认弹窗（卸载 = 删除，不可恢复）；系统内置技能不传 onEdit / onRemove
 * （菜单只显示停用/启用）。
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
  const wrapRef = useRef<HTMLDivElement>(null);

  // Esc 收起菜单（不拦截其他层）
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

  // 点击菜单外部 → 收起
  useEffect(() => {
    if (!menuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current !== null && !wrapRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [menuOpen]);

  const canToggle = enabled !== undefined && onToggleEnabled !== undefined;
  // ⋯ 按钮只要有任意菜单项（接入 / 停用·启用 / 编辑 / 卸载）就显示；未接入的连接器卡片至少含「接入」。
  const hasMenu = onAddItem !== undefined || canToggle || onEdit !== undefined || onRemove !== undefined;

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
        <div className={styles.dlMenuWrap}>
          <button
            type="button"
            className={styles.cardMore}
            aria-label="更多操作"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
          >
            {ICONS["more"] ?? "⋯"}
          </button>
          {menuOpen && (
            <div className={styles.dlMenu} role="menu">
              {onAddItem !== undefined && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onAddItem();
                  }}
                >
                  接入
                </button>
              )}
              {canToggle && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onToggleEnabled(!enabled);
                  }}
                >
                  {enabled ? "停用" : "启用"}
                </button>
              )}
              {onEdit !== undefined && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onEdit();
                  }}
                >
                  编辑
                </button>
              )}
              {onRemove !== undefined && (
                <button
                  type="button"
                  role="menuitem"
                  className={styles.dlMenuDanger}
                  onClick={() => {
                    setMenuOpen(false);
                    onRemove();
                  }}
                >
                  卸载
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
