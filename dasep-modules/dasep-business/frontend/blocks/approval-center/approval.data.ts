/**
 * 审批中心 · 首页块的数据层（**真实票据**，不再是 mock）。
 *
 * ## 真源
 *
 * 审批单真源 = `dasep_approval_task`（本地单机与 SaaS 同一张表、同一条判定链）。
 * 首页块只读 RPC：`business/approvalList`（`scope=pending` / `scope=recent`），
 * 裁决走 `dasep.business.approval/ticket/respond`（同意 → effect-runner 自动执行被拦动作）。
 *
 * ## 为什么首页也要真数据
 *
 * 2026-11-19 起本地写操作也建单，2026-11-20 起审批页两种形态都渲染。首页块若继续读 mock，
 * 用户会看到"草稿/演示单"而以为真有单要批 —— 与"首页审批中心"这个入口名不符。
 *
 * 本文件只做**形状映射**（票据 → 卡片），不碰 IO；取数与裁决在 `approval-center.tsx`。
 */

/** 卡片标签分类（决定配色）。 */
export type TagType = "write" | "conn" | "export" | "skill";

/** 审批中心卡片条目（渲染用；与票据 DTO 解耦）。 */
export interface ApprovalItem {
  key: string;
  icon: string;
  title: string;
  who: string;
  time?: string;
  tag?: { text: string; type: TagType };
  /** 我发起的：`wait` = 待审中（等待别人点头）；`doing` = 已处理/已结束。 */
  status?: "wait" | "doing";
  /** 状态文案（真实票据状态，优先于上面两档的默认文案）。 */
  statusText?: string;
}

/** 审批单 DTO（与 backend `ApprovalTicketDto` 同形，只取首页需要字段）。 */
export interface ApprovalTicket {
  taskId: string;
  ticketCode: string;
  status: string;
  taskKind?: string;
  toolName: string;
  risk: string;
  title: string;
  businessId: string;
  systemId: string;
  systemName: string;
  askedAt: number;
}

const STATUS_TEXT: Record<string, string> = {
  pending: "待审批",
  approved: "已通过",
  rejected: "已驳回",
  transferred: "已转交",
  expired: "已过期",
  cancelled: "已撤回",
};

/** `sys-a.voucher.delete` → `['sys-a.voucher', 'delete']`。 */
function splitTool(toolName: string): { table: string; verb: string } {
  const parts = toolName.split(".");
  const verb = parts.length > 1 ? (parts[parts.length - 1] ?? "") : "";
  return { table: parts.length > 1 ? parts.slice(0, -1).join(".") : toolName, verb };
}

const VERB_ICON: Record<string, string> = {
  delete: "trash",
  update: "pencil",
  create: "plus",
  export: "download",
  import: "upload",
  approve: "filecheck",
  exec: "bolt",
  query: "db",
  list: "db",
  get: "db",
};

const VERB_LABEL: Record<string, string> = {
  delete: "删除",
  update: "修改",
  create: "新增",
  export: "导出",
  import: "导入",
  approve: "审批",
  exec: "执行",
};

function tagOf(toolName: string): { text: string; type: TagType } {
  const { table, verb } = splitTool(toolName);
  if (verb === "export") return { text: `导出 · ${table}`, type: "export" };
  if (verb === "approve" || verb === "exec") return { text: `业务动作 · ${table}`, type: "conn" };
  return { text: `${VERB_LABEL[verb] ?? "写操作"} · ${table}`, type: "write" };
}

function whoOf(t: ApprovalTicket): string {
  return t.systemName !== "" ? t.systemName : t.systemId !== "" ? t.systemId : "本机";
}

function clockOf(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return new Date(ms).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
}

function dateClockOf(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}-${dd} ${clockOf(ms)}`;
}

function titleOf(t: ApprovalTicket): string {
  if (t.title !== "") return t.title;
  const { table, verb } = splitTool(t.toolName);
  return `${VERB_LABEL[verb] ?? "操作"}「${table}」`;
}

/** 待我审批 → 卡片（无发起人字段：本地单机只有一个身份，SaaS 侧显示所属系统）。 */
export function toPendingItem(t: ApprovalTicket): ApprovalItem {
  return {
    key: t.taskId,
    icon: VERB_ICON[splitTool(t.toolName).verb] ?? "db",
    title: titleOf(t),
    who: whoOf(t),
    time: clockOf(t.askedAt),
    tag: tagOf(t.toolName),
  };
}

/** 我发起的 / 最近处理 → 卡片（带状态胶囊，无操作按钮）。 */
export function toOutItem(t: ApprovalTicket): ApprovalItem {
  return {
    key: t.taskId,
    icon: VERB_ICON[splitTool(t.toolName).verb] ?? "db",
    title: titleOf(t),
    who: `${whoOf(t)} · ${dateClockOf(t.askedAt)}`,
    tag: tagOf(t.toolName),
    status: t.status === "pending" ? "wait" : "doing",
    statusText: STATUS_TEXT[t.status] ?? t.status,
  };
}
