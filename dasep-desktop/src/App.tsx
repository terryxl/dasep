import { Suspense, lazy, useEffect, useState } from "react";
import Layout from "./pages/Layout";
import Home from "./pages/Home";
import Chat from "./pages/Chat";
import SchemaPreview from "./pages/schema-preview/SchemaPreview";
import WorkspaceExplorer from "./components/workspace/WorkspaceExplorer";
import SettingsModal from "./components/setting/SettingsModal";
import Toaster from "./components/Toaster";
import { settingsMenu } from "./components/setting/settingsMenu";
import { setActiveSession } from "./store/sessionActivityStore";
import { uiLogger } from "./services/log";

// 主页面懒加载：只在切到对应页面时才加载代码 chunk。
const Market = lazy(() => import("./pages/market/Market"));
const Automation = lazy(() => import("./pages/automation/Automation"));
const Library = lazy(() => import("./pages/library/Library"));
const Reflect = lazy(() => import("./pages/reflect/Reflect"));

const log = uiLogger("dasep-ui.navigation");

export default function App() {
  const [page, setPage] = useState<"home" | "chat" | "market" | "automation" | "library" | "reflect">("home");
  // 当前打开的真实会话 id（侧栏选中的 DSH 会话；null = 新建空白会话窗口，由聊天页自行 createSession）。
  const [session, setSession] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsPage, setSettingsPage] = useState(settingsMenu[0].id);
  const [explorerOpen, setExplorerOpen] = useState(false);

  // 会话活动状态上报：侧栏据此判断「正在执行（转圈）」与「跑完未读（绿点）」。
  // session 为 null（新建会话窗口）时清空；Chat 内部新建/fork 后由 onSessionChange 回灌真实 id。
  useEffect(() => {
    setActiveSession(session);
  }, [session]);

  // 主视图切换：进入任意页面都落日志（含从聊天离开/进入，带当前会话）。
  useEffect(() => {
    log.debug(`进入页面：${page}`, {
      op: "open",
      where: "App.tsx#page",
      fields: { page, sessionId: session },
    });
  }, [page]);

  const openChat = (sessionId?: string) => {
    setSession(sessionId ?? null);
    setPage("chat");
    log.debug(`打开聊天${sessionId ? `：会话 ${sessionId}` : "（新建会话窗口）"}`, {
      op: "open",
      where: "App.tsx#openChat",
      fields: { sessionId: sessionId ?? null },
    });
  };

  // 点侧栏「工作空间」箭头：未打开时打开浮层；仅在「不在聊天窗口」时才跳转到新的聊天窗口。
  // 已经处于聊天窗口时不跳转（保留当前会话），只展开浮层。已打开时收起浮层。
  const toggleExplorer = () => {
    if (explorerOpen) {
      setExplorerOpen(false);
      return;
    }
    if (page !== "chat") openChat();
    setExplorerOpen(true);
  };

  // 离开聊天窗口时自动收起浮层。
  useEffect(() => {
    if (page !== "chat") setExplorerOpen(false);
  }, [page]);

  // 开发预览台（声明式视图渲染层）：http://localhost:1420/#/schema-preview
  // 刻意不进产品导航，避免给正式菜单加调试入口。
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const onHash = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const openHome = () => setPage("home");

  const openMarket = () => setPage("market");

  const openAutomation = () => setPage("automation");

  const openLibrary = () => setPage("library");

  const openReflect = () => setPage("reflect");

  // 打开设置弹窗；page 省略 = 默认页（通用）。模型选择器「配置自定义模型」传 "model"。
  // 兜底：DOM onClick 若直接挂载本函数，会把 MouseEvent 当首个实参传进来；
  // 非字符串一律按「默认页」处理，避免菜单高亮失配。
  const openSettings = (targetPage?: unknown) => {
    const next = typeof targetPage === "string" ? targetPage : settingsMenu[0].id;
    setSettingsPage(next);
    setSettingsOpen(true);
    log.debug(`打开设置：${next}`, {
      op: "open",
      where: "App.tsx#openSettings",
      fields: { settingsPage: next },
    });
  };

  // 预览台：只渲染视图本体，不套 Layout（避免无关依赖，也便于单独静态化）
  if (hash === "#/schema-preview") return <SchemaPreview />;

  return (
    <>
      <Layout
        onOpenSettings={openSettings}
        onOpenChat={openChat}
        onOpenExplorer={toggleExplorer}
        onOpenHome={openHome}
        onOpenMarket={openMarket}
        onOpenAutomation={openAutomation}
        onOpenLibrary={openLibrary}
        onOpenReflect={openReflect}
        currentSessionId={session}
        onOpenNewSession={() => openChat()}
        automationActive={page === "automation"}
        libraryActive={page === "library"}
      >
        <Suspense fallback={<div style={{ padding: 40, textAlign: "center", color: "#9aa3b2", fontSize: 13 }}>加载中…</div>}>
          {page === "chat" ? (
            <Chat
              sessionId={session}
              onOpenSettings={openSettings}
              onSessionChange={setSession}
              onOpenReflect={openReflect}
            />
          ) : page === "market" ? (
            <Market />
          ) : page === "automation" ? (
            <Automation />
          ) : page === "library" ? (
            <Library />
          ) : page === "reflect" ? (
            // 「引用提问」的落点：**优先回当前聊天窗口**（`currentChatSession` = App 记着的那个
            // 会话；`null` = 本来就是新建会话窗口）。从聊天里的「数据引用」图标跳过来的那次
            // 由 Reflect 自己用定位载荷里的来源会话覆盖（见 store/reflectLocate.ts）。
            <Reflect onOpenChat={openChat} currentChatSession={session} />
          ) : (
            <Home onOpenSettings={openSettings} />
          )}
        </Suspense>
      </Layout>
      {explorerOpen && (
        <WorkspaceExplorer
          onOpenChat={openChat}
          onClose={() => setExplorerOpen(false)}
          onOpenHome={openHome}
          currentSessionId={session}
          onOpenNewSession={() => openChat()}
        />
      )}
      {settingsOpen && (
        <SettingsModal initial={settingsPage} onClose={() => setSettingsOpen(false)} />
      )}
      <Toaster />
    </>
  );
}
