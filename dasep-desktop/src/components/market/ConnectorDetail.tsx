import { useState } from "react";
import type { ConnectorInstance, ConnectorProfile } from "@dasep-ai/common";
import type { MarketItem, MarketState } from "./market.data";
import MarketDetail from "./MarketDetail";
import styles from "../../styles/market.module.scss";

/** 实例状态 badge 文案（DSH MCP 配置同步状态）。 */
function stateBadge(inst: ConnectorInstance): { text: string; cls: string } {
  switch (inst.state) {
    case "enabled":
      return { text: "启用中", cls: styles.stOk };
    case "disabled":
      return { text: "已停用", cls: styles.stWarn };
    case "failed":
      return { text: "连接失败", cls: styles.stWarn };
    default:
      return { text: "待启用", cls: styles.stCyan };
  }
}

/**
 * 连接器详情弹窗。
 *
 * 连接器 = 用户客户端直连三方（MCP server），DSH `@deepseek-ai/dsh-mcp-client` 负责运行时
 * （连接 / 发现 / 工具注册 `mcp__server__tool`），本弹窗做**管理面**：
 * - 展示 profile（类型目录）的接入方式原文（传输形态 / 预置命令 / 端点）；
 * - 展示该类型下已创建的**实例原文**（config_json 原样 <pre>，不渲染）；
 * - 「启用 / 停用」切换实例状态 → 宿主同步 cordis.patch.yml（HMR 生效）；
 * - 「删除」摘除实例（含 patch 条目），内联二次确认。
 * 底部「接入」= 打开创建表单（ConnectorCreate），允许同类型多实例。
 */
export default function ConnectorDetail({
  item,
  state,
  profile,
  instances,
  onInstall,
  onClose,
  onSetState,
  onRemove,
}: {
  item: MarketItem;
  state: MarketState;
  /** 对应 dasep_connector_profile（detail.id = `db-<code>`；找不到时兜底用 item.desc）。 */
  profile: ConnectorProfile | null;
  /** 该类型下的用户实例（dasep_connector_instance）。 */
  instances: ConnectorInstance[];
  /** 底部「接入」：打开创建表单。 */
  onInstall: (id: string) => void;
  onClose: () => void;
  onSetState: (serverName: string, state: string) => Promise<void>;
  onRemove: (serverName: string) => Promise<void>;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const act = async (serverName: string, fn: () => Promise<void>) => {
    setBusy(serverName);
    setError(null);
    try {
      await fn();
      setConfirming(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const transportText = profile?.transport === "streamable-http" ? "HTTP（streamable-http）" : "stdio（本地进程）";
  const defaultCmd = profile?.command !== undefined ? profile.command : profile?.url ?? "—";

  return (
    <MarketDetail
      item={item}
      state={state}
      onInstall={onInstall}
      onClose={onClose}
      wide
      sections={
        <>
          <section className={styles.dlSec}>
            <div className={styles.dlSecT}>接入方式（DSH MCP 原生）</div>
            <p className={styles.dlSecB}>
              传输：{transportText}
              {profile !== null && ` ｜ 预置${profile.transport === "streamable-http" ? "端点" : "命令"}：`}
              <code className={styles.dlCode}>{defaultCmd}</code>
            </p>
            <p className={styles.dlSecB}>
              连接器 = 客户端直连三方 MCP server；DSH `@deepseek-ai/dsh-mcp-client` 负责全部运行时，
              启用后自动注册工具（命名 <code className={styles.dlCode}>mcp__server__tool</code>），
              模型按需调用，无需自研连接器。
            </p>
          </section>

          <section className={styles.dlSec}>
            <div className={styles.dlSecT}>
              我的实例（{instances.length > 0 ? `${instances.length} 个` : "尚未创建"}）
            </div>
            {instances.length === 0 && (
              <p className={styles.dlSecB}>点击底部「接入」为该连接器创建第一个实例，启用后 DSH 热重载生效。</p>
            )}
            {instances.map((inst) => {
              const badge = stateBadge(inst);
              return (
                <div key={inst.serverName} className={styles.connInst}>
                  <div className={styles.connInstHead}>
                    <b>{inst.name}</b>
                    <span className={`${styles.st} ${badge.cls}`}>{badge.text}</span>
                  </div>
                  <div className={styles.connInstMeta}>
                    <code className={styles.dlCode}>mcp__{inst.serverName}__*</code>
                    <span>作用域：{inst.scope === "merchant" ? "商户" : inst.scope === "project" ? "项目" : "用户"} · {inst.source === "bundled" ? "预置" : "用户创建"}</span>
                  </div>
                  <pre className={styles.dlPre}>{JSON.stringify(inst.config, null, 2)}</pre>
                  <div className={styles.connInstActions}>
                    {inst.state !== "enabled" ? (
                      <button
                        type="button"
                        className={styles.dlInstall}
                        disabled={busy === inst.serverName}
                        onClick={() => void act(inst.serverName, () => onSetState(inst.serverName, "enabled"))}
                      >
                        {busy === inst.serverName ? "同步中…" : "启用"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={styles.connDisable}
                        disabled={busy === inst.serverName}
                        onClick={() => void act(inst.serverName, () => onSetState(inst.serverName, "disabled"))}
                      >
                        {busy === inst.serverName ? "同步中…" : "停用"}
                      </button>
                    )}
                    {confirming === inst.serverName ? (
                      <>
                        <button
                          type="button"
                          className={styles.connDanger}
                          disabled={busy === inst.serverName}
                          onClick={() => void act(inst.serverName, () => onRemove(inst.serverName))}
                        >
                          {busy === inst.serverName ? "删除中…" : "确认删除"}
                        </button>
                        <button
                          type="button"
                          className={styles.connGhost}
                          onClick={() => setConfirming(null)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className={styles.connGhost}
                        disabled={busy === inst.serverName}
                        onClick={() => setConfirming(inst.serverName)}
                      >
                        删除
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </section>

          {profile !== null && (
            <section className={styles.dlSec}>
              <div className={styles.dlSecT}>类型目录原文（dasep_connector_profile）</div>
              <pre className={styles.dlPre}>{JSON.stringify(profile, null, 2)}</pre>
            </section>
          )}

          {error !== null && <p className={styles.dlErr}>{error}</p>}
        </>
      }
    />
  );
}
