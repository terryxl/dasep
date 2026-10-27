import { brand } from "../../data/home";
import { shell } from "@dasep-ai/component"
import CloudStatus from "./CloudStatus";
import AiSidebarNav from "./AiSidebarNav";
import AiSidebarPinned from "./AiSidebarPinned";
import AiSidebarWorkspaces from "./AiSidebarWorkspaces";
import AiSidebarUser from "./AiSidebarUser";
import type { ModuleNavItem } from "./moduleNav";

/** 桌面侧栏（≥1080px 显示） */
export default function Sidebar({
  onOpenSettings,
  onOpenChat,
  onOpenExplorer,
  onOpenHome,
  onOpenMarket,
  moduleNav,
  currentSessionId,
  onOpenNewSession,
}: {
  onOpenSettings: () => void;
  onOpenChat: (sessionId?: string) => void;
  onOpenExplorer: () => void;
  onOpenHome: () => void;
  onOpenMarket: () => void;
  moduleNav: ModuleNavItem[];
  currentSessionId: string | null;
  onOpenNewSession: () => void;
}) {
  return (
    <aside className={shell.sidebar}>
      {/* 无边框壳：品牌行也是标题栏一部分。"deep" = 行内任意处按住都拖窗口
          （行内无按钮；CloudStatus 是纯展示 div，见 drag.js 的 clickable 判定），
          侧栏顶部与右侧顶栏连成整条拖动区。 */}
      <div className={shell.brand} data-tauri-drag-region="deep">
        <div className={shell.brandLogo}>{brand.logo}</div>
        <div className={shell.brandInfo}>
          <div className={shell.brandName}>{brand.name}</div>
          <div className={shell.brandSub}>{brand.dept}</div>
        </div>
        {/* 云端连接状态：同行右端（原在顶栏右侧，见 CloudStatus 文件头）。 */}
        <CloudStatus />
      </div>
      <nav className={shell.nav}>
        <div className={shell.navCard}>
          <AiSidebarNav
            onOpenHome={onOpenHome}
            onOpenChat={onOpenChat}
            onOpenMarket={onOpenMarket}
            moduleNav={moduleNav}
          />
        </div>
        {/* 置顶任务（2026-10-16 顶掉原「业务审批」卡片：审批待办走顶栏 + 首页审批中心，
            侧栏不再重复一份；置顶任务从「工作空间」卡片里挪到这里，见 AiSidebarPinned）。 */}
        <div className={shell.navCard}>
          <AiSidebarPinned
            onOpenChat={onOpenChat}
            onOpenHome={onOpenHome}
            currentSessionId={currentSessionId}
            onOpenNewSession={onOpenNewSession}
          />
        </div>
        {/* 任务中心 2026-10-15 从侧栏摘掉：入口统一到顶栏那颗按钮（弹层见
            components/TaskCenterPopover.tsx）—— 侧栏不再有第二份折叠卡片。 */}
        <div className={`${shell.navCard} ${shell.grow}`}>
          <AiSidebarWorkspaces
            onOpenChat={onOpenChat}
            onOpenExplorer={onOpenExplorer}
            onOpenHome={onOpenHome}
            currentSessionId={currentSessionId}
            onOpenNewSession={onOpenNewSession}
          />
        </div>
      </nav>
      <div className={shell.sideFoot}>
        <AiSidebarUser onOpenSettings={onOpenSettings} />
      </div>
    </aside>
  );
}
