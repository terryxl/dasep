import { useEffect, useRef, useState, type ReactNode } from "react";
import { Overlay, ICONS } from '@dasep-ai/component'
import Toggle from "../setting/Toggle";
import { MARKET_ICONS } from "./marketIcons";
import { MARKET_TABS, type MarketItem, type MarketState } from "./market.data";
import styles from "../../styles/market.module.scss";

/**
 * MarketDetail —— 市场条目详情弹窗（公共蒙层 Overlay 底座）。
 *
 * 三类内容共用同一壳：头部（彩色图标 + 名称 + 元信息 + 右上「启用 switch + ⋯ 菜单 + ✕」）、
 * 信息网格、底部状态 + 安装动作；类型差异的说明正文由子组件以 `sections` 传入。
 *
 * 右上角交互（已安装项，技能/提示词）：
 * - switch：启用 / 禁用。禁用后聊天 `/` 目录不出现（记录/文件保留，可再启用）；
 * - ⋯ 菜单：关闭 / 编辑 / 卸载。系统内置技能不提供「卸载」（host 侧也拒绝）。
 * 连接器不用这套（连接器用实例启用/停用，见 ConnectorDetail）。
 */

interface Props {
  item: MarketItem;
  state: MarketState;
  /** 类型专属的说明正文（提示词 / 技能 / 连接器各自的详情）。 */
  sections: ReactNode;
  onInstall: (id: string) => void;
  onClose: () => void;
  /** 已安装项的启用状态（undefined = 不显示 switch，如连接器）。 */
  enabled?: boolean;
  onToggleEnabled?: (enabled: boolean) => void;
  /** ⋯ 菜单：编辑（打开编辑弹层）。 */
  onEdit?: () => void;
  /** ⋯ 菜单：卸载（删除；系统内置技能由调用方隐藏该项）。 */
  onRemove?: () => void;
  /** 加宽变体（连接器详情：实例配置原文长，1.5× 宽 + 固定高，内容超长内部滚动）。 */
  wide?: boolean;
}

export default function MarketDetail({
  item,
  state,
  sections,
  onInstall,
  onClose,
  enabled,
  onToggleEnabled,
  onEdit,
  onRemove,
  wide = false,
}: Props) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setMenuOpen(false);
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  // 点击 ⋯ 菜单外部 → 收起（菜单按钮自身的点击在 onClick 里已 toggle，不冲突）
  useEffect(() => {
    if (!menuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (menuRef.current !== null && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [menuOpen]);

  const isConn = item.kind === "conn";
  const installed = state === "installed";
  const tab = MARKET_TABS.find((t) => t.id === item.kind);
  const [source, version] = item.meta
    .split("·")
    .map((s) => s.trim());

  const iconClass =
    item.kind === "skill"
      ? `${styles.ic} ${styles.icSkill}`
      : item.kind === "conn"
        ? `${styles.ic} ${styles.icConn}`
        : styles.ic;

  const statusText = installed
    ? isConn
      ? "已连接"
      : "启用中"
    : state === "update"
      ? "待更新"
      : isConn
        ? "未接入"
        : "未安装";
  const actionText = installed
    ? isConn
      ? "已连接"
      : "已安装"
    : state === "update"
      ? "更新"
      : isConn
        ? "接入"
        : "安装";
  const statusClass = installed
    ? styles.stOk
    : state === "update"
      ? styles.stWarn
      : styles.stCyan;

  const showToggle = installed && enabled !== undefined && onToggleEnabled !== undefined;
  const showMenu = installed && (onEdit !== undefined || onRemove !== undefined);

  return (
    <Overlay>
      <div className={wide ? `${styles.detail} ${styles.detailConn}` : styles.detail} role="dialog" aria-modal="true" aria-label={item.name}>
        <div className={styles.dlHead}>
          <div className={iconClass}>{MARKET_ICONS[item.icon]}</div>
          <div className={styles.dlTitles}>
            <div className={styles.dlNameRow}>
              <span className={styles.dlName}>{item.name}</span>
              <span
                className={styles.dlKind}
                style={{ color: tab?.color, borderColor: tab?.color }}
              >
                {tab?.label}
              </span>
            </div>
            <div className={styles.dlMeta}>{item.meta}</div>
          </div>

          {showToggle && (
            <span className={styles.dlToggleWrap} title={enabled ? "启用中：聊天 / 中可见" : "已禁用：聊天 / 中不显示"}>
              <Toggle on={enabled} onChange={(on) => onToggleEnabled(on)} />
            </span>
          )}
          {showMenu && (
            <div ref={menuRef} className={styles.dlMenuWrap}>
              <button
                type="button"
                className={styles.dlMore}
                aria-label="更多操作"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((v) => !v)}
              >
                {ICONS["more"] ?? "⋯"}
              </button>
              {menuOpen && (
                <div className={styles.dlMenu} role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      onClose();
                    }}
                  >
                    关闭
                  </button>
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

          <button className={styles.dlClose} aria-label="关闭" onClick={onClose}>
            {ICONS["x"]}
          </button>
        </div>

        <div className={styles.dlBody}>
          <p className={styles.dlDesc}>{item.desc}</p>

          <div className={styles.dlGrid}>
            <div className={styles.dlCell}>
              <span>来源</span>
              <b>{source}</b>
            </div>
            <div className={styles.dlCell}>
              <span>版本</span>
              <b>{version || "—"}</b>
            </div>
            {/* 评分不展示（连接器）：rate 为 P0 写死的假数据，不在连接器详情露出。 */}
            {!isConn && (
              <div className={styles.dlCell}>
                <span>评分</span>
                <b className={styles.dlRate}>★ {item.rate}</b>
              </div>
            )}
            <div className={styles.dlCell}>
              <span>{isConn ? "接入" : "安装"}</span>
              <b>{item.installs} {isConn ? "次接入" : "次安装"}</b>
            </div>
          </div>

          {sections}
        </div>

        <div className={styles.dlFoot}>
          <span className={`${styles.st} ${statusClass}`}>{statusText}</span>
          <button
            type="button"
            className={installed ? `${styles.dlInstall} ${styles.dlInstalled}` : styles.dlInstall}
            onClick={() => onInstall(item.id)}
            // 连接器不受「已连接」锁定：已有实例仍可继续「接入」添加同类型新实例（多实例）
            disabled={installed && !isConn}
          >
            {actionText}
          </button>
        </div>
      </div>
    </Overlay>
  );
}
