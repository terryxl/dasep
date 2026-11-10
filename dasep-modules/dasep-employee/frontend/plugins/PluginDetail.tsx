/**
 * 插件详情弹层（本模块前端持有，S28 从壳 `PluginMarketPanel` 迁入）。
 *
 * 与卡片一致的操作（启停 / 扫码连接 / 卸载）由父级卡片注入回调 —— 详情不自己发 RPC，
 * 避免两套地方各写一遍状态机。
 */
import { ICONS } from "@dasep-ai/component";
import { Overlay } from "@dasep-ai/component";
import { PLUGIN_ICONS } from "./pluginIcons";
import { isQqBotBundle, type PluginItem } from "./plugin.rpc";
import styles from "../market/market.module.scss";

const PLUGIN_BG = "linear-gradient(135deg,#10b981,#059669)";

/** 详情 props：写操作回调全部由持有它的卡片提供。 */
export interface PluginDetailProps {
  record: PluginItem;
  /** 是否有操作正在进行（禁用按钮，防连点）。 */
  busy: boolean;
  onClose: () => void;
  onToggle: () => void;
  onRemove: () => void;
  onBind: () => void;
}

export default function PluginDetail({ record, busy, onClose, onToggle, onRemove, onBind }: PluginDetailProps) {
  const enabled = record.enabled === true;
  return (
    <Overlay onBackdropClick={onClose}>
      <div className={`${styles.cdPanel} ${styles.cdPanelPlugin}`} role="dialog" aria-modal="true" aria-label={record.name}>
        <div className={styles.cdHead}>
          <span className={styles.cdDot} style={{ background: PLUGIN_BG }} />
          <span className={styles.cdTitle}>插件详情</span>
          <button className={styles.cdClose} type="button" aria-label="关闭" onClick={onClose}>
            {ICONS["x"]}
          </button>
        </div>
        <div className={styles.cdBody}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div className={`${styles.ic} ${styles.icConn}`} style={{ background: PLUGIN_BG }}>
              {PLUGIN_ICONS["puzzle"]}
            </div>
            <div>
              <div style={{ fontSize: 14, fontWeight: 600 }}>{record.name}</div>
              <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 2 }}>
                {record.version !== undefined && record.version !== "" ? `v${record.version} · ` : ""}
                {record.installed === true ? "已安装" : "安装包自带"}
              </div>
            </div>
          </div>

          <p className={styles.modalHint} style={{ marginTop: 12, lineHeight: 1.6 }}>
            {record.description ?? record.persona ?? "（无描述）"}
          </p>

          {record.error !== undefined && (
            <p className={styles.cdError}>
              {record.error.code}
              {record.error.diagnostic !== undefined ? ` — ${record.error.diagnostic}` : ""}
            </p>
          )}

          <div style={{ display: "flex", gap: 10, marginTop: 18, flexWrap: "wrap", justifyContent: "center" }}>
            <button type="button" className={styles.gbtn} disabled={busy} onClick={onToggle}>
              {busy ? "处理中…" : enabled ? "停用" : "启用"}
            </button>
            {isQqBotBundle(record.name) && record.installed === true && (
              <button type="button" className={styles.gbtn} onClick={onBind}>
                扫码连接
              </button>
            )}
            {record.removable === true && (
              <button
                type="button"
                className={styles.gbtn}
                disabled={busy}
                style={{ color: "var(--danger,#ff6b6b)", borderColor: "var(--danger,#ff6b6b)" }}
                onClick={onRemove}
              >
                卸载
              </button>
            )}
          </div>
        </div>
      </div>
    </Overlay>
  );
}
