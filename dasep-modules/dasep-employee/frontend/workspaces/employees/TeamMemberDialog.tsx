/**
 * 群成员弹框（「…」→ 加人），2026-11-01 三次改版：
 *  - **成员选择与「创建群聊」表单完全一致**：一个多选下拉，勾上即入群、取消即退群，
 *    不再有「先选人 → 再点『添加』」的两段式（用户口径：直接多选就可以，不用先添加）；
 *  - 每次勾选变化只提交**差量**（新增走 teamAddMember、取消走 teamRemoveMember），
 *    不整表覆盖，因此不会误改 Lead / 真人成员；
 *  - **下方不再列「当前成员」清单**（用户口径：全部去掉）—— 多选框里已勾上的就是当前成员，
 *    再列一遍只是重复；总数仍显示在标题上，真人成员改「设置群聊」里管。
 *
 * 为什么仍然保留这个弹框、而不是全塞进「设置群聊」：那个表单是 teamUpsert 全量替换语义
 * （传 members 才替换、不传就跳过），日常「拉两个人进群」用它太重，还容易误改 Lead。
 */
import { useState } from 'react'
import { MultiSelectDropdown } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import { errText, type EmployeeRpc } from './shared'
import styles from './employees.module.scss'

/** 成员行视图（员工解析名字/岗位；真人成员只展示 userId，不在此移除）。 */
interface MemberRow {
  key: string
  name: string
  role: string
  isLead: boolean
  memberType: 'employee' | 'human'
  /** employee 型才有：员工 id（下拉受控值与差量提交都靠它）。 */
  employeeId: string | null
}

/** 把 TeamDetail.members 投影成展示行（员工名从 employees 里查，查不到回落 id）。 */
function toRows(team: TeamDetail, employees: readonly EmployeeDetail[]): MemberRow[] {
  const byId = new Map(employees.map((e) => [e.id, e] as const))
  return team.members.map((m) => {
    if (m.memberType === 'human') {
      const refId = m.userId ?? ''
      return { key: `human:${refId}`, name: refId === '' ? '真人成员' : refId, role: '真人', isLead: false, memberType: 'human' as const, employeeId: null }
    }
    const id = m.employeeId ?? ''
    const emp = byId.get(id)
    return {
      key: `employee:${id}`,
      name: emp?.name ?? id,
      role: emp?.role ?? '',
      isLead: team.leadEmployeeId === id,
      memberType: 'employee' as const,
      employeeId: id,
    }
  })
}

export default function TeamMemberDialog({
  team,
  employees,
  rpc,
  onClose,
  onChanged,
}: {
  team: TeamDetail
  employees: readonly EmployeeDetail[]
  rpc: EmployeeRpc
  onClose: () => void
  /** 成员变化后回调（父级刷新群列表里的人数）。 */
  onChanged: () => void
}) {
  const [detail, setDetail] = useState<TeamDetail>(team)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const rows = toRows(detail, employees)
  /** 当前在群的员工 id（下拉的受控值）。 */
  const memberIds = rows
    .map((r) => r.employeeId)
    .filter((id): id is string => id !== null && id !== '')

  /**
   * 下拉候选：全部在职员工 ∪ 已在群的员工（含已被停用的 —— 否则它们会从下拉里消失，
   * 既看不见也取消不掉）。
   */
  const byId = new Map(employees.map((e) => [e.id, e] as const))
  const candidateIds: string[] = []
  for (const e of employees) if (e.status === 'active') candidateIds.push(e.id)
  for (const id of memberIds) if (!candidateIds.includes(id) && byId.has(id)) candidateIds.push(id)
  const options = candidateIds
    .map((id) => byId.get(id))
    .filter((e): e is EmployeeDetail => e !== undefined)
    .map((e) => ({
      value: e.id,
      label: e.role !== null && e.role !== '' ? `${e.name} · ${e.role}` : e.name,
      description: e.persona ?? undefined,
      hint: e.status === 'active' ? undefined : '已停用',
      chipLabel: e.name,
    }))

  /**
   * 勾选变化 → 立刻按差量落库（与「创建群聊」里选成员的手感一致：选完就生效，没有再按一次「添加」）。
   * 串行执行：teamAddMember / teamRemoveMember 都返回最新 TeamDetail，逐步覆盖本地快照，
   * 中途失败则停在已成功的部分并把错误挂在弹框里（不会静默吞掉）。
   */
  const applySelection = async (nextIds: string[]) => {
    if (busy) return
    const added = nextIds.filter((id) => !memberIds.includes(id))
    const removed = memberIds.filter((id) => !nextIds.includes(id))
    if (added.length === 0 && removed.length === 0) return
    setBusy(true)
    setError(null)
    try {
      let next = detail
      for (const id of added) next = await rpc.teamAddMember(detail.id, { memberType: 'employee', employeeId: id })
      for (const id of removed) next = await rpc.teamRemoveMember(detail.id, 'employee', id)
      setDetail(next)
      onChanged()
    } catch (err) {
      setError(errText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles.dialogOverlay} role="presentation">
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="群成员">
        <div className={styles.dialogTitle}>
          <span className={styles.dlgDot} />
          <span className={styles.dlgTitleText}>
            群成员 · {detail.name}（{rows.length} 人）
          </span>
          <button type="button" className={styles.dlgClose} aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </div>

        {error !== null && <div className={styles.chatError}>{error}</div>}

        <div className={styles.dialogLabel}>
          成员（多选，勾选即入群、取消即退群）
          <MultiSelectDropdown
            options={options}
            value={memberIds}
            onChange={(next) => void applySelection(next)}
            placeholder={options.length === 0 ? '暂无在职员工——先创建数字员工' : '点选本群成员…'}
            searchPlaceholder="搜索员工名或岗位…"
          />
          <span className={styles.quotaHint}>改完即时生效；移出本群不会清掉他在这个群的长期记忆（删群才会）。</span>
        </div>

        <div className={styles.dialogActions}>
          <button type="button" className={styles.btnPrimary} onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  )
}
