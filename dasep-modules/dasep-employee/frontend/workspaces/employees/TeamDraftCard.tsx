/**
 * 一句话建团队 · 草案确认卡（2026-11-09）。
 *
 * 安全边界：**只有点「确认创建」才会写库**。生成草案、渲染卡片、改名都不碰数据库；
 * 提交走后端 `employee/teamProvision`，服务端再校验一次并在单事务里落库。
 *
 * 独立于 DSH 事件流渲染（挂在输入框上方），因此不依赖 mockUi 注册表 / 工具结果帧，
 * 也不会因为会话刷新而丢状态。样式用内联中性色，明暗主题都能读。
 */
import { useState, type CSSProperties } from 'react'
import type { TeamDraft, TeamProvisionResult } from '@domain/index'
import { useEmployeeRpc } from './services/employee.rpc'

export interface TeamDraftCardProps {
  draft: TeamDraft
  /** 取消 = 把原文放回输入框，让用户改需求重新生成（不写库）。 */
  onCancel: () => void
  onConfirmed: (result: TeamProvisionResult) => void
  /**
   * 2026-11-13：提交（teamProvision）失败时除了卡片内红字，还要把报错写进管家回复气泡，
   * 让这一轮在历史里也留下明确/通用描述（用户口径：所有报错都要捕捉并输出）。
   */
  onError?: (message: string) => void
}

const box: CSSProperties = {
  border: '1px solid rgba(128,128,128,.35)',
  background: 'rgba(128,128,128,.07)',
  borderRadius: 10,
  padding: '12px 14px',
  margin: '0 0 10px',
  fontSize: 13,
  lineHeight: 1.6,
  color: 'inherit',
}
const row: CSSProperties = {
  display: 'flex',
  gap: 8,
  alignItems: 'baseline',
  padding: '5px 0',
  borderTop: '1px solid rgba(128,128,128,.18)',
}
const btn: CSSProperties = {
  border: '1px solid rgba(128,128,128,.4)',
  background: 'transparent',
  color: 'inherit',
  borderRadius: 6,
  padding: '5px 14px',
  cursor: 'pointer',
  fontSize: 13,
}

/** 与后端 `TEAM_PROMPT_MAX_CHARS` 对齐（2026-11-25） */
const TEAM_PROMPT_MAX = 2000

export function TeamDraftCard({ draft, onCancel, onConfirmed, onError }: TeamDraftCardProps) {
  const rpc = useEmployeeRpc()
  const [teamName, setTeamName] = useState(draft.teamName)
  // 2026-11-25：群级提示词（本群设定）——草案没给就留空，确认前可在这里改/补/清空。
  const [teamPrompt, setTeamPrompt] = useState(draft.teamPrompt ?? '')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const confirm = async () => {
    if (submitting) return
    setSubmitting(true)
    setError(null)
    try {
      const trimmedPrompt = teamPrompt.trim()
      const result = await rpc.teamProvision({
        ...draft,
        teamName: teamName.trim() || draft.teamName,
        ...(trimmedPrompt === '' ? {} : { teamPrompt: trimmedPrompt }),
      })
      onConfirmed(result)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      // 卡片可以随时被关掉/切走，报错必须同步进持久化的管家回复气泡。
      onError?.(message)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div style={box} data-testid="team-draft-card">
      <div style={{ fontWeight: 500, marginBottom: 6 }}>团队草案 · 待你确认</div>
      {draft.business !== '' && (
        <div style={{ opacity: .7, marginBottom: 8, wordBreak: 'break-all' }}>
          依据：{draft.business.length > 120 ? `${draft.business.slice(0, 120)}…` : draft.business}
        </div>
      )}
      <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <span style={{ flex: '0 0 auto', opacity: .8 }}>团队名</span>
        <input
          aria-label="团队名"
          value={teamName}
          maxLength={40}
          onChange={(e) => setTeamName(e.target.value)}
          style={{
            flex: 1, minWidth: 0, padding: '4px 8px', fontSize: 13,
            border: '1px solid rgba(128,128,128,.4)', borderRadius: 6,
            background: 'transparent', color: 'inherit',
          }}
        />
      </label>
      <label style={{ display: 'block', marginBottom: 10 }}>
        <div style={{ opacity: .8, marginBottom: 4 }}>本群设定（全员共读，可留空）</div>
        <textarea
          aria-label="本群设定"
          data-testid="team-draft-prompt"
          value={teamPrompt}
          maxLength={TEAM_PROMPT_MAX}
          rows={4}
          placeholder="只写四类事实与边界：服务对象（哪家店/什么客群）/ 数据口径（营业额、菜品命名…）/ 权限与发布（谁能发布、谁能改价）/ 交付去处（发哪个群、交给谁）"
          onChange={(e) => setTeamPrompt(e.target.value)}
          style={{
            width: '100%', minWidth: 0, padding: '6px 8px', fontSize: 12, lineHeight: 1.55,
            border: '1px solid rgba(128,128,128,.4)', borderRadius: 6,
            background: 'transparent', color: 'inherit', resize: 'vertical',
            fontFamily: 'inherit',
          }}
        />
        <div style={{ opacity: .55, fontSize: 11, marginTop: 2 }}>
          {teamPrompt.trim().length} / {TEAM_PROMPT_MAX} · 岗位方法论请写在员工 Persona，别写这里
        </div>
      </label>
      <div style={{ opacity: .8, marginBottom: 4 }}>拟创建 {draft.employees.length} 名数字员工：</div>
      <div style={{ maxHeight: 220, overflowY: 'auto' }}>
        {draft.employees.map((e) => (
          <div key={e.key} style={row}>
            <span style={{ fontWeight: 500, flex: '0 0 88px' }}>{e.name}</span>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ opacity: .85 }}>{e.role}</span>
              <br />
              <span style={{ opacity: .6, fontSize: 12 }}>
                技能 {e.skills.length ? e.skills.join('、') : '无'} · 能力 {e.capabilities.length} 项 · {e.sandboxMode}
              </span>
            </span>
          </div>
        ))}
      </div>
      <div style={{ opacity: .7, fontSize: 12, marginTop: 8 }}>
        内置管家会自动进群并担任协调者（Lead），不占上面的员工名额。确认后一次性创建员工、绑定技能与权限、建群并拉人。
      </div>
      {error !== null && <div style={{ color: '#e24b4a', marginTop: 8 }}>创建失败：{error}</div>}
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 }}>
        <button type="button" style={btn} onClick={onCancel} disabled={submitting}>再改改</button>
        <button
          type="button"
          data-testid="team-draft-confirm"
          style={{ ...btn, borderColor: 'rgba(29,158,117,.8)', opacity: submitting ? .6 : 1 }}
          onClick={() => { void confirm() }}
          disabled={submitting}
        >
          {submitting ? '创建中…' : '确认创建'}
        </button>
      </div>
    </div>
  )
}
