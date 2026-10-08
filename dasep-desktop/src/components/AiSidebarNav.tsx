import { knowledgeCount } from "../../data/home";
import { ICONS } from "./icons";
import shell from "../styles/layout.module.scss";

/** 左侧菜单第一卡片：首页 / 提示词·技能·连接器 / 自动化 / 知识库；点击「首页」跳转首页 */
export default function AiSidebarNav({ onOpenHome }: { onOpenHome: () => void }) {
  return (
    <>
      <div className={`${shell.navItem} ${shell.active}`} onClick={onOpenHome}>
        {ICONS["house"]}首页
      </div>
      <div className={shell.navSep} />
      <div className={shell.aiRow}>
        提示词<span className={shell.dot} />技能<span className={shell.dot} />连接器
      </div>
      <div className={shell.navItem}>{ICONS["arrow"]}自动化</div>
      <div className={shell.navItem}>
        {ICONS["book"]}知识库<span className={shell.navBadge}>{knowledgeCount}</span>
      </div>
    </>
  );
}