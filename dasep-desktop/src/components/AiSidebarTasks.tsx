/**
 * AiSidebarTasks —— 侧栏「任务中心」卡片：折叠头 + **懒加载**的 TaskCenterPanel。
 *
 * 懒加载：面板组件经 `lazy(() => import("./TaskCenterPanel.tsx"))` 按需加载 ——
 * 默认折叠状态下不进首屏 chunk，用户展开时才拉（生成独立 chunk，见 vite 构建产物）。
 * 折叠头自身的状态（运行中 / 等待审批数）来自 store/taskCenterStore（有订阅者才轮询），
 * 所以折叠时仍能看到徽标数字，但没有面板渲染开销。
 */

import { Suspense, lazy, useMemo, useState } from "react";
import { useTaskCenter } from "../store/taskCenterStore.ts";
import { ICONS, IconCaret } from "./icons";
import shell from "../styles/layout.module.scss";

/** 面板按需加载（展开时才拉这个 chunk）。 */
const TaskCenterPanel = lazy(() => import("./TaskCenterPanel.tsx"));

export default function AiSidebarTasks({ onOpenChat }: { onOpenChat: (sessionId: string) => void }) {
  const [open, setOpen] = useState(false);
  const snap = useTaskCenter();

  const activeCount = useMemo(() => {
    const running = snap.jobs.filter((j) => j.status === "running" || j.status === "stopping").length;
    return running + snap.pendingApprovals.length;
  }, [snap.jobs, snap.pendingApprovals.length]);

  return (
    <>
      <button
        type="button"
        className={shell.cardT1}
        onClick={() => setOpen((v) => !v)}
        style={{ width: "100%", cursor: "pointer", background: "transparent", border: "none" }}
      >
        {ICONS["filecheck"]}
        <span className={shell.cardT1Name}>任务中心</span>
        {activeCount > 0 ? <span className={shell.navBadge}>{activeCount}</span> : null}
        <IconCaret />
      </button>
      {open ? (
        <div className={shell.apprWrap}>
          <Suspense fallback={<div className={shell.cardT1Name}>加载中…</div>}>
            <TaskCenterPanel onOpenChat={onOpenChat} />
          </Suspense>
        </div>
      ) : null}
    </>
  );
}
