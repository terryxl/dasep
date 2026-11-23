import { Suspense, lazy, useEffect, useState } from "react";
import type { ComponentType } from "react";
import { invoke } from "@tauri-apps/api/core";
import { type Workspace, getDefaultLogger } from '@dasep-ai/common';
import { createApp, registry, loadModuleBundles } from "./engine";
import { getFrontendConfig } from "@dasep-ai/component/src/chat-view/engine/frontendConfig.ts";
import type { ModuleNavItem } from "./components/moduleNav";
import Layout from "./pages/Layout";
import Home from "./pages/Home";
import Chat from "./pages/Chat";
import SchemaPreview from "./pages/schema-preview/SchemaPreview";
import WorkspaceExplorer from "./components/workspace/WorkspaceExplorer";
import SettingsPage from "./components/setting/SettingsPage";
import { Toaster, registerBusinessHost } from "@dasep-ai/component";
import { settingsMenu } from "./components/setting/settingsMenu";
import { setActiveSession } from "./store/sessionActivityStore";
// 主页面懒加载：只在切到对应页面时才加载代码 chunk。
const Market = lazy(() => import("./pages/market/Market"));
/** 审批中心（独立页面，2026-11-20）：只有顶栏点进才加载，不进首屏。 */
const ApprovalCenterPage = lazy(() => import("./pages/approvals/ApprovalCenterPage.tsx"));

const log = getDefaultLogger("dasep-ui.navigation");

// 模块插件页面：从 registry 的 workspace.load 懒加载组件渲染。
function ModuleWorkspace({ ws }: { ws: Workspace }) {
  const [Comp, setComp] = useState<ComponentType | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    ws.load?.()
      .then((m) => {
        if (alive) setComp(() => (m as { default: ComponentType }).default);
      })
      .catch((e: unknown) => {
        if (alive) setLoadErr(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
      });
    return () => {
      alive = false;
    };
  }, [ws]);
  if (loadErr) {
    return (
      <div style={{ padding: 40, textAlign: "center", color: "#e5484d", fontSize: 13, whiteSpace: "pre-wrap" }}>
        模块页面加载失败：
        {loadErr}
      </div>
    );
  }
  return Comp ? <Comp /> : <div style={{ padding: 40, textAlign: "center", color: "#9aa3b2", fontSize: 13 }}>加载中…</div>;
}

export default function App() {
  const [page, setPage] = useState<string>("home");
  // 当前打开的真实会话 id（侧栏选中的 DSH 会话；null = 新建空白会话窗口，由聊天页自行 createSession）。
  const [session, setSession] = useState<string | null>(null);
  // 设置页（2026-11-12 由弹窗改为页面跳转）：记住要定位的页签，页面由 page === "settings" 承载。
  const [settingsPage, setSettingsPage] = useState(settingsMenu[0].id);
  const [explorerOpen, setExplorerOpen] = useState(false);

  // 功能模块装配（正式生产方式）：启动时从模块产物异步加载 Bundle 并 createApp 装配，
  // 装配完成前显示全局 loading。装配失败不阻断壳（module-loader 已隔离单模块失败）。
  const [assembled, setAssembled] = useState(false);
  // 内置配置：程序启动默认进入的页面 id（dasep.modules.yml 的 builtin.startPage）。
  const [startPage, setStartPage] = useState<string | null>(null);
  useEffect(() => {
    let on = true;
    void getFrontendConfig().then((cfg) => {
      if (on) setStartPage(cfg.startPage);
    });
    return () => {
      on = false;
    };
  }, []);
  // 模块装配完成后跳启动默认页（并选中对应侧栏菜单）；装配未完成 / 目标 workspace 不存在则回落首页。
  useEffect(() => {
    if (assembled && startPage && registry.workspaces().some((w) => w.id === startPage)) {
      setPage(startPage);
    }
  }, [assembled, startPage]);
  useEffect(() => {
    let alive = true;
    void loadModuleBundles()
      .then((bundles) => {
        if (!alive) return;
        createApp(bundles);
        setAssembled(true);
      })
      .catch((error: unknown) => {
        console.error("[App] 功能模块装配失败", error);
        if (alive) setAssembled(true); // 失败也放行壳，模块区留空
      });
    return () => {
      alive = false;
    };
  }, []);

  // 会话活动状态上报：侧栏据此判断「正在执行（转圈）」与「跑完未读（绿点）」。
  // session 为 null（新建会话窗口）时清空；Chat 内部新建/fork 后由 onSessionChange 回灌真实 id。
  useEffect(() => {
    setActiveSession(session);
  }, [session]);

  // 启动收尾（首帧渲染完成后触发一次）：
  //   1. 显示主窗口并**强制前置** —— tauri.conf.json 里 visible=false，等首帧就绪再显示，
  //      消灭「WebView2 默认白底 → 主题色」的启动白闪。
  //      ⚠️ 必须由 Rust 侧做（invoke activate_main_window）：JS 的 show()+setFocus()
  //      走裸 SetForegroundWindow，会被 Windows 前台锁定静默忽略 → 窗口停在别的程序
  //      后面、任务栏第一下点击像没反应。Rust 侧会 AttachThreadInput/置顶闪现绕过。
  //   2. 淡出并移除 index.html 的静态启动屏 #boot（装配期间它一直盖在最上层，
  //      取代原来黑底「正在加载功能模块…」的过渡）。
  // Rust 侧另有 4s 兜底 show（lib.rs#setup），前端正常时它自动空操作。
  useEffect(() => {
    if (!assembled) return;
    // 纯浏览器 dev（直接访问 Vite dev server）没有注入 __TAURI_INTERNALS__，
    // invoke 会直接抛错 —— 所以先判定环境，Tauri 环境下才调用。
    const isTauri = typeof (window as any).__TAURI_INTERNALS__ !== "undefined";
    if (isTauri) {
      void invoke("activate_main_window").catch(() => { /* 非 Tauri 环境（纯浏览器 dev）忽略 */ });
    }
    const boot = document.getElementById("boot");
    if (boot) {
      boot.classList.add("boot-hide");
      window.setTimeout(() => boot.remove(), 300);
    }
  }, [assembled]);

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

  // 通用宿主桥注入：业务 / 三方模块（全域数映等）经 dasep-component `getBusinessHost()`
  // 拿 openChat + currentSessionId，实现「模块 ↔ 聊天输入框互动」（引用提问 → 回当前会话 / 新建）。
  // 会话切换时重注册（currentSessionId 读最新 session；注册幂等）。
  useEffect(() => {
    registerBusinessHost({
      rpc: {
        openChat,
        currentSessionId: () => session,
        tableQuery: async () => ({ rows: [] }), // 业务表 RPC 就绪后转发真实结果
      },
    });
  }, [session, openChat]);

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

  // 删除当前会话后回到首页：优先跳 dasep.modules.yml 的 builtin.startPage
  //（须是已注册的 workspace，否则视为无效）；未配置或无效则回落当前默认首页 "home"。
  const openHome = () => {
    if (startPage && registry.workspaces().some((w) => w.id === startPage)) {
      setPage(startPage);
    } else {
      setPage("home");
    }
  };

  const openMarket = () => setPage("market");

  /** 打开审批中心独立页面（顶栏任务中心按钮的「点击」动作；悬停只出速览弹层）。 */
  const openApprovals = () => setPage("approvals");

  // 全域数映由 dasep-business 的 biz.overview workspace 提供；跳转 = 打开该 workspace。
  const openReflect = () => setPage("biz.overview");

  // 打开设置页；page 省略 = 默认页（通用）。模型选择器「配置自定义模型」传 "model"。
  // 兜底：DOM onClick 若直接挂载本函数，会把 MouseEvent 当首个实参传进来；
  // 非字符串一律按「默认页」处理，避免菜单高亮失配。
  const openSettings = (targetPage?: unknown) => {
    const next = typeof targetPage === "string" ? targetPage : settingsMenu[0].id;
    setSettingsPage(next);
    setPage("settings");
    log.debug(`打开设置：${next}`, {
      op: "open",
      where: "App.tsx#openSettings",
      fields: { settingsPage: next },
    });
  };

  // 模块插件导航（registry.views() 的 left 菜单 → 打开关联 Workspace）
  const moduleNav: ModuleNavItem[] = registry
    .views()
    .filter((v) => v.position === "left")
    .map((v) => {
      const ws = registry.workspaces().find((w) => w.module === (v.module ?? ""));
      return { id: v.id, title: v.title, active: !!ws && page === ws.id, onClick: () => ws && setPage(ws.id) };
    });
  const moduleWs = registry.workspaces().find((w) => w.id === page);

  // 顶部业务导航：dasep-business 装配后注入 6 个 biz.* workspace，顶栏动态渲染。
  const businessNav: { id: string; caption: string; icon?: string; onClick: () => void }[] = registry
    .workspaces()
    .filter((w) => w.module === "business")
    .map((w) => ({ id: w.id, caption: w.caption, icon: w.icon, onClick: () => setPage(w.id) }));

  // 预览台：只渲染视图本体，不套 Layout（避免无关依赖，也便于单独静态化）
  if (hash === "#/schema-preview") return <SchemaPreview />;

  // 功能模块尚未装配完成：显示全局 loading（避免导航/模块区读到空 registry）。
  if (!assembled) {
    return <div style={{ height: "100vh", display: "flex", alignItems: "center", justifyContent: "center", color: "#9aa3b2", fontSize: 13 }}>正在加载功能模块…</div>;
  }

  return (
    <>
      <Layout
        onOpenSettings={openSettings}
        onOpenChat={openChat}
        onOpenExplorer={toggleExplorer}
        onOpenHome={openHome}
        onOpenMarket={openMarket}
        businessNav={businessNav}
        currentSessionId={session}
        onOpenNewSession={() => openChat()}
        moduleNav={moduleNav}
        onOpenApprovals={openApprovals}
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
            <Market onOpenChat={openChat} currentSessionId={session} />
          ) : page === "settings" ? (
            <SettingsPage initial={settingsPage} />
          ) : page === "approvals" ? (
            <ApprovalCenterPage />
          ) : moduleWs ? (
            <ModuleWorkspace ws={moduleWs} />
          ) : (
            // 首页块可跳到壳内页面（如审批块「打开审批中心 →」→ page=approvals）；
            // 只放行**当前已存在**的页面：非法 id（模块未装配 / 写错）直接忽略，不抛错。
            <Home
              onOpenSettings={openSettings}
              onOpenPage={(pageId) => {
                if (pageId === "home" || pageId === "chat" || pageId === "market" || pageId === "settings" || pageId === "approvals") {
                  setPage(pageId);
                } else if (registry.workspaces().some((w) => w.id === pageId)) {
                  setPage(pageId);
                }
              }}
            />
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
      <Toaster />
    </>
  );
}
