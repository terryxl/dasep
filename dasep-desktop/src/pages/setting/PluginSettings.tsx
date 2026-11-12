/**
 * 设置 · 插件配置
 *
 * 一级菜单「插件配置」→ 右侧竖列二级 tab：每个 tab = 一个已安装插件贡献的
 * `settings.section`（DSH 官方 web 插件契约），内容区直接渲染插件自己的设置页组件。
 *
 * 动态性：tab 列表每次进入页面 / 点刷新 / 收到 `dasep:market-refresh` 时，
 * 都由 host 桥按 profile manifest 重新枚举当前已安装启用的 bundle：
 *   · 装了新插件 → 下次打开自动多一个 tab；
 *   · 卸载插件 → 不再枚举到它，tab 消失，同时 dispose 掉它的样式/推送/注册项。
 * 壳侧不维护任何插件白名单。
 *
 * 插件源码由 pluginClientRuntime.ts 的最小兼容层执行；单个插件渲染失败有错误边界兜住，
 * 不会把整个设置弹窗带崩。DSH 主题别名（--dsw-alias-*）在 styles.body 上映射到壳令牌。
 */
import {
  Component,
  createElement,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ICONS } from "@dasep-ai/component";
import SettingsHeader from "../../components/setting/SettingsHeader";
import param from "../../styles/param-settings.module.scss";
import styles from "../../styles/plugin-settings.module.scss";
import {
  activatePluginSettings,
  loadPluginClientBundles,
  type PluginSettingsSnapshot,
} from "./pluginClientRuntime";

export const name = "setting-plugins";

/** 第三方插件组件的错误边界：切 tab / 刷新时按 key 重置。 */
class PluginBoundary extends Component<
  { children: ReactNode },
  { error: string | null }
> {
  state: { error: string | null } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: string } {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  render() {
    if (this.state.error !== null) {
      return <div className={styles.error}>插件设置页渲染失败：{this.state.error}</div>;
    }
    return this.props.children;
  }
}

export default function PluginSettings() {
  const [snapshot, setSnapshot] = useState<PluginSettingsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeKey, setActiveKey] = useState("");
  /** 每次刷新 +1，强制重建插件组件树，避免残留上一个运行时的状态。 */
  const [generation, setGeneration] = useState(0);
  const snapshotRef = useRef<PluginSettingsSnapshot | null>(null);
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    // 先卸载旧运行时（含插件注入的 <style>、SSE、slot 注册）。
    snapshotRef.current?.dispose();
    snapshotRef.current = null;
    setLoading(true);
    setError(null);
    setSnapshot(null);
    setGeneration((n) => n + 1);
    try {
      const bundles = await loadPluginClientBundles();
      if (!alive.current) return;
      const next = activatePluginSettings(bundles);
      if (!alive.current) {
        next.dispose();
        return;
      }
      snapshotRef.current = next;
      setSnapshot(next);
      setActiveKey((cur) =>
        next.sections.some((s) => s.key === cur) ? cur : (next.sections[0]?.key ?? ""),
      );
      setLoading(false);
      // 插件把 settingsScope.getSnapshot().writable 用于禁用可写控件，而它来自异步的
      // settings/describe：等这次 describe 落地后重挂一次组件树，控件才会真正可用。
      void next.settingsReady.then(() => {
        if (alive.current && snapshotRef.current === next) setGeneration((n) => n + 1);
      });
    } catch (e) {
      if (!alive.current) return;
      setError(e instanceof Error ? e.message : String(e));
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void refresh();
    // 插件市场安装 / 卸载后会广播这个事件；立即重新枚举，tab 同步增减。
    const onMarketRefresh = () => void refresh();
    window.addEventListener("dasep:market-refresh", onMarketRefresh);
    return () => {
      alive.current = false;
      window.removeEventListener("dasep:market-refresh", onMarketRefresh);
      snapshotRef.current?.dispose();
      snapshotRef.current = null;
    };
  }, [refresh]);

  const sections = snapshot?.sections ?? [];
  const active = sections.find((s) => s.key === activeKey) ?? sections[0];

  return (
    <>
      <SettingsHeader
        title={active ? `插件配置 · ${active.label}` : "插件配置"}
        subtitle={
          active
            ? `${active.pluginName}${active.pluginVersion ? ` · v${active.pluginVersion}` : ""}`
            : "已安装插件的设置页 · 安装 / 卸载后自动同步"
        }
        action={
          <button
            type="button"
            className={styles.refreshBtn}
            disabled={loading}
            onClick={() => void refresh()}
          >
            {ICONS["refresh"]}
            刷新
          </button>
        }
      />
      <div className={param.root}>
        <nav className={param.subNav}>
          {sections.map((s) => (
            <button
              key={s.key}
              type="button"
              className={active?.key === s.key ? `${param.subItem} ${param.subOn}` : param.subItem}
              onClick={() => setActiveKey(s.key)}
              title={`${s.pluginName} · ${s.sectionId}`}
            >
              {s.label}
              {sections.filter((x) => x.pluginName === s.pluginName).length > 1 && (
                <span className={styles.badge}>{s.sectionId}</span>
              )}
            </button>
          ))}
          {!loading && !error && sections.length === 0 && (
            <div className={styles.state}>暂无插件设置页</div>
          )}
        </nav>

        {/* 当前插件名 / 包名版本 / 刷新已提到页面顶栏（SettingsHeader），
            内容区直接从状态或插件自己的设置页开始，不重复一块标题。 */}
        {/* paneFlush：滚动容器 padding-top 归零，插件自带的 sticky 导航条才能真正
            贴到内容区最上沿并盖住下面滚上来的内容（见 plugin-settings.module.scss）。 */}
        <div className={`${param.pane} ${styles.paneFlush}`}>
          {error !== null && (
            <div className={styles.error}>
              {error}
              {"\n"}若刚更新过插件服务（host/dasep-plugins.ts），需要重启 DSH（pnpm dev:all）后再点「刷新」。
            </div>
          )}
          {loading && <div className={styles.state}>正在加载插件设置页…</div>}
          {!loading && error === null && !active && (
            <div className={styles.state}>
              尚未发现带设置页的插件。可在「市场 → 插件」安装；卸载插件后，这里的入口会同步移除。
              {snapshot !== null && snapshot.bundles.length > 0 && (
                <div>
                  当前已安装：{snapshot.bundles.map((b) => b.name).join("、")}
                  （未提供网页设置页，或没有注册 settings.section）
                </div>
              )}
            </div>
          )}
          {!loading && error === null && active && (
            <div className={styles.body}>
              <div className={`${styles.host} dasep-plugin-host`}>
                <PluginBoundary key={`${active.key}:${generation}`}>
                  {createElement(active.Component, active.props)}
                </PluginBoundary>
              </div>
            </div>
          )}
          {snapshot !== null && snapshot.warnings.length > 0 && (
            <div className={styles.warnings}>
              <b>部分插件未加载：</b>
              <br />
              {snapshot.warnings.join("；")}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
