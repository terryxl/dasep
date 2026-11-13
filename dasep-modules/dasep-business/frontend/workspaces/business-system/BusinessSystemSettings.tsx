import { Suspense, lazy, useState } from "react";
import { settingsStyles } from "@dasep-ai/component";
import styles from "./business-system.module.scss";

/**
 * 设置 · 业务系统（dasep-business 模块自带的一级设置页）。
 *
 * ★ 为什么是「一级 + 二级」而不是两个平级菜单：业务审批与契约生成都属于
 *   「业务系统」这一件事（系统 → 契约 → 可用工具 → 审批闭环），平铺两个一级项
 *   会让设置菜单里散落着同一主题的两页。这里收成一层：外层「业务系统」，
 *   页内左竖列二级导航（结构同壳的「系统管理」页）。
 *
 * ★ 与模块同生命周期：本页由 dasep-business/frontend/index.ts 经 `registerSetting`
 *   贡献；模块不注入则整页（连同 openapi-forge 的 10 个工具）一起消失。
 */

/** 二级页（懒加载：切到哪个才拉哪个页面的 chunk）。 */
const PAGES = {
  systems: lazy(() => import("./SystemAccessSettings")),
  approval: lazy(() => import("../approval/settings")),
  "openapi-forge": lazy(() => import("../forge-settings/OpenapiForgeSettings")),
} as const;

type SubId = keyof typeof PAGES;

const SUBMENU: readonly { id: SubId; label: string }[] = [
  { id: "systems", label: "系统接入" },
  { id: "approval", label: "业务审批" },
  { id: "openapi-forge", label: "契约生成" },
] as const;

export default function BusinessSystemSettings() {
  const [sub, setSub] = useState<SubId>("systems");
  const Page = PAGES[sub];

  return (
    <>
      <div className={settingsStyles.wmHead}>
        <div>
          <div className={settingsStyles.wmTitle}>业务系统</div>
          <div className={settingsStyles.wmSub}>
            业务系统 · 已接入系统、业务审批与契约生成
          </div>
        </div>
      </div>

      <div className={styles.root}>
        <nav className={styles.subNav} aria-label="业务系统子页">
          {SUBMENU.map((m) => (
            <button
              key={m.id}
              type="button"
              className={sub === m.id ? `${styles.subItem} ${styles.subOn}` : styles.subItem}
              aria-current={sub === m.id || undefined}
              onClick={() => setSub(m.id)}
            >
              {m.label}
            </button>
          ))}
        </nav>

        <div className={styles.pane}>
          <Suspense fallback={<div className={styles.paneLoading}>加载中…</div>}>
            <Page />
          </Suspense>
        </div>
      </div>
    </>
  );
}
