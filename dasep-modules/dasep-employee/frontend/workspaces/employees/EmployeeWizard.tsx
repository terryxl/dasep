/**
 * S23 团队构建器：员工创建/编辑向导（固定大窗，2 步：基本信息·Skill·能力 / 模型与运行参数）
 * —— 从 Employees.tsx 拆出的独立组件。
 *
 * 新建（editEmp=null）或编辑（预填 EmployeeDetail，含状态；「设置」入口复用）；
 * Skill / 能力白名单多选下拉用 dasep-component 共享组件 MultiSelectDropdown；
 * 保存（upsert 服务端二次校验：skill 引用硬拒 / 名字复用 / model 格式）成功后回调
 * onSaved(emp, tryChat)，由父级 reload 并按需立即打开该员工单聊（试聊）。
 */
import { useState } from 'react'
import { MultiSelectDropdown, useSlashSkills } from '@dasep-ai/component'
import type { EmployeeDetail } from '@dasep-ai/common'
import type { EmployeeRpc } from './shared'
import { useModelOptions } from './shared'
import styles from './employees.module.scss'

/**
 * 能力白名单清单（工具名 + 中文说明）= **DSH 本地操作的权限工具**，取自
 * config/permission-matrix.json 的 toolGroups，但**排除**以下三类：
 *   ① officeRead / officeWrite —— 办公**技能**包装成的工具，不是本地操作权限；
 *   ② 业务表工具（dasep_table_*）—— 业务轴，不进权限矩阵，云端下发授权；
 *   ③ skill / plugin_manager —— 技能入口与插件管理，不属员工能力白名单。
 * 前端只收集，服务端装配 restrict 二次交集，只收窄不放宽（不判定越权）；
 * 下拉层宽度由 MultiSelectDropdown 与下拉框对齐（matchAnchorWidth）。
 * ⚠️ 白名单非空时 `employeeDenyTools` 会摘掉名单外的工具 ⇒ 本表删掉 skill 即代表
 *   该员工不能引用任何技能（employee.skills 字段当前运行时零消费，见 capabilities.ts）。
 */
const ALL_CAPABILITIES: { value: string; label: string }[] = [
  // 文件系统 · 读
  { value: 'read', label: 'read · 读文件' },
  { value: 'read_image', label: 'read_image · 读图片' },
  { value: 'grep', label: 'grep · 内容搜索' },
  { value: 'glob', label: 'glob · 文件名搜索' },
  // 文件系统 · 写
  { value: 'write', label: 'write · 写文件' },
  { value: 'edit', label: 'edit · 改文件' },
  { value: 'str_replace_editor', label: 'str_replace_editor · 精确替换' },
  // Shell
  { value: 'pwsh', label: 'pwsh · PowerShell' },
  { value: 'bash', label: 'bash · Bash' },
  // 代码执行
  { value: 'run_code', label: 'run_code · 执行代码' },
  // 联网
  { value: 'web_search', label: 'web_search · 联网搜索' },
  { value: 'web_fetch', label: 'web_fetch · 抓取网页' },
  // 委派
  { value: 'subagent', label: 'subagent · 派子代理' },
  { value: 'subagent_fork', label: 'subagent_fork · 派生子代理' },
  { value: 'subagent_codex', label: 'subagent_codex · Codex 子代理' },
  { value: 'subagent_claude_code', label: 'subagent_claude_code · Claude Code 子代理' },
  { value: 'send_message', label: 'send_message · 发消息' },
  { value: 'interrupt_agent', label: 'interrupt_agent · 中断代理' },
  { value: 'list_agents', label: 'list_agents · 列代理' },
  { value: 'list_subagent_models', label: 'list_subagent_models · 列子代理模型' },
  // 工作流
  { value: 'workflow', label: 'workflow · 工作流' },
  { value: 'ralph', label: 'ralph · Ralph' },
  // 任务
  { value: 'job_output', label: 'job_output · 取任务输出' },
  { value: 'job_list', label: 'job_list · 列任务' },
  { value: 'job_kill', label: 'job_kill · 杀任务' },
  // 目标
  { value: 'get_goal', label: 'get_goal · 取目标' },
  { value: 'create_goal', label: 'create_goal · 建目标' },
  { value: 'update_goal', label: 'update_goal · 改目标' },
  // 交互（不含 skill：技能由向导的 Skill 字段单独管理，不占能力白名单）
  { value: 'ask_user_question', label: 'ask_user_question · 问用户' },
  { value: 'todo_write', label: 'todo_write · 写待办' },
  { value: 'present', label: 'present · 展示' },
]

/** 向导步骤文案（对齐文档 §3 新建向导 2 步：基本信息·Skill·能力 / 模型与运行参数）。 */
const WIZARD_STEPS = ['基本信息 · Skill · 能力', '模型与运行参数'] as const

export default function EmployeeWizard({ editEmp, rpc, onClose, onSaved }: {
  /** null = 新建；否则为编辑目标（预填表单）。 */
  editEmp: EmployeeDetail | null
  rpc: EmployeeRpc
  onClose: () => void
  /** 保存成功（upsert 已落库）；tryChat=true 表示「保存后立即试聊」，父级负责开单聊。 */
  onSaved: (emp: EmployeeDetail, tryChat: boolean) => void
}) {
  const [wizardStep, setWizardStep] = useState(0)
  const [wizardBusy, setWizardBusy] = useState(false)
  const [wizardError, setWizardError] = useState<string | null>(null)
  const [wName, setWName] = useState(editEmp?.name ?? '')
  const [wRole, setWRole] = useState(editEmp?.role ?? '')
  const [wPersona, setWPersona] = useState(editEmp?.persona ?? '')
  const [wSkills, setWSkills] = useState<string[]>(editEmp?.skills ?? [])
  const [wCaps, setWCaps] = useState<string[]>(editEmp?.capabilityAllowlist ?? [])
  const [wModel, setWModel] = useState(editEmp?.model ?? '')
  const [wCredential, setWCredential] = useState(editEmp?.credentialScope ?? '')
  const [wSandbox, setWSandbox] = useState(editEmp?.sandboxMode ?? 'workspace-write')
  const [wMemory, setWMemory] = useState(editEmp?.memoryScope ?? '')
  const [wContext, setWContext] = useState(editEmp?.contextMode ?? 'fresh')
  const [wStatus, setWStatus] = useState<'active' | 'disabled'>(editEmp?.status ?? 'active')

  // S18b 模型选项：弹窗挂载时才直读 DSH 模型目录（失败降级为空 → 仅显示默认）。
  const modelOptions = useModelOptions(rpc)

  // Skill 候选：与聊天输入框「/」弹出层**完全同源** —— 走 dasep-component 的共享 hook，
  // 共用同一份 fetchCatalog 与模块级缓存，因此 DB（dasep_skill 已启用）+ 本机 .agents 技能
  // 与三层过滤（禁用 / dasep.command.yml excludes / 企业态白名单）逐条一致，两处不会漂移。
  const { items: skillItems } = useSlashSkills(true)

  /** 保存向导（upsert 服务端二次校验：skill 引用硬拒 / 名字复用 / model 格式）；tryChat=保存后立即试聊。 */
  const saveWizard = async (tryChat: boolean) => {
    if (wizardBusy) return
    setWizardBusy(true)
    setWizardError(null)
    try {
      const emp = await rpc.employeeUpsert({
        id: editEmp?.id,
        name: wName.trim(),
        role: wRole.trim() === '' ? null : wRole.trim(),
        persona: wPersona.trim() === '' ? null : wPersona.trim(),
        model: wModel,
        credentialScope: wCredential.trim() === '' ? null : wCredential.trim(),
        sandboxMode: wSandbox,
        memoryScope: wMemory.trim() === '' ? null : wMemory.trim(),
        contextMode: wContext,
        status: wStatus,
        skills: wSkills,
        capabilityAllowlist: wCaps,
      })
      onSaved(emp, tryChat)
    } catch (err) {
      setWizardError(err instanceof Error ? err.message : String(err))
    } finally {
      setWizardBusy(false)
    }
  }

  return (
    <div className={styles.dialogOverlay} role="presentation">
      <div className={styles.dialogWizard} role="dialog" aria-modal="true" aria-label={editEmp === null ? '新建数字员工' : '编辑数字员工'}>
        <div className={styles.dialogTitle}>
          <span className={styles.dlgDot} />
          <span className={styles.dlgTitleText}>{editEmp === null ? '新建数字员工' : `编辑 · ${editEmp.name}`}</span>
          <span className={styles.wizardStepHint}>
            {wizardStep + 1}/{WIZARD_STEPS.length} · {WIZARD_STEPS[wizardStep]}
          </span>
          <button
            type="button"
            className={styles.dlgClose}
            aria-label="关闭"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        {wizardStep === 0 && (
          <>
            <label className={styles.dialogLabel}>
              名称（必填；团队/员工共用命名空间，删除后不复用）
              <input className={styles.dialogInput} value={wName} placeholder="如：线下推广专员" onChange={(e) => setWName(e.target.value)} />
            </label>
            <label className={styles.dialogLabel}>
              角色描述
              <input className={styles.dialogInput} value={wRole} placeholder="如：负责线下活动落地、地推物料、门店对接" onChange={(e) => setWRole(e.target.value)} />
            </label>
            <label className={styles.dialogLabel}>
              Persona（人设提示词，装配进员工会话）
              <textarea
                className={styles.wizardTextarea}
                value={wPersona}
                placeholder="你是市场团队里的线下推广专员，擅长把线上方案翻译成可落地的线下动作……"
                onChange={(e) => setWPersona(e.target.value)}
              />
            </label>
            <label className={styles.dialogLabel}>
              状态
              <select className={styles.dialogInput} value={wStatus} onChange={(e) => setWStatus(e.target.value as 'active' | 'disabled')}>
                <option value="active">在线（可被注入/派单/开会）</option>
                <option value="disabled">停用（不再参与执行，chatOpen 拒绝）</option>
              </select>
            </label>
            {/* Skill / 能力白名单：多选下拉（dasep-component 共享组件），随基本信息一页填完 */}
            <div className={styles.wizardSectionTitle}>Skill（勾选「Skill 市场」已安装项；未安装/未启用的引用会被服务端硬拒）</div>
            {skillItems.length === 0 ? (
              <div className={styles.chatHint}>暂无可用 Skill——先到 Skill 市场安装（选空可继续）。</div>
            ) : (
              <MultiSelectDropdown
                options={skillItems.map((s) => ({
                  value: s.name,
                  // 主行：英文名 + 中文显示名（内置办公技能）；与「/」弹出层共用同一套 SKILL_LABELS
                  label: s.label === undefined ? s.name : `${s.name} · ${s.label}`,
                  // 第二行：中文描述（与聊天「/」弹出层同款两行布局）
                  description: s.description || undefined,
                  // 行尾标记：本机 .agents 技能 → 本地；仅人工可调 → 仅人工（与「/」菜单同口径）
                  hint: s.local ? '本地' : (s.userOnly ? '仅人工' : undefined),
                }))}
                value={wSkills}
                onChange={setWSkills}
                placeholder="点选已安装 Skill…"
              />
            )}
            <div className={styles.wizardSectionTitle}>能力白名单（工具名；装配时与权限矩阵二次交集，只收窄不放宽）</div>
            <MultiSelectDropdown
              options={ALL_CAPABILITIES}
              value={wCaps}
              onChange={setWCaps}
              placeholder="点选能力白名单（工具名 + 中文）…"
              searchPlaceholder="搜索工具名或中文说明…"
            />
          </>
        )}

        {wizardStep === 1 && (
          <div className={styles.wizardSection}>
            <label className={styles.dialogLabel}>
              模型
              <select className={styles.dialogInput} value={wModel} onChange={(e) => setWModel(e.target.value)}>
                <option value="">默认（跟随设置）</option>
                {modelOptions.map((o) => (
                  <option key={o.key} value={o.key}>{o.label}</option>
                ))}
              </select>
              <span className={styles.wizardHint}>该员工对话时使用的模型。留空则跟随全局默认模型。</span>
            </label>
            <label className={styles.dialogLabel}>
              凭据范围
              <input className={styles.dialogInput} value={wCredential} placeholder="如：marketing-creds（可空）" onChange={(e) => setWCredential(e.target.value)} />
              <span className={styles.wizardHint}>该员工可使用的凭据/身份范围，用于最小权限隔离。留空则沿用发起人的凭据。</span>
            </label>
            <label className={styles.dialogLabel}>
              沙箱模式
              <select className={styles.dialogInput} value={wSandbox} onChange={(e) => setWSandbox(e.target.value)}>
                <option value="read-only">只读</option>
                <option value="workspace-write">可写</option>
                <option value="none">完全控制</option>
              </select>
              <span className={styles.wizardHint}>限制员工对文件与命令的执行权限：只读 = 仅可读取；可写 = 可在工作区写入；完全控制 = 不受沙箱限制（最高权限）。</span>
            </label>
            <label className={styles.dialogLabel}>
              记忆范围
              <input className={styles.dialogInput} value={wMemory} placeholder="如：team-marketing（可空）" onChange={(e) => setWMemory(e.target.value)} />
              <span className={styles.wizardHint}>员工的记忆与知识边界。相同范围共享记忆，不同范围互相隔离。留空则使用默认记忆空间。</span>
            </label>
            <label className={styles.dialogLabel}>
              上下文模式
              <select className={styles.dialogInput} value={wContext} onChange={(e) => setWContext(e.target.value)}>
                <option value="fresh">全新（不带历史）</option>
                <option value="windowed">窗口（仅最近若干轮）</option>
                <option value="full">完整（带入全部历史）</option>
              </select>
              <span className={styles.wizardHint}>会话开场时带入的历史范围，决定员工是否继承此前轮次的对话。</span>
            </label>
          </div>
        )}

        {wizardError !== null && <div className={styles.chatError}>{wizardError}</div>}
        <div className={styles.dialogActions}>
          {wizardStep > 0 && (
            <button
              className={styles.btnGhost}
              type="button"
              disabled={wizardBusy}
              onClick={() => setWizardStep(wizardStep - 1)}
            >
              上一步
            </button>
          )}
          {wizardStep < WIZARD_STEPS.length - 1 ? (
            <button
              className={styles.btnPrimary}
              type="button"
              disabled={wizardStep === 0 && wName.trim() === ''}
              onClick={() => setWizardStep(wizardStep + 1)}
            >
              下一步
            </button>
          ) : (
            <button
              className={styles.btnPrimary}
              type="button"
              disabled={wizardBusy}
              onClick={() => void saveWizard(false)}
            >
              保存
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
