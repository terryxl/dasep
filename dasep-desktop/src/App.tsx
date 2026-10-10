import { useState } from "react";
import Layout from "./pages/Layout";
import Home from "./pages/Home";
import Chat from "./pages/Chat";
import Market from "./pages/market/Market";
import Automation from "./pages/automation/Automation";
import Library from "./pages/library/Library";
import SettingsModal from "./components/setting/SettingsModal";
import { settingsMenu } from "./components/setting/settingsMenu";

export default function App() {
  const [page, setPage] = useState<"home" | "chat" | "market" | "automation" | "library">("home");
  const [session, setSession] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsPage, setSettingsPage] = useState(settingsMenu[0].id);

  const openChat = (title?: string) => {
    setSession(title ?? null);
    setPage("chat");
  };

  const openHome = () => setPage("home");

  const openMarket = () => setPage("market");

  const openAutomation = () => setPage("automation");

  const openLibrary = () => setPage("library");

  // 打开设置弹窗；page 省略 = 默认页（通用）。模型选择器「配置自定义模型」传 "model"。
  // 兜底：DOM onClick 若直接挂载本函数，会把 MouseEvent 当首个实参传进来；
  // 非字符串一律按「默认页」处理，避免菜单高亮失配。
  const openSettings = (targetPage?: unknown) => {
    setSettingsPage(typeof targetPage === "string" ? targetPage : settingsMenu[0].id);
    setSettingsOpen(true);
  };

  return (
    <>
      <Layout
        onOpenSettings={openSettings}
        onOpenChat={openChat}
        onOpenHome={openHome}
        onOpenMarket={openMarket}
        onOpenAutomation={openAutomation}
        onOpenLibrary={openLibrary}
        automationActive={page === "automation"}
        libraryActive={page === "library"}
      >
        {page === "chat" ? (
          <Chat session={session} onOpenSettings={openSettings} />
        ) : page === "market" ? (
          <Market />
        ) : page === "automation" ? (
          <Automation />
        ) : page === "library" ? (
          <Library />
        ) : (
          <Home onOpenSettings={openSettings} />
        )}
      </Layout>
      {settingsOpen && (
        <SettingsModal initial={settingsPage} onClose={() => setSettingsOpen(false)} />
      )}
    </>
  );
}
