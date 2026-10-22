import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import shell from "dasep-component/src/styles/layout.module.scss"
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
  onOpenLibrary,
  onOpenReflect,
  moduleNav,
  currentSessionId,
  onOpenNewSession,
  libraryActive = false,
}: {
  children: ReactNode;
  onOpenSettings: () => void;
  onOpenChat: (sessionId?: string) => void;
  onOpenExplorer: () => void;
  onOpenHome: () => void;
  onOpenMarket: () => void;
  onOpenLibrary: () => void;
  onOpenReflect: () => void;
  moduleNav: ModuleNavItem[];
  currentSessionId: string | null;
  onOpenNewSession: () => void;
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
        onOpenLibrary={onOpenLibrary}
        moduleNav={moduleNav}
        currentSessionId={currentSessionId}
        onOpenNewSession={onOpenNewSession}
        libraryActive={libraryActive}
      />
      <div className={shell.main}>
        <Topbar
          onMenu={() => setDrawerOpen(true)}
          onOpenSettings={onOpenSettings}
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
        onOpenLibrary={onOpenLibrary}
        moduleNav={moduleNav}
        currentSessionId={currentSessionId}
        onOpenNewSession={onOpenNewSession}
        libraryActive={libraryActive}
      />
    </div>
  );
}