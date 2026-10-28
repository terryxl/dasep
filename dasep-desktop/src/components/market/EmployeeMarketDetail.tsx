import { useEffect } from "react";
import { Overlay, ICONS } from '@dasep-ai/component'
import type { MarketItemRecord } from "@dasep-ai/common";
import { employeeAvatar } from "./marketIcons";
import styles from "../../styles/market.module.scss";

/** 数字员工市场详情弹窗（S27）：模板商品 → 角色/人设/能力白名单 → 雇用（复制模板建员工）。
 *  雇用后归「数字员工」工作区管理（此处只展示雇用态，不提供停用/卸载，避免双入口语义混乱）。 */
export default function EmployeeMarketDetail({
  record,
  adopted,
  onAdopt,
  onClose,
}: {
  record: MarketItemRecord;
  adopted: boolean;
  onAdopt: (id: string) => void;
  onClose: () => void;
}) {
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

  const source = record.source === "cloud" ? "社区" : "官方";
  const caps = record.capabilityAllowlist ?? [];
  const avatar = employeeAvatar(record.name);

  return (
    <Overlay>
      <div className={styles.detail} role="dialog" aria-modal="true" aria-label={record.name}>
        <div className={styles.dlHead}>
          <div
            className={`${styles.ic} ${styles.icSkill}`}
            style={avatar.bg ? { background: avatar.bg } : undefined}
          >
            {avatar.icon}
          </div>
          <div className={styles.dlTitles}>
            <div className={styles.dlNameRow}>
              <span className={styles.dlName}>{record.name}</span>
              <span className={styles.dlKind} style={{ color: "#f59e0b", borderColor: "#f59e0b" }}>
                数字员工
              </span>
            </div>
            <div className={styles.dlMeta}>{source} · 模板{record.model !== "" ? ` · ${record.model}` : ""}</div>
          </div>
          <button className={styles.dlClose} aria-label="关闭" onClick={onClose}>
            {ICONS["x"]}
          </button>
        </div>

        <div className={styles.dlBody}>
          <p className={styles.dlDesc}>{record.description ?? record.role}</p>

          <div className={styles.dlGrid}>
            <div className={styles.dlCell}>
              <span>来源</span>
              <b>{source}</b>
            </div>
            <div className={styles.dlCell}>
              <span>模型</span>
              <b>{record.model === "" ? "跟随默认" : record.model}</b>
            </div>
            {record.adoptedCount !== undefined && record.adoptedCount > 0 && (
              <div className={styles.dlCell}>
                <span>雇用</span>
                <b>{record.adoptedCount} 次</b>
              </div>
            )}
          </div>

          {record.role !== "" && (
            <div className={styles.dlSec}>
              <div className={styles.dlSecT}>角色职责</div>
              <div className={styles.dlSecB}>{record.role}</div>
            </div>
          )}
          {record.persona !== "" && (
            <div className={styles.dlSec}>
              <div className={styles.dlSecT}>人设</div>
              <div className={styles.dlSecB}>{record.persona}</div>
            </div>
          )}
          {caps.length > 0 && (
            <div className={styles.dlSec}>
              <div className={styles.dlSecT}>能力白名单</div>
              <div className={styles.dlSecChips}>
                {caps.map((c) => (
                  <span key={c} className={styles.dlChip}>{c}</span>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className={styles.dlFoot}>
          <span className={`${styles.st} ${adopted ? styles.stOk : styles.stCyan}`}>
            {adopted ? "已雇用" : "模板"}
          </span>
          <button
            type="button"
            className={adopted ? `${styles.dlInstall} ${styles.dlInstalled}` : styles.dlInstall}
            onClick={() => onAdopt(record.id)}
            disabled={adopted}
          >
            {adopted ? "已雇用" : "雇用"}
          </button>
        </div>
      </div>
    </Overlay>
  );
}
