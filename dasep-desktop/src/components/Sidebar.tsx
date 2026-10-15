import { brand } from "../../data/home";
import shell from "../styles/layout.module.scss";
import CloudStatus from "./CloudStatus";
import AiSidebarNav from "./AiSidebarNav";
import AiSidebarApprovals from "./AiSidebarApprovals";
import AiSidebarTasks from "./AiSidebarTasks";
import AiSidebarWorkspaces from "./AiSidebarWorkspaces";
import AiSidebarUser from "./AiSidebarUser";

/** 桌面侧栏（≥1080px 显示） */
export default function Sidebar({
  onOpenSettings,
  onOpenChat,
  onOpenExplorer,
  onOpenHome,
  onOpenMarket,
  onOpenAutomation,
  onOpenLibrary,
  currentSessionId,
  onOpenNewSession,
  automationActive = false,
  libraryActive = false,
}: {
  onOpenSettings: () => void;
  onOpenChat: (sessionId?: string) => void;
  onOpenExplorer: () => void;
  onOpenHome: () => void;
  onOpenMarket: () => void;
  onOpenAutomation: () => void;
  onOpenLibrary: () => void;
  currentSessionId: string | null;
  onOpenNewSession: () => void;
  automationActive?: boolean;
  libraryActive?: boolean;
}) {
  return (
    <aside className={shell.sidebar}>
      <div className={shell.brand}>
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
            onOpenAutomation={onOpenAutomation}
            onOpenLibrary={onOpenLibrary}
            automationActive={automationActive}
            libraryActive={libraryActive}
          />
        </div>
        <div className={`${shell.navCard} ${shell.apprCard}`}>
          <AiSidebarApprovals />
        </div>
        {/* 任务中心（T3）：全局后台任务台账 / 等待审批 / 孤儿任务，默认折叠。 */}
        <div className={shell.navCard}>
          <AiSidebarTasks onOpenChat={onOpenChat} />
        </div>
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