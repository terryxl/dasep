/**
 * 业务审核单存储契约 —— `IApprovalTaskStore`（DSH 侧 sqlite 落盘，§九）。
 *
 * 与 `approval-store.ts`（回合内内存 pending）**是两回事**：
 * 这里是**跨天落盘**的业务单据表（`ApprovalTask`，活到批完 / 过期 / 对账），
 * 前者是 `ApprovalAskView`（120s 内存授权条）。**共用 UI 与 respond RPC，不合并模型。**
 *
 * 实现方 = `dasep-storage` 的 `createApprovalTaskStore(db)`；DSH 进程由
 * `host/dasep-approval-store.ts` 打开库并持有单例，`dasep-tools` 控制器经它
 * 提供 `approval/ticket-list` 给前端。
 *
 * ## 不变量
 *
 * - **唯一** `(session_id, idempotency_key)`：防重复建单（闸门同键命中即复用单号）。
 * - `findLive` 只查 `status='approved' AND consumed_at IS NULL`（C3d 短路放行的判定面）。
 * - `updateStatus` 带 **revision 乐观锁**（并发裁决只胜一次）。
 * - `markConsumed` 一次性（防重放，§6.5 ④）。
 */

import type { ApprovalDecision, ApprovalTask, ApprovalTaskStatus } from '../permission-approval/approval-task.types.ts'

/** 建单插入结果：唯一冲突（同 session + 幂等键）返回已存在的单（闸门复用单号）。 */
export type ApprovalTaskInsertResult =
    | { ok: true }
    | { ok: false; existing: ApprovalTask }

/** 状态推进补丁（`expired` 本地即可产生，不需要云裁决）。 */
export interface ApprovalTaskUpdate {
    status: ApprovalTaskStatus
    /** 裁决记录（`approved` / `rejected` 时必填） */
    decision?: ApprovalDecision
    /** 决策来源（与 `decision.source` 同源；本期 `'local'`） */
    decisionSource?: string
}

/** 业务审核单 DAO（实现：dasep-storage/src/db/approval-task-store.ts）。 */
export interface IApprovalTaskStore {
    /**
     * 建单落盘；`idempotency_key` 已存在 → `{ ok:false, existing }`（不覆盖）。
     *
     * ⚠️ 唯一性是**全局**的（不含 session）：同一个人在不同会话发起同一条业务操作
     * 共用同一张单（2026-11-19 B 方案）。归属主体已进 key，不同用户不会撞单。
     */
    insert(task: ApprovalTask): Promise<ApprovalTaskInsertResult>

    /** 某会话的全部单据（含已过期/已裁决；读时惰性置过期，§3.13）。 */
    listBySession(sessionId: string): Promise<readonly ApprovalTask[]>

    /** 全部 pending 单据（前端任务中心汇总；读时惰性置过期）。 */
    listPending(): Promise<readonly ApprovalTask[]>

    /**
     * 最近单据（**全部状态**，按发起时刻倒序取前 `limit` 条）。
     *
     * 审批清单页「最近处理」段用：待办之外还要能看到刚批过 / 刚驳回 / 已过期的单，
     * 否则用户批完就再也找不到那张单。读时同样惰性置过期。
     */
    listRecent(limit: number): Promise<readonly ApprovalTask[]>

    /** 按 id 取单。 */
    get(taskId: string): Promise<ApprovalTask | undefined>

    /**
     * C3d 短路：`approved AND consumed_at IS NULL` 的活单（模型重发时闸门查）。
     *
     * 只按幂等键查、**不按会话**：同一条业务操作在别的会话批过的单，这里也要能命中，
     * 否则跨会话会重复建单、重复批、重复执行。
     */
    findLive(idempotencyKey: string): Promise<ApprovalTask | undefined>

    /** 状态推进（乐观锁：`revision` 必须匹配，否则并发裁决失败返回 false）。 */
    updateStatus(taskId: string, patch: ApprovalTaskUpdate, expectedRevision: number): Promise<boolean>

    /** 一次性消费标记（防重放；已消费则返回 false）。 */
    markConsumed(taskId: string): Promise<boolean>

    /**
     * 彻底删除一张审核单记录（审批中心「删除单据」入口）。
     *
     * ⚠️ 只删本表这一行，**不撤销已经执行的业务动作**，也不会回退幂等键含义；
     * UI 的二次确认必须把这点说清楚。返回 `false` = 单已不存在（幂等，不报错）。
     */
    remove(taskId: string): Promise<boolean>
}
