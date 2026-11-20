import { useEffect, useState, ReactNode } from "react";

import { shell } from "@dasep-ai/component"
import Sidebar from "../components/Sidebar";
import Topbar from "../components/Topbar";
import Drawer from "../components/Drawer";
import MobileTabbar from "../components/MobileTabbar";
import type { ModuleNavItem } from "../components/moduleNav";

/** 公共布局：左侧侧栏 + 上面顶栏 + 移动端抽屉/底栏固定不变，只有右侧工作区（children）随页面切换 */
export default function Layout({
  children,
  onOpenSettings,
  onOpenChat,
  onOpenExplorer,
  onOpenHome,
  onOpenMarket,
  businessNav,
  moduleNav,
  currentSessionId,
  onOpenNewSession,
  onOpenApprovals,
}: {
  children: ReactNode;
  onOpenSettings: (targetPage?: string) => void;
  onOpenChat: (sessionId?: string) => void;
  onOpenExplorer: () => void;
  onOpenHome: () => void;
  onOpenMarket: () => void;
  businessNav: { id: string; caption: string; onClick: () => void }[];
  moduleNav: ModuleNavItem[];
  currentSessionId: string | null;
  onOpenNewSession: () => void;
  /** 打开「审批中心」独立页面（顶栏任务中心按钮点击）。 */
  onOpenApprovals: () => void;
}) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  // 顶栏面板按钮：折叠/展开左侧栏（桌面 ≥1080px 的 .sidebar）。
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  // 全局 Esc：关闭抽屉
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className={shell.layout}>
      <Sidebar
        onOpenChat={onOpenChat}
        onOpenHome={onOpenHome}
        onOpenMarket={onOpenMarket}
        moduleNav={moduleNav}
        currentSessionId={currentSessionId}
        onOpenNewSession={onOpenNewSession}
        collapsed={sidebarCollapsed}
      />
      <div className={shell.main}>
        <Topbar
          onMenu={() => setDrawerOpen(true)}
          onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
          onOpenSettings={onOpenSettings}
          onOpenExplorer={onOpenExplorer}
          businessNav={businessNav}
          onOpenChat={onOpenChat}
          onOpenApprovals={onOpenApprovals}
        />
        {children}
      </div>
      <MobileTabbar onOpenHome={onOpenHome} />
      {drawerOpen && <div className={`${shell.mask} ${shell.show}`} onClick={() => setDrawerOpen(false)} />}
      <Drawer
        show={drawerOpen}
        onOpenChat={onOpenChat}
        onOpenHome={onOpenHome}
        onOpenMarket={onOpenMarket}
        moduleNav={moduleNav}
        currentSessionId={currentSessionId}
        onOpenNewSession={onOpenNewSession}
      />
    </div>
  );
}
