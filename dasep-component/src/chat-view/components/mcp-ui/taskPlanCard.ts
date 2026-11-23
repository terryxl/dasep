/**
 * 任务列表卡片 —— MCP UI 模板（任务拆分结果的图形化呈现）。
 *
 * 背景（2026-10-31 用户口径）：任务板是「全团队所有任务」的列表页；而聊天窗口里需要一张
 * **只看这一轮拆分结果**的卡片，让人打开窗口就能看到「拆了哪些任务 / 谁负责 / 现在到哪一步」，
 * 不必跳到任务板去筛。所以在这里单独建一个模板，按工具名挂到聊天流的工具卡片上。
 *
 * 为什么数据是「内联进 HTML」而不是走 toolInput：
 *  - `@mcp-ui/client` 的 AppRenderer 只在 UI 端发过 `ui/notifications/initialized` 之后才会
 *    把 toolInput 通过消息推给 iframe（见 AppFrame 里的 `c && s` 双重条件）；
 *  - 静态模板 HTML 不会自发做这个握手，而 dasep-desktop 的 `sandbox_proxy.html` 也只处理
 *    `sandbox-resource-ready`（document.write 整页替换），不转发其它通知；
 *  - 因此「toolInput 增量更新」在现有链路里**收不到**，唯一被验证可用的通道是
 *    「重新生成 html → AppRenderer 重新注入 → document.write」。
 *  代价是数据变化时 iframe 会重写一次，所以调用方要做「内容签名」去抖：
 *  签名没变就不重建 html（见 ChatPanel 里 planData 的 sig 判等）。
 *
 * 分层：本文件只负责**渲染**（纯字符串 → html），不认识任何后端类型。
 * 数据契约由消费方（数字员工模块）按本文件的字段形状填，见 TaskPlanCardData。
 */

/** 卡片里一条任务的展示态（`cancelled` 由「已完成 + 叫停时刻」推导，后端没有独立状态值）。 */
export type TaskPlanCardStatus = "pending" | "in_progress" | "completed" | "cancelled";

/** 卡片里一行任务。 */
export interface TaskPlanCardTask {
  id: string;
  title: string;
  /** 负责人显示名（未分配时给「未分配」这类可直接展示的文案，模板不再兜底）。 */
  assignee: string;
  status: TaskPlanCardStatus;
  /** 协作关系：`forward`=被转派，`assist`=协办子任务；省略/null 表示普通任务。 */
  delegateKind?: "forward" | "assist" | null;
  /** 协办子任务指向的原任务标题（徽标悬浮提示用）。 */
  parentTitle?: string;
  /** 转派前负责人显示名（forward 时在负责人列显示「由 X 转交」）。 */
  delegateFromName?: string;
}

/** 任务列表卡片的数据契约。 */
export interface TaskPlanCardData {
  /** 团队名（多团队合并时由调用方拼好，如「增长团队、内容组」）。 */
  teamName?: string;
  tasks: TaskPlanCardTask[];
  /** 最近一次同步时刻（ms epoch）；给了就在卡片底部显示「更新于 HH:MM」。 */
  updatedAt?: number;
  /** 最多显示多少行（默认 12；超出折成一行「还有 N 条」）。 */
  limit?: number;
}

/** 关联的工具名：数字员工 Lead 批量派发任务用的协作工具。 */
export const TASK_PLAN_TOOL_NAME = "task_assign";

/** HTML 转义（任务标题来自模型/用户输入，必须转义后再拼进模板）。 */
function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 状态 → 文案 + 配色（浅色卡片，与 mcp_demo_form 同一套观感）。 */
const STATUS_META: Record<TaskPlanCardStatus, { label: string; fg: string; bg: string }> = {
  in_progress: { label: "进行中", fg: "#0969da", bg: "#ddf4ff" },
  pending: { label: "待处理", fg: "#6e7781", bg: "#eff1f4" },
  completed: { label: "已完成", fg: "#1a7f37", bg: "#dafbe1" },
  cancelled: { label: "已叫停", fg: "#cf222e", bg: "#ffebe9" },
};

/** 排序权重：进行中最先（这是「现在在干什么」），已结算沉底。 */
const STATUS_ORDER: Record<TaskPlanCardStatus, number> = {
  in_progress: 0,
  pending: 1,
  completed: 2,
  cancelled: 3,
};

/** 两位数字补零。 */
function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * 生成任务列表卡片的完整 HTML。
 *
 * 传空 `tasks` 得到的是「空态卡片」—— 可作为注册表里的默认模板（工具刚调用、数据还没回来时先展示它）。
 */
export function buildTaskPlanHtml(data: TaskPlanCardData): string {
  const limit = data.limit !== undefined && data.limit > 0 ? data.limit : 12;
  const sorted = [...data.tasks].sort((a, b) => {
    const d = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
    return d !== 0 ? d : a.title.localeCompare(b.title, "zh-Hans-CN");
  });
  const shown = sorted.slice(0, limit);
  const rest = sorted.length - shown.length;

  const counts: Record<TaskPlanCardStatus, number> = {
    pending: 0,
    in_progress: 0,
    completed: 0,
    cancelled: 0,
  };
  for (const t of data.tasks) counts[t.status] += 1;

  const stats = (
    [
      ["in_progress", counts.in_progress],
      ["pending", counts.pending],
      ["completed", counts.completed],
      ["cancelled", counts.cancelled],
    ] as [TaskPlanCardStatus, number][]
  )
    .filter(([, n]) => n > 0)
    .map(([k, n]) => {
      const m = STATUS_META[k];
      return `<span class="stat"><i style="background:${m.fg}"></i>${m.label} ${n}</span>`;
    })
    .join("");

  const rows =
    shown.length === 0
      ? `<tr><td colspan="3" class="empty">还没有拆出任务</td></tr>`
      : shown
          .map((t) => {
            const m = STATUS_META[t.status];
            const delegateBadge =
              t.delegateKind === "assist"
                ? `<span class="delegate d-assist" title="${t.parentTitle ? `协办自：${esc(t.parentTitle)}` : "协办子任务"}">协办</span>`
                : t.delegateKind === "forward"
                  ? `<span class="delegate d-forward">转派</span>`
                  : "";
            const fromLine =
              t.delegateKind === "forward" && t.delegateFromName !== undefined && t.delegateFromName !== ""
                ? `<div class="delegate-from">由 ${esc(t.delegateFromName)} 转交</div>`
                : "";
            return `<tr>
      <td class="c-title" title="${esc(t.title)}">${esc(t.title)}${delegateBadge}</td>
      <td class="c-owner">${esc(t.assignee)}${fromLine}</td>
      <td class="c-status"><span class="badge" style="color:${m.fg};background:${m.bg}">${m.label}</span></td>
    </tr>`;
          })
          .join("");

  const teamLabel = data.teamName !== undefined && data.teamName !== "" ? ` · ${esc(data.teamName)}` : "";
  const total = data.tasks.length;

  let updatedLabel = "";
  if (data.updatedAt !== undefined) {
    const d = new Date(data.updatedAt);
    updatedLabel = `更新于 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8"/>
<style>
  /* iframe 默认 600px 高，内容少时会留一大片空白 —— body 透明，只有卡片本身是白底，
     这样空白区域透出聊天区底色，看起来就是「一张紧凑的卡片」。 */
  html, body { margin:0; padding:0; background:transparent; }
  body { font-family: -apple-system, "Segoe UI", system-ui, sans-serif; color:#1f2328; }
  .card { background:#fff; border:1px solid #e6e9ee; border-radius:10px; padding:12px 14px 10px; box-sizing:border-box; }
  .head { display:flex; align-items:baseline; justify-content:space-between; gap:8px; }
  .title { font-size:14px; font-weight:600; }
  .total { font-size:12px; color:#6e7781; white-space:nowrap; }
  .stats { display:flex; flex-wrap:wrap; gap:12px; margin:8px 0 10px; font-size:12px; color:#57606a; }
  .stat { display:inline-flex; align-items:center; gap:5px; }
  .stat i { width:6px; height:6px; border-radius:50%; display:inline-block; }
  table { width:100%; border-collapse:collapse; table-layout:fixed; }
  th { text-align:left; font-size:11px; font-weight:600; color:#6e7781; letter-spacing:.02em;
       padding:0 0 6px; border-bottom:1px solid #e6e9ee; }
  td { padding:8px 0; border-bottom:1px solid #f1f3f6; font-size:13px; vertical-align:middle; }
  tr:last-child td { border-bottom:none; }
  .c-title { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; padding-right:10px; }
  .c-owner { width:22%; color:#57606a; overflow:hidden; padding-right:8px; }
  .c-status { width:76px; text-align:right; }
  .badge { display:inline-block; padding:2px 8px; border-radius:10px; font-size:11px; font-weight:600; white-space:nowrap; }
  .delegate { display:inline-block; margin-left:6px; padding:1px 7px; border-radius:10px; font-size:10px; font-weight:600; white-space:nowrap; }
  .d-assist { color:#8250df; background:#fbefff; }
  .d-forward { color:#bf8700; background:#fff8c5; }
  .delegate-from { font-size:11px; color:#8c959f; margin-top:2px; white-space:normal; }
  .empty { color:#8c959f; font-size:13px; padding:14px 0; text-align:center; }
  .foot { display:flex; justify-content:space-between; gap:8px; margin-top:8px; font-size:11px; color:#8c959f; }
</style>
</head>
<body>
<div class="card">
  <div class="head">
    <div class="title">📋 任务拆分${teamLabel}</div>
    <div class="total">本次 ${total} 个</div>
  </div>
  ${stats !== "" ? `<div class="stats">${stats}</div>` : ""}
  <table>
    <thead><tr><th>任务</th><th style="width:22%">负责人</th><th style="width:76px;text-align:right">状态</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  ${rest > 0 || updatedLabel !== "" ? `<div class="foot">
    <span>${rest > 0 ? `还有 ${rest} 条，去任务板查看` : ""}</span>
    <span>${updatedLabel}</span>
  </div>` : ""}
</div>
<script>
  // 高度自适应：把自己量出来的高度报给宿主，iframe 就会从默认 600px 收紧到内容高度。
  // sandbox proxy 只处理 resource-ready、不转发通知，所以直接 postMessage 给父窗口；
  // 宿主认这条通知就收紧，不认也无害（body 已透明，空白看不出来）。
  (function () {
    function report() {
      try {
        var el = document.querySelector(".card");
        var h = el ? Math.ceil(el.getBoundingClientRect().height) : 0;
        if (h > 0) {
          window.parent.postMessage(
            { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: h + 2 } },
            "*",
          );
        }
      } catch (e) { /* 拿不到父窗口就保持默认高度 */ }
    }
    report();
    setTimeout(report, 80);
    setTimeout(report, 400);
  })();
</script>
</body>
</html>`;
}
