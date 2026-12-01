/**
 * taskCenterStore —— 任务中心全局 store（模块级单例 + 订阅，与 sessionActivityStore 同款）。
 *
 * 数据来源与桶划分（三桶并列，不是统一状态机 —— 见 concurrency-and-tasks.zh.md §4.6）：
 *  - 「运行中」：dasep-task/list（host 桥直读 ctx.jobs.list() 全量）—— 按 owner 会话分组，
 *    无主 job 归「系统任务」桶；终态 job（completed/killed/failed）保留展示（10 分钟内）。
 *  - 「等待中」：dasep/approval/pending **不传 sessionId**（= 全局挂起审批）。
 *  - 「排队」：T5 全局并发闸门（dasep-task/gate/*）—— 超额的会话在此等槽位，可取消。
 *  - 「孤儿」：T4 对账产物（重启丢失的任务），只读展示。
 *
 * 轮询策略：**有订阅者才轮询**（面板挂载即订，卸载即停），3s 一拍 —— 面板本来就是用户主动
 * 展开看的，开销是两个轻量本地查询，可忽略。轮询失败（桥未挂载 / DSH 未重启）静默降级，
 * 在快照里给 `available:false` / `lastError`，由 UI 表达，不弹错误。
 */

import {  useSyncExternalStore } from "react";
import { createRpcClient, type RpcClient, bumpTableData } from "@dasep-ai/component";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts"
import { getDefaultLogger, type ApprovalAskView, type ApprovalEffectResult, type ApprovalTask } from '@dasep-ai/common'
import type {
  TaskGateStatus,
  TaskJobView,
  TaskListValue,
  TaskOrphanedEntry,
  TaskUsageView,
} from "@dasep-ai/component/src/chat-view/services/types.ts";

/**
 * 本模块 scope（前端日志经 `dasep/log/write` 落盘，scope 决定归属 —— 见 docs/dasep/log.zh.md §7.2）。
 * ★ 惰性构造：模块顶层零副作用（log.ts 自己也会走 RPC，避免任何加载期环）。
 */
const log = () => getDefaultLogger("dasep-ui.taskCenter");

/** 轮询间隔（ms）。 */
const POLL_MS = 3000;

/** 终态 job 在列表里保留的时长：结算后还展示 10 分钟（供「完成了/失败了」一眼回看）。 */
const TERMINAL_RETAIN_MS = 10 * 60 * 1000;

export interface TaskCenterSnapshot {
  /** 每次 emit +1（useSyncExternalStore 的重渲染触发器）。 */
  revision: number;
  /** jobs 服务是否就绪（false = 桥降级：DSH 没重启 / 桥未挂载）。 */
  available: boolean;
  /** 全量 job（已按 startedAt 降序；终态条目按保留窗口过滤）。每个 job 带 T6 看门狗段位。 */
  jobs: readonly TaskJobView[];
  /** 孤儿任务（重启丢失）。 */
  orphaned: readonly TaskOrphanedEntry[];
  /** 全局挂起审批（等待中桶）。 */
  pendingApprovals: readonly ApprovalAskView[];
  /**
   * 业务审核单（等待中桶 · 业务 HITL）：闸门判定 approve 时建单挂起的单据
   * （`approval/ticket-list` 全部待审，按 askedAt 倒序）。与 `pendingApprovals`
   * （回合内授权条）**是两回事**：这里跨天落盘，展示「单号 AP-xxx · 等待审批」。
   */
  approvalTickets: readonly ApprovalTask[];
  /** T5 闸门状态（排队桶 + 开关/上限）；null = 尚未拿到（首拍前 / 桥降级）。 */
  gate: TaskGateStatus | null;
  /**
   * T9-lite 今日 token 用量（可见指标）；null = 尚未拿到（首拍前 / 桥降级）。
   * ★ 它是**指标**不是闸门 —— 超阈值只体现为 `exceeded` 着色，不拦任何任务。
   */
  usage: TaskUsageView | null;
  /** 最近一次轮询错误（空 = 一切正常）。 */
  lastError: string | null;
}

let rpc: RpcClient | null = null;
function client(): RpcClient {
  if (rpc === null) rpc = createRpcClient();
  return rpc;
}

let available = false;
let jobs: TaskJobView[] = [];
let orphaned: TaskOrphanedEntry[] = [];
let pendingApprovals: ApprovalAskView[] = [];
let approvalTickets: ApprovalTask[] = [];
let gate: TaskGateStatus | null = null;
let usage: TaskUsageView | null = null;
let lastError: string | null = null;
/** 审批通道上一次的错误消息（**仅用于限频**：内容变化才记日志，不进快照）。 */
let lastApprovalError: string | null = null;
/** 业务审核单通道上一次的错误消息（限频同款）。 */
let lastTicketError: string | null = null;
let revision = 0;
let snapshot: TaskCenterSnapshot = {
  revision,
  available,
  jobs,
  orphaned,
  pendingApprovals,
  approvalTickets,
  gate,
  usage,
  lastError,
};

const listeners = new Set<() => void>();

function emit(): void {
  revision += 1;
  snapshot = { revision, available, jobs, orphaned, pendingApprovals, approvalTickets, gate, usage, lastError };
  listeners.forEach((l) => l());
}

/** 引用仅在内容变化时更新（下游 memo / 渲染开销控制）。 */
function changed<T>(a: readonly T[], b: readonly T[], keyOf: (x: T) => string): boolean {
  if (a.length !== b.length) return true;
  for (let i = 0; i < a.length; i += 1) {
    if (keyOf(a[i] as T) !== keyOf(b[i] as T)) return true;
  }
  return false;
}

const jobKey = (j: TaskJobView): string =>
  `${j.id}|${j.status}|${j.progress ?? ""}|${j.detail ?? ""}|${j.finishedAt ?? ""}|${j.output.total}|${j.watch?.level ?? ""}`;
const orphanKey = (o: TaskOrphanedEntry): string => `${o.id}|${o.status}|${o.detail ?? ""}`;
const askKey = (a: ApprovalAskView): string => `${a.id}`;
const ticketKey = (t: ApprovalTask): string => `${t.taskId}|${t.status}|${t.consumedAt ?? ""}`;
/** 闸门指纹：在跑会话 + 排队（含位次）+ 开关/上限 —— 任一变就重渲染。 */
const gateKey = (g: TaskGateStatus | null): string =>
  g === null
    ? "null"
    : `${g.enabled}|${g.limit}|${g.active.map((t) => t.sessionId).join(",")}|${g.queue
        .map((t) => `${t.sessionId}#${t.position}`)
        .join(",")}`;
/**
 * 用量指纹：日期 + 三项计数 + 阈值 + 超限标志 + 可用性 —— 任一变就重渲染。
 * ★ 签名收 `undefined`：**未重启 DSH 时旧桥不返回 `usage` 字段**（新前端 + 旧桥的窗口期），
 * 此时按「无数据」处理 —— 绝不能在指纹函数里抛错，那会连带让整拍 list 失败。
 */
const usageKey = (u: TaskUsageView | null | undefined): string =>
  u == null ? "null" : `${u.date}|${u.input}|${u.output}|${u.total}|${u.threshold}|${u.exceeded}|${u.available}`;

let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollSeq = 0;
/**
 * 「面板是否处于展开态」计数（2026-12-01 补门控）。
 *
 * 背景：`useTaskCenter()` 的常驻订阅点是顶栏入口按钮（`Topbar#TaskCenterEntry`）——它常驻
 * 顶栏只为显示徽标数字（在跑任务数 / 待审单数）。原先轮询闸只看「有没有订阅者」，于是
 * 只要入口在，哪怕弹层/审批中心页面都没打开，3s 一拍的 `dasep-task/list` /
 * `approval/pending` / `approval/ticket-list` 也一直跑（抓包里反复出现 list/pending/ticket-list）。
 *
 * 口径与「无订阅者不发」一致：**面板没展开就不发请求**。订阅者仍在（徽标要读快照），
 * 但轮询只在至少一个面板/页面处于展开态时启动。计数而非布尔：弹层与审批页可能并存。
 */
let panelOpenCount = 0;

/** 登记一个面板/页面处于展开态（挂载 true，卸载 false）。 */
export function setTaskCenterPanelOpen(open: boolean): void {
  panelOpenCount = Math.max(0, panelOpenCount + (open ? 1 : -1));
  syncPolling();
}

/**
 * 一拍轮询：台账 + 全局审批。任何一失败都只记 lastError，不清数据（抖动不让列表闪空）。
 *
 * ★ 2026-11-14 总闸：**没有订阅者就不发任何请求** —— `dasep-task/list` /
 *   `approval/pending` / `approval/ticket-list` 三条都出自这一拍。原先 `syncPolling()`
 *   已做到「无订阅者停表」，但裁决后的主动刷新（respondApprovalTicket）与手动刷新这两条
 *   事件驱动路径，仍可能在面板已关闭时打一发。用户口径是「离开页面必须销毁」，
 *   所以把门控下沉到 pollOnce 本身，而不是依赖每个调用方各自记得判。
 *   ★ 2026-12-01：门控再加「面板展开态」——顶栏入口常驻订阅但未展开时，同样不发。
 */
async function pollOnce(): Promise<void> {
  // 无订阅者，或没有任何面板/页面展开，都不发（顶栏入口常驻订阅但不触发请求）。
  if (listeners.size === 0 || panelOpenCount === 0) return;
  const seq = ++pollSeq;
  const c = client();
  try {
    const list: TaskListValue = await c.taskList();
    if (seq !== pollSeq) return;
    available = list.available;
    orphaned = [...list.orphaned];
    const now = Date.now();
    const visible = list.jobs.filter((j) => {
      if (j.status === "running" || j.status === "stopping") return true;
      // 终态：按保留窗口过滤（finishedAt 缺失时保守保留）。
      return j.finishedAt === undefined || now - j.finishedAt < TERMINAL_RETAIN_MS;
    });
    const jobsChanged = changed(jobs, visible, jobKey);
    const orphanChanged = changed(orphaned, list.orphaned, orphanKey);
    const gateChanged = gateKey(gate) !== gateKey(list.gate);
    const usageChanged = usageKey(usage) !== usageKey(list.usage);
    if (jobsChanged) jobs = visible;
    if (orphanChanged) orphaned = [...list.orphaned];
    if (gateChanged) gate = list.gate;
    if (usageChanged) usage = list.usage ?? null;
    lastError = null;
    // `!available` 也 emit：降级提示的出现/消失都要反映到 UI。
    if (jobsChanged || orphanChanged || gateChanged || usageChanged || !available) emit();
  } catch (error: unknown) {
    if (seq !== pollSeq) return;
    const msg = error instanceof Error ? error.message : String(error);
    // 只在**错误内容变化**时记日志：轮询 3s 一拍，桥未挂载 / DSH 未重启时会持续失败，
    // 这个 `lastError !== msg` 判断天然就是限频器（与 UI 上的降级提示同时收敛）。
    if (lastError !== msg) {
      lastError = msg;
      log().warn("任务台账轮询失败（桥未挂载 / DSH 未重启时属预期降级）", {
        op: "taskList",
        where: "store/taskCenterStore.ts#pollOnce",
        fields: { error: msg, available },
      });
      emit();
    }
    return;
  }
  try {
    const asks = await c.approvalPending();
    if (seq !== pollSeq) return;
    lastApprovalError = null; // 通道恢复：下次失败要能再记一条（限频键重置）
    if (changed(pendingApprovals, asks, askKey)) {
      pendingApprovals = [...asks];
      emit();
    }
  } catch (error: unknown) {
    // 审批通道瞬断：保持现状（运行中桶的数据已足够本拍展示）。低频限频 —— 与台账
    // 同样的「内容变化才记」策略，避免连不上时刷屏。
    const msg = error instanceof Error ? error.message : String(error);
    if (lastApprovalError !== msg) {
      lastApprovalError = msg;
      log().warn("全局挂起审批拉取失败（等待中桶暂不刷新）", {
        op: "approvalPending",
        where: "store/taskCenterStore.ts#pollOnce",
        fields: { error: msg, keptCount: pendingApprovals.length },
      });
    }
  }
  try {
    // 业务审核单（跨天落盘）：全部待审（惰性过期由 DAO 读时完成）。与 approvalPending
    // 是两回事 —— 这里展示「单号 AP-xxx · 等待审批」的 HITL 单据。
    const res = await c.approvalTicketList();
    if (seq !== pollSeq) return;
    lastTicketError = null;
    if (changed(approvalTickets, res.tickets, ticketKey)) {
      approvalTickets = [...res.tickets];
      emit();
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    if (lastTicketError !== msg) {
      lastTicketError = msg;
      log().warn("业务审核单拉取失败（等待中桶业务 HITL 暂不刷新）", {
        op: "approvalTicketList",
        where: "store/taskCenterStore.ts#pollOnce",
        fields: { error: msg, keptCount: approvalTickets.length },
      });
    }
  }
}

function syncPolling(): void {
  // 有订阅者 **且** 至少一个面板/页面展开，才启动轮询；入口按钮常驻订阅但不触发轮询。
  const need = listeners.size > 0 && panelOpenCount > 0;
  if (need && pollTimer === null) {
    void pollOnce();
    pollTimer = setInterval(() => void pollOnce(), POLL_MS);
  } else if (!need && pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/**
 * 裁决一张业务审核单（通过 / 驳回）。
 *
 * ★ **通过 = 立刻执行**：`approval/ticket-respond` 在改完单据状态后，会由 DSH 进程
 * 自动执行该单据（`dasep-common/effect-runner` + 本地执行器），结果在 `res.effect` 里。
 * 用户**不需要**再回会话发一次指令（2026-10-17 用户口径）。
 *
 * 执行真的发生时立即 `bumpTableData()` —— 全域数映的列表要重拉，否则看到的还是旧行
 * （浏览器内存与 DSH 进程不是同一份，见 store/tableData.ts）。
 *
 * 与 `requestTaskKill` 同一取舍：不乐观更新 —— 裁决成功后立刻重拉一拍，列表自然收敛。
 *
 * @returns `effect` 是自动执行结果（`executed=false` 时 `message` 说明原因，必须提示给用户）。
 */
export async function respondApprovalTicket(
  taskId: string,
  approve: boolean,
  comment?: string,
): Promise<{ ok: boolean; error?: string; effect?: ApprovalEffectResult }> {
  try {
    const res = await client().approvalTicketRespond(taskId, approve, comment);
    log().info("裁决业务审核单", {
      op: "approvalTicketRespond",
      where: "store/taskCenterStore.ts#respondApprovalTicket",
      fields: {
        taskId,
        approve,
        ok: res.ok,
        status: res.status ?? "",
        error: res.error ?? "",
        executed: res.effect?.executed ?? false,
      },
    });
    if (!res.ok) return { ok: false, error: res.error ?? "裁决失败" };
    if (res.effect?.executed === true) bumpTableData();
    void pollOnce();
    return { ok: true, effect: res.effect };
  } catch (error: unknown) {
    getDefaultLogger("dasep-ui.taskCenter").error(`裁决业务审核单失败：${error instanceof Error ? error.message : String(error)}`, {
      op: "approvalTicketRespond",
      where: "store/taskCenterStore.ts#respondApprovalTicket",
      fields: errorFields(error, { taskId, approve }),
    });
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** 请求停止一个 job。⚠️ 不乐观更新 UI —— 下一拍轮询看到终态帧后列表自动收敛。 */
export async function requestTaskKill(jobId: string): Promise<void> {
  try {
    await client().taskKill(jobId);
    log().info("请求停止任务", {
      op: "taskKill",
      where: "store/taskCenterStore.ts#requestTaskKill",
      fields: { jobId },
    });
  } catch (error: unknown) {
    lastError = error instanceof Error ? error.message : String(error);
    getDefaultLogger("dasep-ui.taskCenter").error(`停止任务失败：${error instanceof Error ? error.message : String(error)}`, {
      op: "taskKill",
      where: "store/taskCenterStore.ts#requestTaskKill",
      fields: errorFields(error, { jobId }),
    });
    emit();
  }
}

/**
 * 拉一页「最近审核单」（**全部状态**：待审 / 已通过 / 已驳回 / 已过期）。
 *
 * 为什么不进快照、不跟 3s 轮询：审批中心「我发起的 / 审批历史」是**偶尔打开**的审计视图，
 * 全量最近单每 3s 拉一次纯属浪费（而且快照是全局面板共用的，塞进去会拖累弹层）。
 * 页面在挂载 / 裁决后 / 点刷新时各拉一次即可。失败**抛出**（页面显示错误 + 保留上一条结果），
 * 不写 `lastError` —— 那是给常驻面板的降级信号，别让一次性查询污染它。
 */
/**
 * 彻底删除一张业务审核单记录（审批中心行尾红色按钮，调用方必须二次确认）。
 *
 * ⚠️ 只删单据记录，**不会回退已执行的业务动作**；删完重拉一拍待审集合让列表收敛。
 */
export async function deleteApprovalTicket(taskId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await client().approvalTicketDelete(taskId);
    log().info("删除业务审核单", {
      op: "approvalTicketDelete",
      where: "store/taskCenterStore.ts#deleteApprovalTicket",
      fields: { taskId, ok: res.ok, error: res.error ?? "" },
    });
    if (!res.ok) return { ok: false, error: res.error ?? "删除失败" };
    void pollOnce();
    return { ok: true };
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    log().error(`删除业务审核单失败：${msg}`, {
      op: "approvalTicketDelete",
      where: "store/taskCenterStore.ts#deleteApprovalTicket",
      fields: errorFields(error, { taskId }),
    });
    return { ok: false, error: msg };
  }
}

export async function fetchApprovalRecent(limit = 100): Promise<readonly ApprovalTask[]> {
  try {
    const res = await client().approvalTicketRecent(limit);
    return res.tickets;
  } catch (error: unknown) {
    log().error(`拉取最近审核单失败：${error instanceof Error ? error.message : String(error)}`, {
      op: "approvalTicketRecent",
      where: "store/taskCenterStore.ts#fetchApprovalRecent",
      fields: errorFields(error, { limit }),
    });
    throw error;
  }
}

/** 手动触发一拍（面板展开时 / 裁决后 / 用户刷新用）。pollOnce 自带「无订阅者不发」闸。 */
export function refreshTaskCenter(): void {
  void pollOnce();
}

/*
 * ★ 闸门配置的**写入**不在这里（2026-10-15 挪走）：闸门开关/上限的 UI 从任务中心面板搬到了
 *   「设置 · 通用 · 任务并发阀门」，写入实现见 `store/gateConfigStore.ts#setGateConfig`
 *   （走**通用 config 桥** `setDesktopConfig`，落盘 `config.yml` 的 `taskGate` —— 与
 *   「默认工作空间」同一条路，见 workspaceStore.ts）。
 *   本 store 只管**只读**的台账 + 排队桶快照 —— 别在这里加回第二个写入口。
 */

/** T5：取消一个**排队中**的票据（不是停止在跑的回合 —— 那是 requestTaskKill / session.cancel）。 */
export async function cancelTaskGateTicket(ticket: string): Promise<void> {
  try {
    await client().taskGateRelease(ticket, "cancelled");
    log().info("取消排队票据", {
      op: "gateCancel",
      where: "store/taskCenterStore.ts#cancelTaskGateTicket",
      fields: { ticket },
    });
    refreshTaskCenter();
  } catch (error: unknown) {
    lastError = error instanceof Error ? error.message : String(error);
    getDefaultLogger("dasep-ui.taskCenter").error(`取消排队票据失败：${error instanceof Error ? error.message : String(error)}`, {
      op: "gateCancel",
      where: "store/taskCenterStore.ts#cancelTaskGateTicket",
      fields: errorFields(error, { ticket }),
    });
    emit();
  }
}

/**
 * T11：调整排队位次（`delta` 负数 = 前移，正数 = 后移）。
 * 与 kill/config 同一纪律：**不做乐观排序** —— 落 host 返回的完整状态再看结果；
 * 票已不存在时（刚被补位 / 已取消）`moved:false` 静默忽略，下一拍轮询自然把行收走。
 */
export async function moveTaskGateTicket(ticket: string, delta: number): Promise<void> {
  try {
    const res = await client().taskGateReorder(ticket, delta);
    gate = res.status;
    // `moved:false` 不是错误（票刚被补位 / 已取消），但值得留痕 —— 否则「点了没反应」无从排查。
    log().info(res.moved ? "排队位次已调整" : "排队位次未变（票已不在队列）", {
      op: "gateReorder",
      where: "store/taskCenterStore.ts#moveTaskGateTicket",
      fields: { ticket, delta, moved: res.moved },
    });
    emit();
  } catch (error: unknown) {
    lastError = error instanceof Error ? error.message : String(error);
    getDefaultLogger("dasep-ui.taskCenter").error(`调整排队位次失败：${error instanceof Error ? error.message : String(error)}`, {
      op: "gateReorder",
      where: "store/taskCenterStore.ts#moveTaskGateTicket",
      fields: errorFields(error, { ticket, delta }),
    });
    emit();
  }
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  syncPolling();
  return () => {
    listeners.delete(onChange);
    syncPolling();
  };
}

function getSnapshot(): TaskCenterSnapshot {
  return snapshot;
}

/** Hook：订阅任务中心快照（有订阅者才轮询）。 */
export function useTaskCenter(): TaskCenterSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot);
}
