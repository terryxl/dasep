import { ICONS, applyDefaultWorkspace } from '@dasep-ai/component'
import shell from "@dasep-ai/component/src/styles/layout.module.scss"
import { useEffect, useState } from "react";
import type { ModuleNavItem } from "./moduleNav";
import { getFrontendConfig } from "../engine/frontendConfig";

/** 左侧菜单第一卡片：首页 / 新建任务 / 提示词·技能·连接器 / 【模块插件菜单】；
 * 模块菜单项来自 registry.views()（App 构建 moduleNav），点击打开关联模块页面。 */
export default function AiSidebarNav({
  onOpenHome,
  onOpenChat,
  onOpenMarket,
  moduleNav,
}: {
  onOpenHome: () => void;
  onOpenChat: () => void;
  onOpenMarket: () => void;
  moduleNav: ModuleNavItem[];
}) {
  /** 新建任务：固定使用「设置·通用」里的默认工作空间，再跳新建会话页。 */
  const newTask = () => {
    void applyDefaultWorkspace();
    onOpenChat();
  };

  /** 本组件入口自声明的 name（供 dasep.modules.yml 的 builtin.excludes 配置引用）。 */
  const ENTRY_HOME = "left-home";
  const ENTRY_MARKET = "left-market";

  /** 内置菜单排除项（层次一：dasep.modules.yml 的 builtin.excludes，排除则不显示）。
   *  - left-home：首页行（点击行为由 App 按 builtin.startPage 决定）
   *  - left-market：「提示词·技能·业务连接」入口 */
  const [excludes, setExcludes] = useState<readonly string[]>([]);
  useEffect(() => {
    let on = true;
    void getFrontendConfig().then((cfg) => {
      if (on) setExcludes(cfg.excludes);
    });
    return () => {
      on = false;
    };
  }, []);

  /** 模块菜单图标：按标题给常用业务模块配语义化图标，其余回落通用箭头。 */
  const moduleIcon = (title: string) => {
    if (title.includes("自动化")) return ICONS["db"];
    if (title.includes("资料库")) return ICONS["book"];
    return ICONS["arrow"];
  };

  return (
    <>
      <div className={shell.navSep} />
      {/* 首页：点击行为由 App 按 builtin.startPage 决定（可配成跳某 workspace）。 */}
      {!excludes.includes(ENTRY_HOME) && (
        <div
          className={moduleNav.some((m) => m.active) ? shell.navItem : `${shell.navItem} ${shell.active}`}
          onClick={onOpenHome}
        >
          {ICONS["house"]}首页
        </div>
      )}
      {/* 新建任务：原「首页」行右侧的「新建会话」胶囊改成一个独立导航行（2026-10-16）。
          语义未变：默认工作空间 + 新建会话窗口。 */}
      <div className={shell.navItem} onClick={newTask}>
        {ICONS["plus"]}新建任务
      </div>
      {!excludes.includes(ENTRY_MARKET) && (
        <div className={shell.aiRow} onClick={onOpenMarket}>
          {ICONS["sparkles"]}提示词
          <span className={shell.dot} />
          技能
          <span className={shell.dot} />
          业务连接
        </div>
      )}
      {/* 模块插件菜单（registry.views() 的 left 项） */}
      {moduleNav.map((m) => (
        <div
          key={m.id}
          className={m.active ? `${shell.navItem} ${shell.active}` : shell.navItem}
          onClick={m.onClick}
        >
          {moduleIcon(m.title)}
          {m.title}
        </div>
      ))}
    </>
  );
}
