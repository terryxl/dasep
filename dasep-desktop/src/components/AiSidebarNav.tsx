import { ICONS } from "./icons";
import shell from "../styles/layout.module.scss";
import { applyDefaultWorkspace } from "../hooks/useWorkspace";

/** 左侧菜单第一卡片：首页 / 新建任务 / 提示词·技能·连接器 / 自动化 / 资料库；点击「首页」跳转首页，
 * 「新建任务」在默认工作空间下开一个新会话（原「首页」行右侧的「新建会话」胶囊移到这里），
 * 「提示词 · 技能 · 业务连接」跳转应用市场页面，「自动化」跳转自动化页面，「资料库」跳转资料库页面。 */
export default function AiSidebarNav({
  onOpenHome,
  onOpenChat,
  onOpenMarket,
  onOpenAutomation,
  onOpenLibrary,
  automationActive = false,
  libraryActive = false,
}: {
  onOpenHome: () => void;
  onOpenChat: () => void;
  onOpenMarket: () => void;
  onOpenAutomation: () => void;
  onOpenLibrary: () => void;
  /** 当前是否停在自动化页面（用于菜单高亮，与其他菜单互斥）。 */
  automationActive?: boolean;
  /** 当前是否停在资料库页面（用于菜单高亮，与其他菜单互斥）。 */
  libraryActive?: boolean;
}) {
  /** 新建任务：固定使用「设置·通用」里的默认工作空间，再跳新建会话页。 */
  const newTask = () => {
    void applyDefaultWorkspace();
    onOpenChat();
  };

  return (
    <>
      <div className={shell.navSep} />
      <div className={automationActive ? shell.navItem : `${shell.navItem} ${shell.active}`} onClick={onOpenHome}>
        {ICONS["house"]}首页
      </div>
      {/* 新建任务：原「首页」行右侧的「新建会话」胶囊改成一个独立导航行（2026-10-16）。
          语义未变：默认工作空间 + 新建会话窗口。 */}
      <div className={shell.navItem} onClick={newTask}>
        {ICONS["plus"]}新建任务
      </div>
      <div className={shell.aiRow} onClick={onOpenMarket}>
        {ICONS["sparkles"]}提示词
        <span className={shell.dot} />
        技能
        <span className={shell.dot} />
        业务连接
      </div>
      <div
        className={automationActive ? `${shell.navItem} ${shell.active}` : shell.navItem}
        onClick={onOpenAutomation}
      >
        {ICONS["arrow"]}自动化
      </div>
      <div
        className={libraryActive ? `${shell.navItem} ${shell.active}` : shell.navItem}
        onClick={onOpenLibrary}
      >
        {ICONS["book"]}资料库
      </div>
    </>
  );
}
