import { useEffect, useState } from "react";
import type { ComponentType } from "react";
import Overlay from "../Overlay";
import { ICONS } from "../icons";
import SettingsNav from "./SettingsNav";
import { settingsMenu } from "./settingsMenu";
import GeneralSettings from "../../pages/setting/GeneralSettings";
import ModelSettings from "../../pages/setting/ModelSettings";
import PromptSettings from "../../pages/setting/PromptSettings";
import SkillSettings from "../../pages/setting/SkillSettings";
import ConnectorSettings from "../../pages/setting/ConnectorSettings";
import ApprovalSettings from "../../pages/setting/ApprovalSettings";
import KnowledgeSettings from "../../pages/setting/KnowledgeSettings";
import PreferenceSettings from "../../pages/setting/PreferenceSettings";
import AboutSettings from "../../pages/setting/AboutSettings";
import ParameterSettings from "../../pages/setting/ParameterSettings";
import ManageCenter from "../../pages/manage/ManageCenter";
import styles from "../../styles/settings-modal.module.scss";

/**
 * SettingsModal —— 设置弹窗。
 *
 * 底层复用公共 `Overlay` 蒙层（同聊天窗口「工作空间 / 创建新项目」），
 * 由左下 / 右上两个齿轮按钮触发。关闭只有三条路：右上 ✕、Esc、（遮罩不关）。
 * 左侧菜单（SettingsNav）切换右侧页面；每项对应 pages/setting（管理中心在 pages/manage）。
 */

/** 菜单 id → 右侧页面组件。 */
const PAGES: Record<string, ComponentType> = {
  general: GeneralSettings,
  model: ModelSettings,
  prompt: PromptSettings,
  skill: SkillSettings,
  connector: ConnectorSettings,
  approval: ApprovalSettings,
  knowledge: KnowledgeSettings,
  preference: PreferenceSettings,
  params: ParameterSettings,
  manage: ManageCenter,
  about: AboutSettings,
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

  const Page = PAGES[active] ?? GeneralSettings;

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
            <Page />
          </main>
        </div>
      </div>
    </Overlay>
  );
}
