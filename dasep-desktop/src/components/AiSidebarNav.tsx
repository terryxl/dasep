import { ICONS } from "dasep-component"
import shell from "dasep-component/src/styles/layout.module.scss"
import { applyDefaultWorkspace } from "dasep-component"
import type { ModuleNavItem } from "./moduleNav";

/** 左侧菜单第一卡片：首页 / 新建任务 / 提示词·技能·连接器 / 【模块插件菜单】 / 资料库；
 * 模块菜单项来自 registry.views()（App 构建 moduleNav），点击打开关联模块页面。 */
export default function AiSidebarNav({
  onOpenHome,
  onOpenChat,
  onOpenMarket,
  onOpenLibrary,
  moduleNav,
  libraryActive = false,
}: {
  onOpenHome: () => void;
  onOpenChat: () => void;
  onOpenMarket: () => void;
  onOpenLibrary: () => void;
  moduleNav: ModuleNavItem[];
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
      {/* 首页高亮：不在任何模块页面时默认高亮（与其它菜单互斥）。 */}
      <div
        className={moduleNav.some((m) => m.active) ? shell.navItem : `${shell.navItem} ${shell.active}`}
        onClick={onOpenHome}
      >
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
      {/* 模块插件菜单（registry.views() 的 left 项） */}
      {moduleNav.map((m) => (
        <div
          key={m.id}
          className={m.active ? `${shell.navItem} ${shell.active}` : shell.navItem}
          onClick={m.onClick}
        >
          {ICONS["arrow"]}
          {m.title}
        </div>
      ))}
      <div
        className={libraryActive ? `${shell.navItem} ${shell.active}` : shell.navItem}
        onClick={onOpenLibrary}
      >
        {ICONS["book"]}资料库
      </div>
    </>
  );
}
