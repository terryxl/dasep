/**
 * 业务审批的**拒绝留痕**（结构化 JSONL，一人一行，供审批页回放）。
 *
 * ## 为什么单独一个文件
 *
 * `block` / `unauthorized` 的语义是"**不该进人工队列**"，所以不建审批单；
 * 但运营与安全要能回答「谁在什么时候被拒了什么」。放进普通 app.log 有两个问题：
 * 一是那是给人读的行文本、字段不稳定；二是它会随日志轮转一起被丢掉。
 * 所以这里用一条**结构稳定的 JSONL**，日志框架那边同时还会打一行 info/warn（两层互不替代）。
 *
 * ## 保留策略：只追加，**永不自动删**
 *
 * 这不是日志，是账本 —— 自动轮转会把用户想留的证据悄悄删掉。所以：
 * - 所有记录一直追加进同一个文件，不切段、不清理；
 * - 量级很小（只有被拒的写操作），5MB 约 2~3 万条，正常一年也就几千行；
 * - 想清理由用户**手动删文件**（删掉是安全的：下次有拒绝时自动重建）；
 * - 读取仍兼容历史上已经切出来的 `.1/.2/.3.log`（早先版本留下的段照样能读到）。
 *
 * ## 纪律
 *
 * - 写入**永不抛**（审计失败不能把一次拒绝变成 500）；
 * - 读失败一律返回 `[]`（列表页显示"没有记录"比显示异常更合适，异常在日志里）。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getDefaultLogger } from '../log/index.ts'
import { getDataRoot } from '../paths/root.ts'

const WHERE = { file: 'dasep-common/src/permission-approval/business-approval-audit.ts' }
const log = () => getDefaultLogger('dasep-business-approval')

/** 历史段的段数上限（只为兼容旧版本已切出来的文件；新写入不再切段、不清理）。 */
export const APPROVAL_AUDIT_SEGMENTS = 4

/** 一条拒绝记录（字段保持稳定：前端列表直接消费）。 */
export interface ApprovalAuditRecord {
    /** ISO 时间戳。 */
    t: string
    kind: 'write-decision'
    decision: 'block' | 'unauthorized' | 'judge-error'
    /** 被拒工具的 toolId（空串 = 工具未能识别）。 */
    toolId: string
    /** 表坐标 `<connector>.<entity>`。 */
    table: string
    /** create / update / delete。 */
    op: string
    /** 目标行 id（create 时为空）。 */
    id?: string
    /** 命中的规则 id（`local-override:…` / `local-catch-all-write` …）。 */
    ruleId?: string
    /** 判定主体（本地 = `local-user`）。 */
    userId?: string
    mode: 'local' | 'saas'
    reason: string
}

/** 审计文件绝对路径：`<数据根>/logs/business-approval-audit.log`。 */
export function approvalAuditPath(): string {
    return join(getDataRoot(), 'logs', 'business-approval-audit.log')
}

/** 第 n 段路径（0 = 当前）。 */
function segmentPath(base: string, n: number): string {
    if (n === 0) return base
    return `${base.slice(0, -'.log'.length)}.${n}.log`
}

/**
 * 追加一条拒绝记录。**永不抛**：任何失败都只 warn。
 *
 * 只追加、不切段、不清理（这是账本，不是日志；见文件头「保留策略」）。
 */
export function appendApprovalAudit(record: ApprovalAuditRecord): void {
    const base = approvalAuditPath()
    try {
        mkdirSync(dirname(base), { recursive: true })
        appendFileSync(base, `${JSON.stringify(record)}\n`, 'utf8')
    } catch (error) {
        log().warn('审批拒绝审计落盘失败（裁决不受影响）', { ...WHERE, fn: 'appendApprovalAudit', error: String(error) })
    }
}

/** 读一段文件里能解析的行（坏行跳过，不整体失败）。 */
function readSegment(path: string): ApprovalAuditRecord[] {
    if (!existsSync(path)) return []
    try {
        const out: ApprovalAuditRecord[] = []
        for (const line of readFileSync(path, 'utf8').split('\n')) {
            if (line.trim() === '') continue
            try {
                const parsed = JSON.parse(line) as Partial<ApprovalAuditRecord>
                if (typeof parsed.t !== 'string' || typeof parsed.reason !== 'string') continue
                if (parsed.kind !== 'write-decision') continue
                out.push({
                    t: parsed.t,
                    kind: 'write-decision',
                    decision: parsed.decision === 'unauthorized' || parsed.decision === 'judge-error' ? parsed.decision : 'block',
                    toolId: typeof parsed.toolId === 'string' ? parsed.toolId : '',
                    table: typeof parsed.table === 'string' ? parsed.table : '',
                    op: typeof parsed.op === 'string' ? parsed.op : '',
                    ...(typeof parsed.id === 'string' && parsed.id !== '' ? { id: parsed.id } : {}),
                    ...(typeof parsed.ruleId === 'string' && parsed.ruleId !== '' ? { ruleId: parsed.ruleId } : {}),
                    ...(typeof parsed.userId === 'string' && parsed.userId !== '' ? { userId: parsed.userId } : {}),
                    mode: parsed.mode === 'saas' ? 'saas' : 'local',
                    reason: parsed.reason,
                })
            } catch {
                /* 坏行（半行写入 / 手工编辑）跳过 */
            }
        }
        return out
    } catch (error) {
        log().warn('审批拒绝审计读取失败（按空处理）', { ...WHERE, fn: 'readSegment', path, error: String(error) })
        return []
    }
}

/**
 * 读最近的拒绝记录（**新的在前**）。
 *
 * 新版本不再切段，所以读的是**一个**文件；仍会顺带读旧版本留下的 `.1/.2/.3.log`
 * （用户没手动删就还能看到，删了就没了）。整文件解析后取尾部 `limit` 条 ——
 * 文件按用户口径只追加不清理，读到几十 MB 时内存占用可接受（日志量级远小于此）。
 */
export function readRecentApprovalAudit(options: { limit?: number; file?: string } = {}): ApprovalAuditRecord[] {
    const limit = Math.max(0, Math.min(500, options.limit ?? 50))
    if (limit === 0) return []
    const base = options.file ?? approvalAuditPath()
    const out: ApprovalAuditRecord[] = []
    for (let n = 0; n < APPROVAL_AUDIT_SEGMENTS && out.length < limit; n++) {
        const records = readSegment(segmentPath(base, n))
        // 文件内是追加顺序（旧在前）⇒ 段内倒序
        for (let i = records.length - 1; i >= 0 && out.length < limit; i--) out.push(records[i]!)
    }
    return out
}
