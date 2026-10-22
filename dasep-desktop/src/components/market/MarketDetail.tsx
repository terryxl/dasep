import { useEffect, type ReactNode } from "react";
import { Overlay } from "dasep-component"
import { ICONS } from "dasep-component"
import { MARKET_ICONS } from "./marketIcons";
import { MARKET_TABS, type MarketItem, type MarketState } from "./market.data";
import styles from "../../styles/market.module.scss";

/**
 * MarketDetail —— 市场条目详情弹窗（公共蒙层 Overlay 底座）。
 *
 * 三类内容共用同一壳：头部（彩色图标 + 名称 + 元信息 + ✕）、信息网格、
 * 底部状态 + 安装动作；类型差异的说明正文由子组件以 `sections` 传入。
 * 关闭：右上角 ✕ 或 Esc（点遮罩不关闭，与 ConfirmDialog 一致）。
 */

interface Props {
  item: MarketItem;
  state: MarketState;
  /** 类型专属的说明正文（提示词 / 技能 / 连接器各自的详情）。 */
  sections: ReactNode;
  onInstall: (id: string) => void;
  onClose: () => void;
}

export default function MarketDetail({ item, state, sections, onInstall, onClose }: Props) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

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

  return (
    <Overlay>
      <div className={styles.detail} role="dialog" aria-modal="true" aria-label={item.name}>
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
            <div className={styles.dlCell}>
              <span>评分</span>
              <b className={styles.dlRate}>★ {item.rate}</b>
            </div>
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
            disabled={installed}
          >
            {actionText}
          </button>
        </div>
      </div>
    </Overlay>
  );
}