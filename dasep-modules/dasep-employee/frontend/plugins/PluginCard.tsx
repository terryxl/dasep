/**
 * 插件市场卡片（本模块前端持有，S28 从壳 `market/plugins/PluginMarketPanel` 迁入）。
 *
 * - 「安装插件」入口：列表首位是 {@link PLUGIN_INSTALL_ENTRY_ID}，本组件认出来后渲染成虚线加号卡；
 * - 普通插件卡：头（图标 + 名 + 版本/安装态）、描述、报错诊断、底部启用 chip + 启停按钮；
 * - 右上角 ⋯ 菜单：卸载（可卸载时）+ QQ 扫码连接（qqbot bundle 专有）。
 *
 * 所有写操作都调本模块后端：启停 `plugin/setEnabled`、卸载 `plugin/remove`
 * （后者由后端自己 exec `pnpm remove`，见 backend/plugin-market-rpc.ts 文件头）。
 */
import { useEffect, useState } from "react";
import { ICONS, MoreMenu, toast, type MoreMenuItem } from "@dasep-ai/component";
import type { MarketCardContributionProps } from "@dasep-ai/common";
import { PLUGIN_ICONS } from "./pluginIcons";
import {
  isInstallEntry,
  isQqBotBundle,
  requestMarketRefresh,
  setPluginEnabled,
  type PluginItem,
} from "./plugin.rpc";
import PluginDetail from "./PluginDetail";
import PluginInstallDialog from "./PluginInstallDialog";
import QqBotBindDialog from "./QqBotBindDialog";
import PluginRemoveConfirm from "./PluginRemoveConfirm";
import styles from "../market/market.module.scss";

const PLUGIN_BG = "linear-gradient(135deg,#10b981,#059669)";

export default function PluginCard({ item }: MarketCardContributionProps) {
  const record = item as PluginItem;
  const [busy, setBusy] = useState(false);
  /** ⋯ 菜单锚点（= 被点的 ⋯ 按钮；null = 未打开）。 */
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [bindOpen, setBindOpen] = useState(false);
  const [installOpen, setInstallOpen] = useState(false);

  // ⋯ 菜单打开后：点菜单/锚点之外任意处、或按 Esc 关闭（MoreMenu 只负责定位渲染）。
  // 监听冒泡 click（不是 capture pointerdown）——后者在按钮 onClick 之前触发，会把
  // "第一次点开"的那一下当成外点吞掉，变成要点两次才能开。
  useEffect(() => {
    if (menuAnchor === null) return;
    const anchor = menuAnchor;
    const onDoc = (e: MouseEvent): void => {
      const t = e.target as Node;
      if (anchor.contains(t)) return;
      if (t instanceof Element && t.closest("[data-more-menu]")) return;
      setMenuAnchor(null);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setMenuAnchor(null);
    };
    document.addEventListener("click", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("click", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuAnchor]);

  const toggleEnabled = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await setPluginEnabled(record.name, !(record.enabled === true));
      if (r.error !== undefined) {
        toast(`操作失败：${r.error.code}${r.error.diagnostic !== undefined ? ` — ${r.error.diagnostic}` : ""}`);
      } else if (r.application === "restart-required") {
        toast(`已${record.enabled === true ? "停用" : "启用"}「${record.name}」，需重启 DSH 生效`);
      } else {
        toast(`已${record.enabled === true ? "停用" : "启用"}「${record.name}」`);
      }
      requestMarketRefresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // 「安装插件」入口卡（列表首位，后端返回的哨兵条目）。
  if (isInstallEntry(item.id)) {
    return (
      <>
        <div
          className={styles.card}
          style={{
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            border: "1px dashed var(--line-hi)",
          }}
          onClick={() => setInstallOpen(true)}
        >
          <span style={{ color: "var(--text-3)", display: "inline-flex" }}>{PLUGIN_ICONS["plus"]}</span>
          <span style={{ fontSize: 13, fontWeight: 600, color: "var(--text-2)" }}>安装插件</span>
        </div>
        {installOpen && <PluginInstallDialog onClose={() => setInstallOpen(false)} />}
      </>
    );
  }

  const removable = record.removable === true;
  const enabled = record.enabled === true;

  return (
    <>
      <div className={styles.card} onClick={() => setDetailOpen(true)}>
        <div className={styles.hd}>
          <div className={`${styles.ic} ${styles.icConn}`} style={{ background: PLUGIN_BG }}>
            {PLUGIN_ICONS["puzzle"]}
          </div>
          <div className={styles.hdMain}>
            <div className={styles.name}>{record.name}</div>
            <div className={styles.meta}>
              {record.version !== undefined && record.version !== "" ? `v${record.version} · ` : ""}
              {record.installed === true ? "已安装" : "安装包自带"}
            </div>
          </div>
        </div>
        {removable && (
          <div className={styles.cardActions} onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className={styles.cardMore}
              aria-label="更多操作"
              aria-expanded={menuAnchor !== null}
              onClick={(e) => {
                e.stopPropagation();
                const el = e.currentTarget;
                setMenuAnchor((prev) => (prev === el ? null : el));
              }}
            >
              {ICONS["more"] ?? "⋯"}
            </button>
          </div>
        )}
        <div className={styles.ds}>{record.description ?? record.persona ?? "（无描述）"}</div>
        {record.error !== undefined && (
          <div>
            <span className={`${styles.st} ${styles.stFail}`}>
              {record.error.code}
              {record.error.diagnostic !== undefined ? ` — ${record.error.diagnostic}` : ""}
            </span>
          </div>
        )}
        <div className={styles.ft}>
          {enabled ? (
            <span className={`${styles.st} ${styles.stOk}`}>已启用</span>
          ) : (
            <span className={`${styles.st} ${styles.stOff}`}>已停用</span>
          )}
          <button
            type="button"
            className={enabled ? `${styles.btn} ${styles.btnInstalled}` : styles.btn}
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              void toggleEnabled();
            }}
          >
            {busy ? "处理中…" : enabled ? "停用" : "启用"}
          </button>
        </div>
      </div>

      {menuAnchor !== null && (
        <MoreMenu
          anchor={menuAnchor}
          align="right"
          items={
            [
              // qqbot 额外有「扫码连接」；其余插件只有「卸载」。
              ...(isQqBotBundle(record.name)
                ? [
                    {
                      key: "bind",
                      label: "扫码连接",
                      icon: ICONS["link"],
                      onClick: () => {
                        setMenuAnchor(null);
                        setBindOpen(true);
                      },
                    },
                  ]
                : []),
              {
                key: "remove",
                label: "卸载",
                icon: ICONS["trash"],
                danger: true,
                onClick: () => {
                  setMenuAnchor(null);
                  setRemoveOpen(true);
                },
              },
            ] as MoreMenuItem[]
          }
        />
      )}

      {removeOpen && <PluginRemoveConfirm name={record.name} onClose={() => setRemoveOpen(false)} />}
      {bindOpen && <QqBotBindDialog onClose={() => setBindOpen(false)} />}
      {detailOpen && (
        <PluginDetail
          record={record}
          busy={busy}
          onClose={() => setDetailOpen(false)}
          onToggle={() => void toggleEnabled()}
          onRemove={() => {
            setDetailOpen(false);
            setRemoveOpen(true);
          }}
          onBind={() => {
            setDetailOpen(false);
            setBindOpen(true);
          }}
        />
      )}
    </>
  );
}
