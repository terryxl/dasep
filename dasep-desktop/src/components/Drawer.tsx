import { useEffect, useState } from "react";
import { brand } from "../../data/home";
import shell from "../styles/layout.module.scss";
import CloudStatus from "./CloudStatus";
import AiSidebarNav from "./AiSidebarNav";
import AiSidebarPinned from "./AiSidebarPinned";
import AiSidebarWorkspaces from "./AiSidebarWorkspaces";
import AiSidebarUser from "./AiSidebarUser";

/**
 * 移动端抽屉（复用桌面侧栏的模块组件）。
 *
 * ⚠️ 性能（P2-6）：抽屉与桌面侧栏渲染的是**同一份**会话列表。若抽屉内容常驻 DOM，
 * 即便用 `translateX(-105%)` 移出视口，整份列表（滚动容器 + 每行 SessionRow）在桌面端
 * 仍是**双份挂载**（桌面根本不打开抽屉，`show` 恒为 false）。故做**懒挂载**：
 * 打开时才挂内容，关闭后再延迟 `DRAWER_EXIT_MS` 卸载 —— 等 0.25s 滑出动画走完，
 * 避免滑出过程中内容突然消失。
 */
const DRAWER_EXIT_MS = 300;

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
  // 内容挂载位：`show` 置真立即挂载；置假延迟卸载（让滑出动画先跑完）。
  const [mounted, setMounted] = useState(show);
  useEffect(() => {
    if (show) {
      setMounted(true);
      return;
    }
    const id = window.setTimeout(() => setMounted(false), DRAWER_EXIT_MS);
    return () => window.clearTimeout(id);
  }, [show]);

  return (
    <aside className={show ? `${shell.drawer} ${shell.show}` : shell.drawer}>
      {mounted && (
        <>
          <div className={shell.brand}>
            <div className={shell.brandLogo}>{brand.logo}</div>
            <div className={shell.brandInfo}>
              <div className={shell.brandName}>{brand.name}</div>
              <div className={shell.brandSub}>{brand.dept}</div>
            </div>
            {/* 与桌面侧栏同款：云端状态贴在品牌行右端。 */}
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
            {/* 置顶任务（原「业务审批」卡片位置；与桌面侧栏同一份组件与数据）。 */}
            <div className={shell.navCard}>
              <AiSidebarPinned
                onOpenChat={onOpenChat}
                onOpenHome={onOpenHome}
                currentSessionId={currentSessionId}
                onOpenNewSession={onOpenNewSession}
              />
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
        </>
      )}
    </aside>
  );
}
