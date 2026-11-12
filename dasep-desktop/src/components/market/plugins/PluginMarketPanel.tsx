/**
 * ⚠️ **已下线（2026-11-01），壳里不要再引用**：插件市场已整条链路迁进数字员工模块
 * （`dasep-modules/dasep-employee/frontend/plugins/`，卡片走 `plugin/listMarket`、
 * 启停 `plugin/setEnabled`、卸载 `plugin/remove`）。市场页现在按 `registry.markets()`
 * 通用渲染模块 tab，「插件」只剩一个入口，本文件保留仅作对照 / 回滚参考。
 *
 * 市场第 4 tab「插件」面板（壳内置，S28）—— DS H 插件安装 / 启停 / 卸载的**管理面**。
 *
 * 数据与操作全走 DSH 内置闭环：本面板经 `dasep-plugins` 桥 RPC（host/dasep-plugins.ts）
 * 透传 DSH `ctx.pluginManager` —— listBundles / setBundleEnabled / removeBundle 的执行
 * 都在 DSH 内完成（manifest 变更 + HMR 热重载）。官方 DSH「插件」页与本面板操作同一
 * profile，结果互通。
 *
 * 懒加载：本组件由 Market.tsx 以 `React.lazy` 引入，点击「插件」tab 才加载渲染。
 * 样式复用市场页令牌（grid/card/st/ft 等，黑白灰 + 胶囊）。
 */
import {  useCallback, useEffect, useMemo, useState } from "react";
import {
  ConfirmDialog,
  ICONS,
  MoreMenu,
  Overlay,
  toast,
  type MoreMenuItem,
  createRpcClient,
} from "@dasep-ai/component";
import type { PluginBundleInfo } from "@dasep-ai/common";
import { MARKET_ICONS } from "../marketIcons";
import QqBotBindDialog from "./QqBotBindDialog";
import styles from "../../../styles/market.module.scss";

/** QQ 机器人 bundle 名含 qqbot（@tencent-connect/dsh-qqbot）：扫码绑定入口。 */
const isQqBotBundle = (name: string) => name.toLowerCase().includes("qqbot");

/** 插件 tab 面板 props：keyword 来自 Market 控制行搜索框。 */
export default function PluginMarketPanel({ keyword }: { keyword: string }) {
  const client = useMemo(() => createRpcClient(), []);
  const [bundles, setBundles] = useState<PluginBundleInfo[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [qqBindOpen, setQqBindOpen] = useState(false);
  // 任意插件卡片右上角 ⋯ 菜单（anchor = 被点的 ⋯ 按钮；bundle = 该卡片，决定菜单项）。
  const [menu, setMenu] = useState<{ anchor: HTMLElement; bundle: PluginBundleInfo } | null>(null);
  // 点卡片打开的详情弹层（展示完整描述 + 元信息 + 与卡片一致的操作）。
  const [detail, setDetail] = useState<PluginBundleInfo | null>(null);

  // ⋯ 菜单打开后：点菜单/锚点之外任意处、或按 Esc 关闭（MoreMenu 自身不做外点关闭，
  // 只负责定位渲染——不关则点别处菜单一直挂着）。
  // 与同页 CardActions / 会话行菜单一致：监听**冒泡 click**，不用 capture pointerdown——
  // 后者在按钮 onClick 之前触发，会把"第一次点开"的那一下当成外点吞掉，变成要点两次。
  useEffect(() => {
    if (!menu) return;
    const anchor = menu.anchor;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      // 点在 ⋯ 按钮本身上：交给按钮的 toggle 逻辑。
      if (anchor.contains(t)) return;
      // 点在弹出菜单内：菜单项 onClick 自己处理。
      if (t instanceof Element && t.closest("[data-more-menu]")) return;
      setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(null);
    };
    document.addEventListener("click", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("click", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const refresh = useCallback(async () => {
    try {
      const list = await client.listPluginBundles();
      setBundles(list);
      setErr(null);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      setErr(m);
      setBundles([]);
    }
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 监听「刷新市场列表」全局事件（'dasep:market-refresh'，与模块 plugin.rpc.ts 事件名对齐）：
  // 安装弹窗装完插件后发一次，本面板立即重拉 bundle 列表，新插件不用切 tab 才出现。
  useEffect(() => {
    const onMarketRefresh = () => void refresh();
    window.addEventListener("dasep:market-refresh", onMarketRefresh);
    return () => window.removeEventListener("dasep:market-refresh", onMarketRefresh);
  }, [refresh]);

  const toggleEnabled = async (b: PluginBundleInfo) => {
    if (busy !== null) return;
    setBusy(b.name);
    try {
      const r = await client.setPluginBundleEnabled(b.name, !b.enabled);
      if (r.error !== undefined) {
        toast(`操作失败：${r.error.code}${r.error.diagnostic ? ` — ${r.error.diagnostic}` : ""}`);
      } else if (r.application === "restart-required") {
        toast(`已${b.enabled ? "停用" : "启用"}「${b.name}」，需重启 DSH 生效`);
      } else {
        toast(`已${b.enabled ? "停用" : "启用"}「${b.name}」`);
      }
      await refresh();
    } catch (e2) {
      toast(e2 instanceof Error ? e2.message : String(e2));
    } finally {
      setBusy(null);
    }
  };

  const doRemove = async () => {
    if (confirmRemove === null) return;
    const name = confirmRemove;
    setConfirmRemove(null);
    setBusy(name);
    try {
      const r = await client.removePluginBundle(name);
      if (r.error !== undefined) {
        toast(`卸载失败：${r.error.code}${r.error.diagnostic ? ` — ${r.error.diagnostic}` : ""}`);
      } else if (r.application === "restart-required") {
        // 壳侧兜底卸载（DSH 拒绝 removeBundle 的插件，见 host/dasep-plugins.ts#remove）：
        // 依赖与装载行已摘掉，但当前进程还持有旧 fiber，重启才彻底消失。
        toast(`已卸载「${name}」，重启 dasep 后彻底生效`);
      } else {
        toast(`已卸载「${name}」`);
      }
      await refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const kw = keyword.trim().toLowerCase();
  const items = useMemo(
    () =>
      (bundles ?? []).filter(
        (b) =>
          kw === "" ||
          b.name.toLowerCase().includes(kw) ||
          (b.description ?? "").toLowerCase().includes(kw),
      ),
    [bundles, kw],
  );
  // qqbot 判定已内联进 ⋯ 菜单项（isQqBotBundle），无需单独 memo。

  if (err !== null) {
    return (
      <div className={styles.empty}>
        <div className={styles.emptyTitle}>插件管理暂不可用</div>
        <div className={styles.emptyDesc}>
          {err}
          <br />
          DSH 插件管理服务由官方 base bundle 提供；若持续不可用请检查 profile 装配
          （dev-all 重新 --ensure-dsh-env 后重启）。
        </div>
      </div>
    );
  }

  if (bundles === null) {
    return <div className={styles.empty}><div className={styles.emptyDesc}>正在加载插件列表…</div></div>;
  }

  return (
    <div>
      <div className={styles.grid}>
        {items.map((b) => (
          <div key={b.name} className={styles.card} onClick={() => setDetail(b)}>
            <div className={styles.hd}>
              <div className={`${styles.ic} ${styles.icConn}`} style={{ background: "linear-gradient(135deg,#10b981,#059669)" }}>
                {MARKET_ICONS["puzzle"]}
              </div>
              <div className={styles.hdMain}>
                <div className={styles.name}>{b.name}</div>
                <div className={styles.meta}>
                  {b.version !== undefined ? `v${b.version} · ` : ""}
                  {b.installed ? "已安装" : b.optional ? "安装包自带" : "未安装"}
                </div>
              </div>
            </div>
            {b.removable && (
              <div className={styles.cardActions} onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  className={styles.cardMore}
                  aria-label="更多操作"
                  aria-expanded={menu?.bundle.name === b.name}
                  onClick={(e) => {
                    e.stopPropagation();
                    const el = e.currentTarget;
                    setMenu((m) => (m?.anchor === el ? null : { anchor: el, bundle: b }));
                  }}
                >
                  {ICONS["more"] ?? "⋯"}
                </button>
              </div>
            )}
            <div className={styles.ds}>{b.description ?? "（无描述）"}</div>
            {b.error !== undefined && (
              <div>
                <span className={`${styles.st} ${styles.stFail}`}>
                  {b.error.code}
                  {b.error.diagnostic !== undefined ? ` — ${b.error.diagnostic}` : ""}
                </span>
              </div>
            )}
            <div className={styles.ft}>
              {b.enabled ? (
                <span className={`${styles.st} ${styles.stOk}`}>已启用</span>
              ) : (
                <span className={`${styles.st} ${styles.stOff}`}>已停用</span>
              )}
              {/* 卸载已统一挪到右上角 ⋯ 菜单（所有可卸载卡片共用），底部只留启用/停用。 */}
              <button
                type="button"
                className={`${styles.btn} ${b.enabled ? styles.btnInstalled : ""}`}
                disabled={busy !== null}
                onClick={(e) => {
                  e.stopPropagation();
                  void toggleEnabled(b);
                }}
              >
                {busy === b.name ? "处理中…" : b.enabled ? "停用" : "启用"}
              </button>
            </div>
          </div>
        ))}
      </div>
      {items.length === 0 && (
        <div className={styles.empty}>
          <div className={styles.emptyTitle}>{kw === "" ? "还没有插件" : "没有匹配的插件"}</div>
          <div className={styles.emptyDesc}>
            {kw === ""
              ? "点右上角「＋ 新加 → 安装插件」输入包名安装，如 @tencent-connect/dsh-qqbot"
              : "换一个关键词试试"}
          </div>
        </div>
      )}

      {confirmRemove !== null && (
        <ConfirmDialog
          title="卸载插件"
          description={`确定卸载「${confirmRemove}」？将移除该 bundle 依赖并摘除其启用配置，DSH 会热重载生效，且不可恢复。`}
          confirmText="卸载"
          danger
          onConfirm={() => void doRemove()}
          onCancel={() => setConfirmRemove(null)}
        />
      )}

      {qqBindOpen && <QqBotBindDialog onClose={() => setQqBindOpen(false)} />}

      {menu !== null && (
        <MoreMenu
          anchor={menu.anchor}
          align="right"
          items={
            [
              // qqbot 额外有「扫码连接」；其余插件只有「卸载」。
              ...(isQqBotBundle(menu.bundle.name)
                ? [
                    {
                      key: "bind",
                      label: "扫码连接",
                      icon: ICONS["link"],
                      onClick: () => {
                        setMenu(null);
                        setQqBindOpen(true);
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
                  const name = menu.bundle.name;
                  setMenu(null);
                  setConfirmRemove(name);
                },
              },
            ] as MoreMenuItem[]
          }
        />
      )}

      {/* 卡片点击详情弹层（复用绑定弹窗的 cdPanel 壳；展示完整描述 + 元信息 + 与卡片一致的操作）。 */}
      {detail && (
        <Overlay onBackdropClick={() => setDetail(null)}>
          <div className={`${styles.cdPanel} ${styles.cdPanelPlugin}`} role="dialog" aria-modal="true" aria-label={detail.name}>
            <div className={styles.cdHead}>
              <span className={styles.cdDot} style={{ background: "linear-gradient(135deg,#10b981,#059669)" }} />
              <span className={styles.cdTitle}>插件详情</span>
              <button className={styles.cdClose} type="button" aria-label="关闭" onClick={() => setDetail(null)}>
                {ICONS["x"]}
              </button>
            </div>
            <div className={styles.cdBody}>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <div className={`${styles.ic} ${styles.icConn}`} style={{ background: "linear-gradient(135deg,#10b981,#059669)" }}>
                  {MARKET_ICONS["puzzle"]}
                </div>
                <div>
                  <div style={{ fontSize: 14, fontWeight: 600 }}>{detail.name}</div>
                  <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 2 }}>
                    {detail.version !== undefined ? `v${detail.version} · ` : ""}
                    {detail.installed ? "已安装" : detail.optional ? "安装包自带" : "未安装"}
                  </div>
                </div>
              </div>

              <p className={styles.modalHint} style={{ marginTop: 12, lineHeight: 1.6 }}>
                {detail.description ?? "（无描述）"}
              </p>

              {detail.error !== undefined && (
                <p className={styles.cdError}>
                  {detail.error.code}
                  {detail.error.diagnostic !== undefined ? ` — ${detail.error.diagnostic}` : ""}
                </p>
              )}

              <div style={{ display: "flex", gap: 10, marginTop: 18, flexWrap: "wrap", justifyContent: "center" }}>
                <button
                  type="button"
                  className={styles.gbtn}
                  disabled={busy !== null}
                  onClick={() => void toggleEnabled(detail)}
                >
                  {busy === detail.name ? "处理中…" : detail.enabled ? "停用" : "启用"}
                </button>
                {isQqBotBundle(detail.name) && detail.installed && (
                  <button
                    type="button"
                    className={styles.gbtn}
                    onClick={() => {
                      setDetail(null);
                      setQqBindOpen(true);
                    }}
                  >
                    扫码连接
                  </button>
                )}
                {detail.removable && (
                  <button
                    type="button"
                    className={styles.gbtn}
                    disabled={busy !== null}
                    style={{ color: "var(--danger,#ff6b6b)", borderColor: "var(--danger,#ff6b6b)" }}
                    onClick={() => {
                      const name = detail.name;
                      setDetail(null);
                      setConfirmRemove(name);
                    }}
                  >
                    卸载
                  </button>
                )}
              </div>
            </div>
          </div>
        </Overlay>
      )}
    </div>
  );
}
