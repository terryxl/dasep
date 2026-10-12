import { brand } from "../../data/home";
import shell from "../styles/layout.module.scss";
import AiSidebarNav from "./AiSidebarNav";
import AiSidebarApprovals from "./AiSidebarApprovals";
import AiSidebarWorkspaces from "./AiSidebarWorkspaces";
import AiSidebarUser from "./AiSidebarUser";

/** 移动端抽屉（复用桌面侧栏的模块组件） */
export default function Drawer({
  show,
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
  show: boolean;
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
    <aside className={show ? `${shell.drawer} ${shell.show}` : shell.drawer}>
      <div className={shell.brand}>
        <div className={shell.brandLogo}>{brand.logo}</div>
        <div>
          <div className={shell.brandName}>{brand.name}</div>
          <div className={shell.brandSub}>{brand.dept}</div>
        </div>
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
        <div className={`${shell.navCard} ${shell.grow}`}>
          <AiSidebarWorkspaces
            onOpenChat={onOpenChat}
            onOpenExplorer={onOpenExplorer}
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