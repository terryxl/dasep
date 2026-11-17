import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import { settingsStyles } from "@dasep-ai/component";
import { createDshRpc } from "@dasep-ai/common";
import { onDisplaySettingsRequest, type DisplayTarget } from "./display-nav.ts";
import styles from "./business-system.module.scss";

/**
 * 设置 · 业务系统（dasep-business 模块自带的一级设置页）。
 *
 * ★ 为什么是「一级 + 二级」而不是两个平级菜单：业务审批与契约生成都属于
 *   「业务系统」这一件事（系统 → 契约 → 可用工具 → 审批闭环），平铺两个一级项
 *   会让设置菜单里散落着同一主题的两页。这里收成一层：外层「业务系统」，
 *   页内左竖列二级导航（结构同壳的「系统管理」页）。
 *
 * ★ 「业务审批」只在 **SaaS 部署**下出现：本地单机没有人工审批这回事（写操作直接执行，
 *   权限不足仍由闸门拦）。模式真源与后台闸门同一个函数（`resolveDeploymentMode`），
 *   页面不另立口径 —— 否则会出现「页面说要审批、闸门却放行」的分叉。
 *
 * ★ 与模块同生命周期：本页由 dasep-business/frontend/index.ts 经 `registerSetting`
 *   贡献；模块不注入则整页（连同 openapi-forge 的 10 个工具）一起消失。
 */

const DEPLOYMENT_RPC = "dasep-business/business/deployment";

/** 二级页（懒加载：切到哪个才拉哪个页面的 chunk）。 */
const PAGES = {
  systems: lazy(() => import("./SystemAccessSettings")),
  approval: lazy(() => import("../approval/settings")),
  "openapi-forge": lazy(() => import("../forge-settings/OpenapiForgeSettings")),
} as const;

/** 显示设置是**系统级**页（从系统接入那一行的「设置」进来），不进二级导航。 */
const DisplaySettings = lazy(() => import("./ViewLayoutSettings"));

type SubId = keyof typeof PAGES | "display";

/** 二级导航项（`saasOnly` 的项只在 SaaS 部署下渲染）。 */
const SUBMENU: readonly { id: SubId; label: string; saasOnly?: boolean }[] = [
  { id: "openapi-forge", label: "契约生成" },
  { id: "systems", label: "系统接入" },
  { id: "approval", label: "业务审批", saasOnly: true },
] as const;

export default function BusinessSystemSettings() {
  const [sub, setSub] = useState<SubId>("systems");
  // 缺省按本地处理（隐藏审批页）：RPC 未回 / 失败时宁可少显示一页，也不显示一页永远空的审批
  const [saas, setSaas] = useState(false);
  /** 显示设置当前落在哪个系统（从系统接入行的「设置」按钮跳进来）。 */
  const [displayTarget, setDisplayTarget] = useState<DisplayTarget | null>(null);

  useEffect(() => {
    let alive = true;
    void createDshRpc()
      .call<{ mode?: string }>(DEPLOYMENT_RPC)
      .then((res) => {
        if (alive) setSaas(res?.mode === "saas");
      })
      .catch(() => {
        /* 模式探测失败：保持本地口径（不显示审批页） */
      });
    return () => {
      alive = false;
    };
  }, []);

  // 系统接入那一行点「设置」→ 落到该系统的显示设置（不是独立 tab）
  useEffect(
    () =>
      onDisplaySettingsRequest((target) => {
        setDisplayTarget(target);
        setSub("display");
      }),
    [],
  );

  const menu = useMemo(() => SUBMENU.filter((m) => m.saasOnly !== true || saas), [saas]);
  const Page = sub === "display" ? null : PAGES[sub];

  return (
    <>
      <div className={settingsStyles.wmHead}>
        <div>
          <div className={settingsStyles.wmTitle}>业务系统</div>
          <div className={settingsStyles.wmSub}>
            {saas
              ? "业务系统 · 已接入系统、契约生成、显示设置与业务审批"
              : "业务系统 · 已接入系统、契约生成与显示设置（本地模式无人工审批）"}
          </div>
        </div>
      </div>

      <div className={styles.root}>
        <nav className={styles.subNav} aria-label="业务系统子页">
          {menu.map((m) => (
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
            {sub === "display" ? (
              <DisplaySettings
                systemId={displayTarget?.systemId ?? ""}
                systemName={displayTarget?.systemName}
                onBack={() => setSub("systems")}
              />
            ) : Page !== null ? (
              <Page />
            ) : null}
          </Suspense>
        </div>
      </div>
    </>
  );
}
