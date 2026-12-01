/**
 * 协作 / 派活工具的「能力白名单展示表」（2026-11-26）。
 *
 * 背景：此前这些工具**不在**员工编辑页的能力白名单下拉里 —— 它们靠装配层无条件豁免
 * 硬塞进 wire，于是「设置里没勾，工具却在用」，与「员工能用什么只由员工配置决定」冲突。
 * 本表让它们成为**普通的可勾选项**：名字取自零 import 契约 {@link collab-contract.ts}，
 * 中文标签只放这里一处，前端向导（@domain/collab-capabilities）与后端保存校验共用。
 *
 * 谁能真正用仍是两道闸：
 *  - 可见性：员工 capabilityAllowlist（本表勾选）∩ 权限矩阵 ∩ 任务档；
 *  - 执行权：execute 层按 `kind='lead'` 校验 —— 普通员工即使勾了 task_assign 也派不了活。
 * 所以「全部可见可勾」不会让普通员工越权，只是把选择权交给真人。
 */
import { EMPLOYEE_COLLAB_TOOL_IDS, EMPLOYEE_LEAD_TOOL_IDS } from '../collab-contract.ts'

export interface CollabCapabilityOption {
    value: string
    label: string
    /** lead = 团队协调者专属（勾了也只有 Lead 能真正执行）；collab = 全员协作面。 */
    group: 'collab' | 'lead'
}

/** 普通员工协作面（9 项）：回报 / 求助 / 查任务 / 群聊 / 转派 / 自管常驻职责。 */
export const COLLAB_CAPABILITIES: readonly CollabCapabilityOption[] = [
    { value: 'task_report', label: 'task_report · 汇报任务进度', group: 'collab' },
    { value: 'task_complete', label: 'task_complete · 交付并完成任务', group: 'collab' },
    { value: 'task_ask', label: 'task_ask · 卡住时求助挂起', group: 'collab' },
    { value: 'task_list_mine', label: 'task_list_mine · 查我名下任务', group: 'collab' },
    { value: 'teammate_message', label: 'teammate_message · 给同事发消息', group: 'collab' },
    { value: 'task_delegate', label: 'task_delegate · 转派/协办我的任务', group: 'collab' },
    { value: 'team_chat_say', label: 'team_chat_say · 在团队群发言', group: 'collab' },
    { value: 'team_chat_read', label: 'team_chat_read · 读团队群消息', group: 'collab' },
    { value: 'routine_manage', label: 'routine_manage · 设置我的周期职责', group: 'collab' },
]

/** 团队协调者（Lead）专属（11 项）：派活 / 看板 / 改单 / 叫停 / 组群 / 审批 / 建人入群。 */
export const LEAD_CAPABILITIES: readonly CollabCapabilityOption[] = [
    { value: 'team_form', label: 'team_form · 组建团队', group: 'lead' },
    { value: 'task_assign', label: 'task_assign · 派活给成员', group: 'lead' },
    { value: 'task_update', label: 'task_update · 改未开工的任务', group: 'lead' },
    { value: 'task_answer', label: 'task_answer · 回答成员求助', group: 'lead' },
    { value: 'team_task_status', label: 'team_task_status · 查全队任务看板', group: 'lead' },
    { value: 'task_cancel', label: 'task_cancel · 叫停任务', group: 'lead' },
    { value: 'team_pending_approvals', label: 'team_pending_approvals · 查待批授权', group: 'lead' },
    { value: 'approval_decide', label: 'approval_decide · 批准/拒绝授权', group: 'lead' },
    { value: 'team_provision_preview', label: 'team_provision_preview · 建团队预览', group: 'lead' },
    { value: 'team_provision_commit', label: 'team_provision_commit · 确认建团队', group: 'lead' },
    { value: 'employee_create', label: 'employee_create · 创建员工加入本群', group: 'lead' },
]

/** 向导下拉的完整协作能力项（普通协作 + Lead 专属）。 */
export const ALL_COLLAB_CAPABILITIES: readonly CollabCapabilityOption[] = [
    ...COLLAB_CAPABILITIES,
    ...LEAD_CAPABILITIES,
]

/** 新建普通员工时默认勾选的协作能力（回报/求助/查单/群聊/转派/自管周期职责，不含 Lead 专属）。 */
export const DEFAULT_COLLAB_CAPABILITIES: readonly string[] = COLLAB_CAPABILITIES.map((c) => c.value)

/** 新建内置管家（Lead）时默认勾选的全部协作 + 派活能力。 */
export const DEFAULT_LEAD_COLLAB_CAPABILITIES: readonly string[] = ALL_COLLAB_CAPABILITIES.map((c) => c.value)

/**
 * 创建期把默认协作面并入白名单（2026-11-26）。
 *
 * 只给「新建」链路用：员工向导已默认勾选 8 项；技能建团队草稿的模型只从权限矩阵挑工具，
 * 协作面根本不在矩阵里 —— 不在这里补，技能建出来的员工汇报/查单/群聊全断。
 * ⚠️ 存量员工编辑**绝不调用**：用户手工取消的勾选必须保持取消（「没选严禁自动加」）。
 */
export function withDefaultCollabCapabilities(list: readonly string[]): string[] {
  const out = [...DEFAULT_COLLAB_CAPABILITIES]
  for (const raw of list) {
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (name !== '' && !out.includes(name)) out.push(name)
  }
  return out
}

/** 自检：标签表必须覆盖契约全集，避免契约加了工具而下拉漏项（白名单里勾不到）。 */
const CONTRACT_IDS = new Set<string>([...EMPLOYEE_COLLAB_TOOL_IDS, ...EMPLOYEE_LEAD_TOOL_IDS])
const TABLE_IDS = new Set<string>(ALL_COLLAB_CAPABILITIES.map((c) => c.value))
for (const id of CONTRACT_IDS) {
    if (!TABLE_IDS.has(id)) throw new Error(`collab-capabilities 标签表缺少契约工具：${id}`)
}
