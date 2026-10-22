/**
 * dasep-approval-store —— 业务审核单存储（DSH 进程侧装配，cordis 插件）。
 *
 * 职责：打开**应用业务库**（`~/.dasep/storage/dasep.db`，与本地向量库**同文件**，
 * `dasep-common` 的 `getDbRoot()` 可随「全局数据根目录」设置移动），并交给
 * **统一审批中枢** `createApprovalCenter`（dasep-core / approval）组合装配：
 *   建 `dasep_approval_task` 表 + 持有 `IApprovalTaskStore` + 统一拦截闸门 `gate` +
 *   审批通道 `dasep.approval`（ticket/create·respond·revoke·query·expire）+ 超时扫描。
 *
 * 本文件只做「开库 + 装配 + 暴露单例」，审批能力全部在 dasep-core —— 业务审批 /
 * 三方注入模块复用同一套机制（`center.registry.register(...)` 声明要监管的工具，
 * 模型调用走 `center.gate.invoke(...)`）。
 *
 * 谁读这个单例：
 * - `dasep-tools`（DSH 进程）→ `createDasepToolsController` 的 `approval/ticket-list`（保持
 *   惰性取用 `getApprovalTaskStore()`，每次调用时读，未就绪返回 null）；
 * - 审批中枢的 `gate`（guards 业务 HITL 分支建单 / C3d 短路放行，`getApprovalGate()`）。
 *
 * ⚠️ 装配顺序：本插件必须与 `dasep-tools` 同进程（DSH），且注入 `webServer` / `connection`
 * 挂审批 channel（与 dasep-tools 同款）。仍**惰性取用**（async apply 不保证先完成）。
 */
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { createAppDbAt } from '../../dasep-storage/dist/index.js'
import { createApprovalCenter, setApprovalCenter, type ApprovalCenter, type ApprovalGate, type ModuleRpcContext } from '../../dasep-core/dist/index.js'
import type { IApprovalTaskStore } from 'dasep-common'
import { getDefaultLogger, getDbRoot } from 'dasep-common'
import { executeLocal } from './dasep-approval-runner.ts'

export const name = 'dasep-approval-store'

/** 注入 DSH 服务：webServer（挂路由）+ connection（鉴权裁决）—— 与 dasep-tools 同款。 */
export const inject = ['webServer', 'connection']

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-desktop/host/dasep-approval-store.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用，同 dasep-meta）。 */
const log = () => getDefaultLogger('dasep-approval-store')

/** 审批中枢 channel（前端 / 三方模块经 createDshRpc().call('dasep.approval/ticket/…')）。 */
export const APPROVAL_CHANNEL = 'dasep.approval'

/**
 * 应用业务库路径：`~/.dasep/storage/dasep.db`（与本地向量库同文件）。
 * 随「全局数据根目录」设置移动（`getDbRoot()` = `dirOf('db')`）。
 */
function resolveDbPath(): string {
    return join(getDbRoot(), 'dasep.db')
}

/** 模块级审批中枢单例（连接由 IAppDb 维持；未初始化返回 null）。 */
let approvalCenter: ApprovalCenter | null = null

/** 取业务审核单 DAO（未初始化返回 null —— 调用方惰性处理，不抛）。 */
export function getApprovalTaskStore(): IApprovalTaskStore | null {
    return approvalCenter?.store ?? null
}

/** 取统一审批拦截闸门（未初始化返回 null）。业务 / 三方模块用它拦工具调用。 */
export function getApprovalGate(): ApprovalGate | null {
    return approvalCenter?.gate ?? null
}

/** 取审批中枢（未初始化返回 null）。业务模块可往里 registry.register 工具声明。 */
export function getApprovalCenter(): ApprovalCenter | null {
    return approvalCenter
}

/**
 * 装配：打开库 → 交给 createApprovalCenter（建表 + store + gate + channel + 超时扫描）。
 * 返回 void（与其他 DSH host 插件一致，dispose 交由进程生命周期；不主动卸路由）。
 */
export async function apply(ctx: unknown): Promise<void> {
    const c = ctx as ModuleRpcContext
    const dbPath = resolveDbPath()
    mkdirSync(dirname(dbPath), { recursive: true })
    const db = createAppDbAt(dbPath)
    await db.open()
    approvalCenter = createApprovalCenter({
        db,
        execute: executeLocal,
        ctx: c,
        channel: APPROVAL_CHANNEL,
    })
    // 登记为进程级单例：业务 / 三方模块经 dasep-core `getApprovalCenter()` 拿到它，
    // 注册工具声明 / 走统一 gate（避免各自再建一个中枢）。
    setApprovalCenter(approvalCenter)
    log().debug(`审批中枢就绪：${dbPath}；channel=${APPROVAL_CHANNEL}`, {
        where: `${WHERE.file}#apply()`,
        dbPath,
        channel: APPROVAL_CHANNEL,
    })
}
