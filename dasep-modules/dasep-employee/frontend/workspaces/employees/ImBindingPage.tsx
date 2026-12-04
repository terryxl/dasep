/**
 * IM 绑定（右侧区域独立视图；任务 tab「IM绑定」入口打开）。
 *
 * 2026-10-30 改版（用户口径）：
 *   1. **一个下拉框管所有目标**：`默认` → `群聊` 分组 → `员工` 分组（不再分「维度 + 目标」两段）；
 *      「默认」= 不建立绑定，外部消息按名字 / 昵称找员工（`小丽，帮我…` → 直达小丽）；
 *   2. 通道选择下沉到面板里做成**标签**（微信 / QQ），页面只负责挑目标；
 *   3. 不再手填 channel_id，改成**扫码**（QR 由面板出）；
 *   4. 版式与「新建数字员工」页一致（pageForm + dialogLabel + dialogInput）。
 */
import { useMemo, useState } from 'react'
import { ICONS } from '@dasep-ai/component'
import type { EmployeeDetail, TeamDetail } from '@domain/index'
import { employeeDisplayName, type EmployeeRpc } from './shared'
import { ImBindingPanel, type ImBindTarget } from './ImBindingPanel'
import styles from './employees.module.scss'

/** 下拉值编码：空串 = 默认（不绑定）；其余 `team:<id>` / `employee:<id>`。 */
const DEFAULT_VALUE = ''

function decodeTarget(value: string, teams: TeamDetail[], employees: EmployeeDetail[]): ImBindTarget | null {
  if (value === DEFAULT_VALUE) return null
  const sep = value.indexOf(':')
  if (sep < 0) return null
  const kind = value.slice(0, sep)
  const id = value.slice(sep + 1)
  if (kind === 'team') {
    const team = teams.find((t) => t.id === id)
    return team === undefined ? null : { kind: 'team', id: team.id, name: team.name }
  }
  if (kind === 'employee') {
    const emp = employees.find((e) => e.id === id)
    return emp === undefined ? null : { kind: 'employee', id: emp.id, name: emp.name }
  }
  return null
}

export default function ImBindingPage({ teams, employees, rpc }: {
  teams: TeamDetail[]
  employees: EmployeeDetail[]
  rpc: EmployeeRpc
}) {
  const [value, setValue] = useState<string>(DEFAULT_VALUE)
  const target = useMemo(() => decodeTarget(value, teams, employees), [value, teams, employees])
  /** 默认档示例里用的「喊得到的名字」：优先取第一个有昵称的员工。 */
  const demoName = useMemo(() => {
    const withNick = employees.find((e) => typeof e.nickname === 'string' && e.nickname.trim() !== '')
    return withNick?.nickname?.trim() ?? employees[0]?.name ?? '小丽'
  }, [employees])

  return (
    <aside className={styles.chatPanel}>
      <div className={styles.chatHead}>
        <span className={styles.chatAvatar} aria-hidden="true">{ICONS['link']}</span>
        <span className={styles.chatTitle}>IM 绑定</span>
      </div>
      <div className={styles.pageForm}>
        <label className={styles.dialogLabel}>
          绑定到（默认 = 不绑定；群聊在前、员工在后）
          <select
            className={styles.dialogInput}
            value={value}
            onChange={(e) => setValue(e.target.value)}
          >
            <option value={DEFAULT_VALUE}>默认（不绑定：外部用户喊名字即可直达员工）</option>
            {teams.length > 0 ? (
              <optgroup label="群聊">
                {teams.map((t) => (
                  <option key={t.id} value={`team:${t.id}`}>{t.name}</option>
                ))}
              </optgroup>
            ) : null}
            {employees.some((e) => e.status === 'active') ? (
              <optgroup label="员工">
                {employees.filter((e) => e.status === 'active').map((e) => (
                  <option key={e.id} value={`employee:${e.id}`}>
                    {employeeDisplayName(e, e.id)}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </select>
        </label>

        <div className={styles.imHint}>
          {target === null
            ? `默认档不写入任何绑定：外部用户 / 群发来的消息按「名字 · 昵称」匹配员工 —— 例如「${demoName}，帮我整理报价单」会直接落到 ${demoName} 的会话里，不必 @、不必记 id；一个都没匹配上才回引导文案。`
            : `扫码连接后，该通道的新会话会绑定到${target.kind === 'team' ? '群聊' : '员工'}「${target.name}」；解绑后外部消息回到引导文案。`}
        </div>

        <ImBindingPanel rpc={rpc} target={target} />
      </div>
    </aside>
  )
}
