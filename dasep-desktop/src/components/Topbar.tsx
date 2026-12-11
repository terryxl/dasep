import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useTaskCenter } from "../store/taskCenterStore.ts";
import { ICONS, IconMenu, shell } from "@dasep-ai/component";
import { getFrontendConfig } from "@dasep-ai/component/src/chat-view/engine/frontendConfig.ts";

/** 任务中心弹层：点开才加载（弹层 + 面板都不进首屏 chunk）。 */
const TaskCenterPopover = lazy(() => import("./TaskCenterPopover.tsx"));

// 顶部右侧「任务中心」入口：2026-11-20 重新打开。
// 为什么必须开：它是**业务审核单的唯一人工入口**（弹层里的「业务审批（等待审核）」分区，
// TaskCenterPanel#approvalTickets → approval/ticket-list → 通过/驳回 → ticket/respond）。
// 10-27 按需求隐藏后，闸门判定 approve 建出的单（单号 AP-…）在界面上无处裁决，
// 业务表写操作（删除/修改）看起来"提交成功但永远不生效"。组件与轮询逻辑一直是完整的，
// 只是这一个开关挡着；恢复 = 置 true（无其他改动）。
const SHOW_TASK_CENTER = true;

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
 *  （App 计算 businessNav = registry.workspaces() 的 biz.* workspace）。
 *  2026-12-11：业务系统入口已挪到左侧菜单，businessNav 恒空 → 整个胶囊容器不再渲染，
 *  避免顶部留一块空的拖拽区；保留组件与 prop 链，将来要给别的业务页恢复页签时填回即可。 */
function TopbarNav({ businessNav }: { businessNav: { id: string; caption: string; icon?: string; onClick: () => void }[] }) {
  const [active, setActive] = useState("");
  if (businessNav.length === 0) return null;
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
 * 任务中心入口（★ 常驻订阅点，务必独立成组件）。
 *
 * 「任务中心」2026-10-15 加在待审批胶囊左侧：图标青色描边，徽标数字是正在执行的
 *   任务数（running + stopping）；点击弹 TaskCenterPopover。
 *
 * ★ **为什么拆成独立子组件、且只在 SHOW_TASK_CENTER 为真时渲染**：`useTaskCenter()`
 *   一调用就订阅 `taskCenterStore`，而该 store 的 3s 轮询是「有订阅者才开」
 *   （taskCenterStore#syncPolling）。曾经这个 hook 写在 TopbarStatus 顶层、**与
 *   SHOW_TASK_CENTER 无关地永远调用**，于是「入口隐藏了、轮询却永不停」——
 *   `dasep-task/list` / `approval/pending` / `approval/ticket-list` 三个请求 3s 一拍。
 *   把订阅收敛到本子组件、由 SHOW_TASK_CENTER 决定它是否挂载：隐藏即卸载 ⇒ 无订阅者
 *   ⇒ 轮询自动停。逻辑与组件全部保留，后续将 SHOW_TASK_CENTER 置 true 即恢复入口。
 *
 * ★ 2026-10-27：按需求移除「待审批」红胶囊与「设置」齿轮（设置入口统一到顶栏左侧
 *   菜单 MENU_ITEMS）；「任务中心」暂不显示（SHOW_TASK_CENTER=false），逻辑与组件保留。
 *
 * ★ 2026-11-20 交互改造（用户原话「不要弹出，鼠标放上可以那么显示，但是点击应该用页面打开」）：
 *   - **悬停** → 出速览弹层（`TaskCenterPopover`，只读一览：运行中 / 待审单数）；
 *   - **点击** → 进独立的「审批中心」页面（`page === 'approvals'`），不再切弹层。
 *   悬停用「进入开 / 离开排期 200ms 关」而不是 `onMouseLeave` 立刻关：鼠标从按钮滑到弹层里
 *   有一段空隙，立刻关会让人永远点不到弹层里的东西；两侧 pointerenter 都取消排期。
 *   键盘可达性：焦点进入按钮（Tab）也开速览，Esc / 失焦排期关闭，点击仍走页面。
 */
function TaskCenterEntry({
  onOpenChat,
  onOpenApprovals,
}: {
  onOpenChat: (sessionId: string) => void;
  onOpenApprovals: () => void;
}) {
  const [taskOpen, setTaskOpen] = useState(false);
  const taskBtnRef = useRef<HTMLButtonElement>(null);
  /** 关闭排期定时器（按钮/弹层两侧共用；进入任一侧即取消）。 */
  const closeTimer = useRef<number | null>(null);
  const snap = useTaskCenter();

  /** 取消关闭排期（鼠标进入按钮或弹层时调用）。 */
  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  /** 排期关闭：留 200ms 给鼠标跨过按钮与弹层之间的空隙。 */
  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setTaskOpen(false);
    }, 200);
  }, [cancelClose]);

  // 卸载时清掉定时器，避免对着已卸组件的 setState。
  useEffect(() => () => cancelClose(), [cancelClose]);

  /** 正在执行的任务数：running（在跑）+ stopping（已请求停止、尚未落终态）。 */
  const runningCount = useMemo(
    () => snap.jobs.filter((j) => j.status === "running" || j.status === "stopping").length,
    [snap.jobs],
  );
  /** 待审业务单据数（徽标上让「有单要批」一眼可见，不用悬停才发现）。 */
  const pendingTickets = snap.approvalTickets.length;
  const taskTip =
    pendingTickets > 0
      ? `审批中心 · ${pendingTickets} 张待审单（点击打开页面）`
      : runningCount > 0
        ? `任务中心 · 正在执行 ${runningCount}（点击打开审批中心）`
        : "审批中心（点击打开页面，悬停看速览）";

  return (
    <>
      <button
        ref={taskBtnRef}
        type="button"
        className={runningCount > 0 ? `${shell.iconBtn} ${shell.tc} ${shell.busy}` : `${shell.iconBtn} ${shell.tc}`}
        aria-label={taskTip}
        title={taskTip}
        aria-haspopup="dialog"
        aria-expanded={taskOpen}
        onPointerEnter={() => {
          cancelClose();
          setTaskOpen(true);
        }}
        onPointerLeave={scheduleClose}
        onFocus={() => {
          cancelClose();
          setTaskOpen(true);
        }}
        onBlur={scheduleClose}
        onClick={() => {
          // ★ 点击 = 进页面（不切弹层）。先收弹层，避免它悬在新页面上。
          cancelClose();
          setTaskOpen(false);
          onOpenApprovals();
        }}
      >
        {ICONS["filecheck"]}
        {pendingTickets > 0 ? (
          <span className={shell.dot}>{pendingTickets}</span>
        ) : runningCount > 0 ? (
          <span className={shell.dot}>{runningCount}</span>
        ) : null}
      </button>
      {taskOpen ? (
        <Suspense fallback={null}>
          <TaskCenterPopover
            anchorRef={taskBtnRef}
            onClose={() => setTaskOpen(false)}
            onOpenChat={onOpenChat}
            onOpenApprovals={onOpenApprovals}
            onPointerEnter={cancelClose}
            onPointerLeave={scheduleClose}
          />
        </Suspense>
      ) : null}
    </>
  );
}

function TopbarStatus({
  onOpenChat,
  onOpenApprovals,
}: {
  onOpenChat: (sessionId: string) => void;
  onOpenApprovals: () => void;
}) {
  /** 本组件入口自声明的 name（供 dasep.modules.yml 的 builtin.excludes 配置引用）。 */
  const ENTRY_TASK_CENTER = "top-task-center";

  /** 右上角内置项排除（层次一：dasep.modules.yml 的 builtin.excludes）。 */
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

  return (
    <div className={shell.tbRight} data-tauri-drag-region>
      {/* 任务中心：SHOW_TASK_CENTER=false 时不渲染 TaskCenterEntry ⇒ 不订阅 store ⇒ 轮询停。
          逻辑与组件保留；2026-11-20 已置 true（业务审核单只有这一个入口）。
          悬停出速览弹层，点击进独立的「审批中心」页面。 */}
      {SHOW_TASK_CENTER && !excludes.includes(ENTRY_TASK_CENTER) ? (
        <TaskCenterEntry onOpenChat={onOpenChat} onOpenApprovals={onOpenApprovals} />
      ) : null}
      {/* 无边框壳的窗口控制（浏览器 dev 下不渲染）。 */}
      <WindowControls />
    </div>
  );
}

/** 顶栏左侧系统菜单（无边框壳：顶栏即标题栏）。「先显示两个」，后续往数组里加即可；
 *  onOpenSettings 省参 = 默认页；传 "about" = 设置·关于（settingsMenu 既有页签）。
 *  「工作空间」单独一个按钮：动作与左侧栏「工作空间」箭头完全一致（onOpenExplorer）。 */
const MENU_ITEMS: { id: string; label: string; settingsPage?: string }[] = [
  { id: "settings", label: "设置" },
  // { id: "about", label: "关于", settingsPage: "about" },
];

/** 顶栏：系统菜单（左）+ 菜单按钮 + 主导航 + 右侧状态 + 窗口控制。
 *  data-tauri-drag-region（裸值）：点在元素自身空白处拖动窗口，按钮点击自动放行；
 *  双击空白 = 最大化/还原（tauri drag.js 内置）。 */
export default function Topbar({
  onMenu,
  onToggleSidebar,
  onOpenSettings,
  onOpenExplorer,
  businessNav,
  onOpenChat,
  onOpenApprovals,
}: {
  onMenu: () => void;
  /** 折叠/展开左侧栏（Layout 持有状态，Sidebar 以 data-collapsed 隐藏）。 */
  onToggleSidebar: () => void;
  onOpenSettings: (targetPage?: string) => void;
  /** 打开工作空间搜索页（与左侧栏「工作空间」箭头同一个动作）。 */
  onOpenExplorer: () => void;
  businessNav: { id: string; caption: string; icon?: string; onClick: () => void }[];
  onOpenChat: (sessionId: string) => void;
  /** 打开「审批中心」独立页面（顶栏任务中心按钮的点击动作）。 */
  onOpenApprovals: () => void;
}) {
  return (
    <header className={shell.topbar} data-tauri-drag-region>
      <nav className={shell.menuRow} aria-label="系统菜单">
        {/* 面板图标（参考 VS Code 侧栏开关）：收起/展开左侧菜单。 */}
        <button
          type="button"
          className={shell.menuIconBtn}
          aria-label="折叠/展开侧栏"
          title="折叠/展开侧栏"
          onClick={onToggleSidebar}
        >
          <svg viewBox="0 0 16 16" fill="none">
            <rect x="2.75" y="3.25" width="10.5" height="9.5" rx="1.75" stroke="currentColor" strokeWidth="1.3" />
            <path d="M6.5 3.5v9" stroke="currentColor" strokeWidth="1.3" />
          </svg>
        </button>
        {/* 工作空间：与左侧栏「工作空间」箭头同一动作，打开工作空间搜索页。 */}
        <button
          type="button"
          className={shell.menuItem}
          onClick={onOpenExplorer}
          title="工作空间"
          aria-label="工作空间"
          data-ws-trigger
        >
          工作空间
        </button>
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
      <TopbarStatus onOpenChat={onOpenChat} onOpenApprovals={onOpenApprovals} />
    </header>
  );
}
