import { ICONS } from "./icons";
import shell from "../styles/layout.module.scss";
import { applyDefaultWorkspace } from "../hooks/useWorkspace";

/** 左侧菜单第一卡片：首页 / 提示词·技能·连接器 / 自动化 / 知识库；点击「首页」跳转首页 */
export default function AiSidebarNav({
  onOpenHome,
  onOpenChat,
}: {
  onOpenHome: () => void;
  onOpenChat: () => void;
}) {
  return (
    <>
      <div className={shell.navSep} />
      <div className={`${shell.navItem} ${shell.active}`} onClick={onOpenHome}>
        {ICONS["house"]}首页
        <button
          className={shell.navNewChat}
          onClick={(e) => {
            e.stopPropagation();
            // 新建会话固定使用「设置·通用」里的默认工作空间
            void applyDefaultWorkspace();
            onOpenChat();
          }}
        >
          {ICONS["plus"]}新建会话
        </button>
      </div>
      <div className={shell.aiRow}>
        {ICONS["sparkles"]}提示词
        <span className={shell.dot} />
        技能
        <span className={shell.dot} />
        业务连接
      </div>
      <div className={shell.navItem}>{ICONS["arrow"]}自动化</div>
      <div className={shell.navItem}>
        {ICONS["book"]}知识库
      </div>
    </>
  );
}