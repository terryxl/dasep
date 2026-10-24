import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { pendingApprovals } from "../../data/home";
import { useTaskCenter } from "../store/taskCenterStore.ts";
import { ICONS, IconMenu } from "@dasep-ai/component"
import shell from "@dasep-ai/component/src/styles/layout.module.scss"
import { getFrontendConfig } from "../engine/frontendConfig";

/** 任务中心弹层：点开才加载（弹层 + 面板都不进首屏 chunk）。 */
const TaskCenterPopover = lazy(() => import("./TaskCenterPopover.tsx"));

/** 顶部导航（居中分段胶囊）：业务页签，由 dasep-business 装配后经 registry 注入
 *  （App 计算 businessNav = registry.workspaces() 的 biz.* workspace）。 */
function TopbarNav({ businessNav }: { businessNav: { id: string; caption: string; icon?: string; onClick: () => void }[] }) {
  const [active, setActive] = useState("");
  return (
    <div className={shell.tbCenter}>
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
  onOpenSettings: () => void;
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
    <div className={shell.tbRight}>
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
    </div>
  );
}

/** 顶栏：菜单按钮 + 品牌 + 主导航 + 右侧状态 */
export default function Topbar({
  onMenu,
  onOpenSettings,
  businessNav,
  onOpenChat,
}: {
  onMenu: () => void;
  onOpenSettings: () => void;
  businessNav: { id: string; caption: string; icon?: string; onClick: () => void }[];
  onOpenChat: (sessionId: string) => void;
}) {
  return (
    <header className={shell.topbar}>
      <button className={shell.menuBtn} aria-label="菜单" onClick={onMenu}>
        <IconMenu />
      </button>
      <TopbarNav businessNav={businessNav} />
      <TopbarStatus onOpenSettings={onOpenSettings} onOpenChat={onOpenChat} />
    </header>
  );
}
