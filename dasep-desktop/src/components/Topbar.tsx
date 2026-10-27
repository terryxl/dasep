import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { pendingApprovals } from "../../data/home";
import { useTaskCenter } from "../store/taskCenterStore.ts";
import { ICONS, IconMenu } from "@dasep-ai/component"
import { shell } from "@dasep-ai/component"
import { getFrontendConfig } from "../engine/frontendConfig";

/** 任务中心弹层：点开才加载（弹层 + 面板都不进首屏 chunk）。 */
const TaskCenterPopover = lazy(() => import("./TaskCenterPopover.tsx"));

// ───────────────── 窗口控制（无边框壳的最小化 / 最大化 / 关闭） ─────────────────
// 壳已 decorations:false（tauri.conf.json），原生标题条没了，这三个按钮就是唯一出口；
// 纯浏览器 dev（无 __TAURI_INTERNALS__）下整组不渲染，getCurrentWindow() 不可调。
function WindowControls() {
  const [hasShell, setHasShell] = useState(false);
  const [maxed, setMaxed] = useState(false);

  useEffect(() => {
    if (typeof (window as any).__TAURI_INTERNALS__ === "undefined") return;
    setHasShell(true);
    const win = getCurrentWindow();
    let alive = true;
    let unlisten: (() => void) | null = null;
    const sync = () => {
      void win.isMaximized().then((v) => { if (alive) setMaxed(v); }).catch(() => { /* 查询失败保持原状 */ });
    };
    sync();
    void win.onResized(() => sync())
      .then((f) => { if (alive) unlisten = f; else f(); })
      .catch(() => { /* 监听失败只影响图标切换，不影响功能 */ });
    return () => { alive = false; unlisten?.(); };
  }, []);

  if (!hasShell) return null;
  return (
    <div className={shell.winControls}>
      <button type="button" className={shell.winBtn} aria-label="最小化" title="最小化" onClick={() => void getCurrentWindow().minimize()}>
        <svg viewBox="0 0 16 16" fill="none"><path d="M3.5 8h9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
      </button>
      <button
        type="button"
        className={shell.winBtn}
        aria-label={maxed ? "还原" : "最大化"}
        title={maxed ? "还原" : "最大化"}
        onClick={() => void getCurrentWindow().toggleMaximize()}
      >
        {maxed ? (
          <svg viewBox="0 0 16 16" fill="none">
            <rect x="2.75" y="5.25" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
            <path d="M5.5 5V4.25A1.5 1.5 0 0 1 7 2.75h5A1.25 1.25 0 0 1 13.25 4v5a1.5 1.5 0 0 1-1.5 1.5H11" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
        ) : (
          <svg viewBox="0 0 16 16" fill="none"><rect x="3.75" y="3.75" width="8.5" height="8.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" /></svg>
        )}
      </button>
      <button type="button" className={`${shell.winBtn} ${shell.winBtnClose}`} aria-label="关闭" title="关闭" onClick={() => void getCurrentWindow().close()}>
        <svg viewBox="0 0 16 16" fill="none"><path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
      </button>
    </div>
  );
}

/** 顶部导航（居中分段胶囊）：业务页签，由 dasep-business 装配后经 registry 注入
 *  （App 计算 businessNav = registry.workspaces() 的 biz.* workspace）。 */
function TopbarNav({ businessNav }: { businessNav: { id: string; caption: string; icon?: string; onClick: () => void }[] }) {
  const [active, setActive] = useState("");
  return (
    <div className={shell.tbCenter} data-tauri-drag-region>
      <nav className={shell.tbTabs}>
        {businessNav.map((item) => (
          <div
            key={item.id}
            className={active === item.id ? `${shell.tbTab} ${shell.on}` : shell.tbTab}
            onClick={() => {
              setActive(item.id);
              item.onClick();
            }}
          >
            {item.icon ? ICONS[item.icon] : null}
            <span>{item.caption}</span>
          </div>
        ))}
      </nav>
    </div>
  );
}

/**
 * 顶部右侧：任务中心 / 待审批3 / 设置。
 *
 * 「任务中心」2026-10-15 加在待审批胶囊**左侧**：图标青色描边（在灰底顶栏里一眼可见），
 * 徽标数字是**正在执行的任务数**（running + stopping）—— 不含等待审批，那是右边红胶囊的语义。
 * 计数直接取 `store/taskCenterStore`（侧栏卡片已在订阅、共用同一个 3s 轮询，不额外加开销）。
 * 点击弹 `TaskCenterPopover`；Sidebar 折叠卡片与移动端抽屉里都没有的入口，这里补上。
 *
 * ★ 「云端管控 · 已连接」2026-10-15 挪到侧栏品牌行右端（`components/CloudStatus.tsx`）——
 *   顶栏右端只留高频操作入口。
 */
function TopbarStatus({
  onOpenSettings,
  onOpenChat,
}: {
  onOpenSettings: (targetPage?: string) => void;
  onOpenChat: (sessionId: string) => void;
}) {
  const [taskOpen, setTaskOpen] = useState(false);
  const taskBtnRef = useRef<HTMLButtonElement>(null);
  const snap = useTaskCenter();

  /** 本组件入口自声明的 name（供 dasep.modules.yml 的 builtin.excludes 配置引用）。 */
  const ENTRY_TASK_CENTER = "top-task-center";
  const ENTRY_PENDING_APPROVAL = "top-pending-approval";

  /** 右上角内置项排除（层次一：dasep.modules.yml 的 builtin.excludes）。
   *  - top-task-center：任务中心
   *  - top-pending-approval：待审批 */
  const [excludes, setExcludes] = useState<readonly string[]>([]);
  useEffect(() => {
    let on = true;
    void getFrontendConfig().then((cfg) => {
      if (on) setExcludes(cfg.excludes);
    });
    return () => {
      on = false;
    };
  }, []);

  /** 正在执行的任务数：running（在跑）+ stopping（已请求停止、尚未落终态）。 */
  const runningCount = useMemo(
    () => snap.jobs.filter((j) => j.status === "running" || j.status === "stopping").length,
    [snap.jobs],
  );
  const taskTip = runningCount > 0 ? `任务中心 · 正在执行 ${runningCount}` : "任务中心";

  return (
    <div className={shell.tbRight} data-tauri-drag-region>
      {!excludes.includes(ENTRY_TASK_CENTER) ? (
        <button
          ref={taskBtnRef}
          type="button"
          className={runningCount > 0 ? `${shell.iconBtn} ${shell.tc} ${shell.busy}` : `${shell.iconBtn} ${shell.tc}`}
          aria-label={taskTip}
          title={taskTip}
          aria-haspopup="dialog"
          aria-expanded={taskOpen}
          onClick={() => setTaskOpen((v) => !v)}
        >
          {ICONS["filecheck"]}
          {runningCount > 0 ? <span className={shell.dot}>{runningCount}</span> : null}
        </button>
      ) : null}
      {taskOpen ? (
        <Suspense fallback={null}>
          <TaskCenterPopover
            anchorRef={taskBtnRef}
            onClose={() => setTaskOpen(false)}
            onOpenChat={onOpenChat}
          />
        </Suspense>
      ) : null}
      {!excludes.includes(ENTRY_PENDING_APPROVAL) && (
        <div className={`${shell.stPill} ${shell.red}`} title="待审批">
          <span className={shell.ic}>{ICONS["bell"]}</span>
          <b>{pendingApprovals}</b>
        </div>
      )}
      {/* 同 AiSidebarUser：显式空参调用，避免 MouseEvent 被当作 page 实参。 */}
      <button className={shell.iconBtn} aria-label="设置" onClick={() => onOpenSettings()}>
        {ICONS["gear"]}
      </button>
      {/* 无边框壳的窗口控制（浏览器 dev 下不渲染）。 */}
      <WindowControls />
    </div>
  );
}

/** 顶栏左侧系统菜单（无边框壳：顶栏即标题栏）。「先显示两个」，后续往数组里加即可；
 *  onOpenSettings 省参 = 默认页；传 "about" = 设置·关于（settingsMenu 既有页签）。 */
const MENU_ITEMS: { id: string; label: string; settingsPage?: string }[] = [
  { id: "settings", label: "设置" },
  { id: "about", label: "关于", settingsPage: "about" },
];

/** 顶栏：系统菜单（左）+ 菜单按钮 + 主导航 + 右侧状态 + 窗口控制。
 *  data-tauri-drag-region（裸值）：点在元素自身空白处拖动窗口，按钮点击自动放行；
 *  双击空白 = 最大化/还原（tauri drag.js 内置）。 */
export default function Topbar({
  onMenu,
  onOpenSettings,
  businessNav,
  onOpenChat,
}: {
  onMenu: () => void;
  onOpenSettings: (targetPage?: string) => void;
  businessNav: { id: string; caption: string; icon?: string; onClick: () => void }[];
  onOpenChat: (sessionId: string) => void;
}) {
  return (
    <header className={shell.topbar} data-tauri-drag-region>
      <nav className={shell.menuRow} aria-label="系统菜单">
        {MENU_ITEMS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={shell.menuItem}
            onClick={() => onOpenSettings(item.settingsPage)}
          >
            {item.label}
          </button>
        ))}
      </nav>
      <button className={shell.menuBtn} aria-label="菜单" onClick={onMenu}>
        <IconMenu />
      </button>
      <TopbarNav businessNav={businessNav} />
      <TopbarStatus onOpenSettings={onOpenSettings} onOpenChat={onOpenChat} />
    </header>
  );
}
