import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import shell from "../styles/layout.module.scss";
import Sidebar from "../components/Sidebar";
import Topbar from "../components/Topbar";
import Drawer from "../components/Drawer";
import MobileTabbar from "../components/MobileTabbar";

/** 公共布局：左侧侧栏 + 上面顶栏 + 移动端抽屉/底栏固定不变，只有右侧工作区（children）随页面切换 */
export default function Layout({
  children,
  onOpenSettings,
  onOpenChat,
  onOpenExplorer,
  onOpenHome,
  onOpenMarket,
  onOpenAutomation,
  onOpenLibrary,
  onOpenReflect,
  currentSessionId,
  onOpenNewSession,
  automationActive = false,
  libraryActive = false,
}: {
  children: ReactNode;
  onOpenSettings: () => void;
  onOpenChat: (sessionId?: string) => void;
  onOpenExplorer: () => void;
  onOpenHome: () => void;
  onOpenMarket: () => void;
  onOpenAutomation: () => void;
  onOpenLibrary: () => void;
  onOpenReflect: () => void;
  currentSessionId: string | null;
  onOpenNewSession: () => void;
  automationActive?: boolean;
  libraryActive?: boolean;
}) {
  const [drawerOpen, setDrawerOpen] = useState(false);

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
        onOpenSettings={onOpenSettings}
        onOpenChat={onOpenChat}
        onOpenExplorer={onOpenExplorer}
        onOpenHome={onOpenHome}
        onOpenMarket={onOpenMarket}
        onOpenAutomation={onOpenAutomation}
        onOpenLibrary={onOpenLibrary}
        currentSessionId={currentSessionId}
        onOpenNewSession={onOpenNewSession}
        automationActive={automationActive}
        libraryActive={libraryActive}
      />
      <div className={shell.main}>
        <Topbar
          onMenu={() => setDrawerOpen(true)}
          onOpenSettings={onOpenSettings}
          onOpenHome={onOpenHome}
          onOpenReflect={onOpenReflect}
          onOpenChat={onOpenChat}
        />
        {children}
      </div>
      <MobileTabbar onOpenHome={onOpenHome} onOpenLibrary={onOpenLibrary} />
      {drawerOpen && <div className={`${shell.mask} ${shell.show}`} onClick={() => setDrawerOpen(false)} />}
      <Drawer
        show={drawerOpen}
        onOpenSettings={onOpenSettings}
        onOpenChat={onOpenChat}
        onOpenExplorer={onOpenExplorer}
        onOpenHome={onOpenHome}
        onOpenMarket={onOpenMarket}
        onOpenAutomation={onOpenAutomation}
        onOpenLibrary={onOpenLibrary}
        currentSessionId={currentSessionId}
        onOpenNewSession={onOpenNewSession}
        automationActive={automationActive}
        libraryActive={libraryActive}
      />
    </div>
  );
}