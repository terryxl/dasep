import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import type { ComponentType } from "react";
import SettingsNav from "./SettingsNav";
import { settingsMenu, type SettingMenuItem } from "./settingsMenu";
import styles from "../../styles/settings-modal.module.scss";
import { registry } from "../../engine";
import { getFrontendConfig } from "@dasep-ai/component/src/chat-view/engine/frontendConfig.ts";

/**
 * SettingsPage —— 设置页（原 SettingsModal，2026-11-12 从弹窗改为页面跳转）。
 *
 * 为什么改：弹窗要自己管「遮罩 / ✕ / Esc / 尺寸」四件事，且盖住正在看的对话；
 * 改成独立页面后由 App 的 page 路由承载（`page === "settings"`），
 * 退出靠左侧栏/顶栏导航切走，**不再提供右上角关闭按钮**，也不再监听 Esc。
 *
 * 左侧菜单（SettingsNav）切换右侧页面；每项对应 pages/setting（管理中心在 pages/manage）。
 * 插件化：除壳内置菜单外，还合并各功能模块（dasep-modules 下各模块的 frontend）通过
 * registerSetting 贡献的设置页 —— 装配后插入左侧菜单末尾，右侧懒加载其页面。
 * 性能：所有页面组件用 React.lazy 动态导入，切到哪个 tab 才加载哪个页面的代码。
 */

/** 壳内置：菜单 id → 懒加载页面组件。 */
const PAGES: Record<string, ComponentType> = {
  general: lazy(() => import("../../pages/setting/GeneralSettings")),
  model: lazy(() => import("../../pages/setting/ModelSettings")),
  prompt: lazy(() => import("../../pages/setting/PromptSettings")),
  "openapi-forge": lazy(() => import("../../pages/setting/OpenapiForgeSettings")),
  skill: lazy(() => import("../../pages/setting/SkillSettings")),
  connector: lazy(() => import("../../pages/setting/ConnectorSettings")),
  preference: lazy(() => import("../../pages/setting/PreferenceSettings")),
  memory: lazy(() => import("../../pages/setting/MemorySettings")),
  params: lazy(() => import("../../pages/setting/ParameterSettings")),
  plugins: lazy(() => import("../../pages/setting/PluginSettings")),
  manage: lazy(() => import("../../pages/manage/ManageCenter")),
  about: lazy(() => import("../../pages/setting/AboutSettings")),
};

export default function SettingsPage({
  initial,
}: {
  /** 初始定位的菜单页 id（settingsMenu 路由键，如 "model"）；缺省 = 第一项（通用）。 */
  initial?: string;
}) {
  // 内置菜单排除项（层次一：dasep.modules.yml 的 builtin.excludes，排除则该项不显示/不加载）。
  const [excludes, setExcludes] = useState<readonly string[]>([]);
  // 斜杠命令/技能排除（dasep.command.yml 的 excludes，原始名）：只影响显式绑定 `command`
  // 的设置页 —— 例如「契约生成」页与 openapi-forge 技能共用一个开关。
  const [cmdExcludes, setCmdExcludes] = useState<readonly string[]>([]);
  useEffect(() => {
    let on = true;
    void getFrontendConfig().then((cfg) => {
      if (!on) return;
      setExcludes(cfg.excludes);
      setCmdExcludes(cfg.commandsExcludes);
    });
    return () => {
      on = false;
    };
  }, []);

  // 模块插件贡献的设置页（registry 单例，App 装配后已填充）→ 合并菜单 + 页面映射。
  // 「关于」始终置底；其余内置项按自声明 name（setting-*）受 builtin.excludes 控制（可配置排除），
  // 声明了 command 的项还要再过一次 dasep.command.yml 的 excludes。
  const { menu, pages } = useMemo(() => {
    const moduleSettings = registry.settings();
    const coreItems = settingsMenu.filter(
      (m) =>
        m.id !== "about" &&
        !excludes.includes(m.name) &&
        !(m.command !== undefined && cmdExcludes.includes(m.command)),
    );
    const tailItems = settingsMenu.filter((m) => m.id === "about");
    const menuItems: SettingMenuItem[] = [
      ...coreItems,
      ...moduleSettings.map((s) => ({
        id: s.id,
        name: s.id,
        label: s.label,
        subtitle: s.subtitle ?? "",
        icon: s.icon ?? "sliders",
      })),
      ...tailItems,
    ];
    const pageMap: Record<string, ComponentType> = { ...PAGES };
    moduleSettings.forEach((s) => {
      pageMap[s.id] = lazy(() => s.load() as Promise<{ default: ComponentType }>);
    });
    return { menu: menuItems, pages: pageMap };
  }, [excludes, cmdExcludes]);

  // initial 必须是存在页面的菜单键；任何非法值（含误传的 DOM 事件）都回落到第一项。
  const [active, setActive] = useState(
    initial && initial in pages ? initial : menu[0].id,
  );

  // 再次从别处跳进来（传了不同的 targetPage）时跟随切换，避免停在旧页签。
  useEffect(() => {
    if (initial !== undefined && initial in pages) setActive(initial);
  }, [initial, pages]);

  const Page = pages[active] ?? pages.general;

  return (
    <div className={`${styles.win} ${styles.winPage}`} aria-label="设置">
      <div className={styles.winBody}>
        <SettingsNav active={active} onSelect={setActive} items={menu} />
        <main className={styles.winMain}>
          <Suspense fallback={<div className={styles.pageLoading}>加载中…</div>}>
            <Page />
          </Suspense>
        </main>
      </div>
    </div>
  );
}
