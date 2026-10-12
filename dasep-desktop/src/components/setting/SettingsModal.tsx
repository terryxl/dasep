import { Suspense, lazy, useEffect, useState } from "react";
import type { ComponentType } from "react";
import Overlay from "../Overlay";
import { ICONS } from "../icons";
import SettingsNav from "./SettingsNav";
import { settingsMenu } from "./settingsMenu";
import styles from "../../styles/settings-modal.module.scss";

/**
 * SettingsModal —— 设置弹窗。
 *
 * 底层复用公共 `Overlay` 蒙层（同聊天窗口「工作空间 / 创建新项目」），
 * 由左下 / 右上两个齿轮按钮触发。关闭只有三条路：右上 ✕、Esc、（遮罩不关）。
 * 左侧菜单（SettingsNav）切换右侧页面；每项对应 pages/setting（管理中心在 pages/manage）。
 *
 * 性能：所有页面组件用 React.lazy 动态导入，切到哪个 tab 才加载哪个页面的代码，
 * 首屏不打包全部设置页。
 */

/** 菜单 id → 懒加载页面组件。 */
const PAGES: Record<string, ComponentType> = {
  general: lazy(() => import("../../pages/setting/GeneralSettings")),
  model: lazy(() => import("../../pages/setting/ModelSettings")),
  prompt: lazy(() => import("../../pages/setting/PromptSettings")),
  skill: lazy(() => import("../../pages/setting/SkillSettings")),
  connector: lazy(() => import("../../pages/setting/ConnectorSettings")),
  approval: lazy(() => import("../../pages/setting/ApprovalSettings")),
  knowledge: lazy(() => import("../../pages/setting/KnowledgeSettings")),
  preference: lazy(() => import("../../pages/setting/PreferenceSettings")),
  params: lazy(() => import("../../pages/setting/ParameterSettings")),
  manage: lazy(() => import("../../pages/manage/ManageCenter")),
  about: lazy(() => import("../../pages/setting/AboutSettings")),
};

export default function SettingsModal({
  onClose,
  initial,
}: {
  onClose: () => void;
  /** 初始定位的菜单页 id（settingsMenu 路由键，如 "model"）；缺省 = 第一项（通用）。 */
  initial?: string;
}) {
  // initial 必须是 PAGES 里存在的菜单键；任何非法值（含误传的 DOM 事件）都回落到第一项。
  const [active, setActive] = useState(
    initial && initial in PAGES ? initial : settingsMenu[0].id,
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const Page = PAGES[active] ?? PAGES.general;

  return (
    <Overlay>
      <div className={styles.win} role="dialog" aria-label="设置">
        <div className={styles.winHead}>
          <div>
            <div className={styles.winTitle}>设置</div>
            <div className={styles.winSub}>DASEP 数字AI智能执行中枢 · 财务一部</div>
          </div>
          <button className={styles.winClose} aria-label="关闭" onClick={onClose}>
            {ICONS["close"]}
          </button>
        </div>
        <div className={styles.winBody}>
          <SettingsNav active={active} onSelect={setActive} />
          <main className={styles.winMain}>
            <Suspense fallback={<div className={styles.pageLoading}>加载中…</div>}>
              <Page />
            </Suspense>
          </main>
        </div>
      </div>
    </Overlay>
  );
}
