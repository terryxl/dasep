/**
 * 左栏顶部「真人档案」头像卡（参考 GrokBot 首页左上）：
 *  - 中央一枚「外层渐变圆环抱着内层圆」的机器人图标（IconRobot），代表本机真人（你）；
 *  - 右上角一枚九宫格「入口」图标：点击弹出「添加员工 / 创建群聊 / 会议室 /
 *    IM绑定 / 任务板」层 —— 是「入口」不是「新建」，所以不用加号；
 *  - 待办小红点（2026-11-30 用户口径）：**右上两处** —— 九宫格按钮上一枚、弹层里
 *    「任务板」项上一枚。数字 = 待派发 + 待授权 + 待验收 + 待答复（都是「人不点头活儿就停」）。
 *    原先挂在头像右下角的任务板角标已整块删除：它飘在头像外、压「我」字，位置总不对。
 *  - 下方居中显示真人昵称，双击可改（落 localStorage，按本机偏好持久化）。
 * 除待办小红点数量由父级下发外，其余为纯展示 + 本地持久化，不发任何 RPC。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { IconRobot } from '@dasep-ai/component'
import styles from './employees.module.scss'
import { useOwnerNickname, setOwnerNickname } from './lib/ownerProfile'

/** 加号弹层的一项（图标 + 文案 + 动作 key）。 */
export interface OwnerQuickEntry {
  key: string
  icon: ReactNode
  label: string
  action: string
}

export default function OwnerProfile({
  entries,
  onPick,
  pendingReviewCount = 0,
  pendingDispatchCount = 0,
  pendingApprovalCount = 0,
  pendingAskCount = 0,
}: {
  entries?: OwnerQuickEntry[]
  onPick?: (action: string) => void
  /** 待验收任务数（并入右上待办小红点）。 */
  pendingReviewCount?: number
  /** 待派发任务数（Lead 提了草案、等真人点头；并入右上待办小红点）。 */
  pendingDispatchCount?: number
  /** 待授权数（员工执行中卡在工具授权上；并入右上待办小红点）。 */
  pendingApprovalCount?: number
  /** 待答复的求助数（员工卡住、明确在等真人回话；并入右上待办小红点）。 */
  pendingAskCount?: number
}) {
  // 昵称统一走 lib/ownerProfile（localStorage 持久化 + 全局订阅）：改了之后群聊 / 单聊发送者名即时生效。
  const nick = useOwnerNickname()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)
  // 加号弹层开关
  const [menuOpen, setMenuOpen] = useState(false)
  const cardRef = useRef<HTMLDivElement | null>(null)

  // 进入编辑态即聚焦并全选
  useEffect(() => {
    if (editing) {
      const el = inputRef.current
      if (el) {
        el.focus()
        el.select()
      }
    }
  }, [editing])

  // 点击弹层外 / Esc 关闭（mousedown 防止「点菜单项又触发 document click」抖动）
  useEffect(() => {
    if (!menuOpen) return
    const onDoc = (e: MouseEvent) => {
      if (cardRef.current && !cardRef.current.contains(e.target as Node)) setMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [menuOpen])

  const beginEdit = () => {
    setDraft(nick)
    setEditing(true)
  }

  const commit = () => {
    // 落库 + 全局广播：群聊 / 单聊的发送者名会即时跟着变。
    setOwnerNickname(draft)
    setEditing(false)
  }

  const cancel = () => {
    setEditing(false)
    setDraft('')
  }

  // 四类待办合成一个数字：都是「人不点就卡住」的态 ——
  //   待派发 = 开工前（这活要不要派人）、待答复 = 执行中（他卡在一句话上）、
  //   待授权 = 执行中（这一步要不要允许）、待验收 = 结算前。
  // 分开放四个角标谁也看不清总数；tooltip 里再说清是哪几类、各多少条。
  const pending = pendingReviewCount + pendingDispatchCount + pendingApprovalCount + pendingAskCount
  const parts: string[] = []
  if (pendingDispatchCount > 0) parts.push(`${pendingDispatchCount} 条待派发`)
  if (pendingAskCount > 0) parts.push(`${pendingAskCount} 条待答复`)
  if (pendingApprovalCount > 0) parts.push(`${pendingApprovalCount} 条待授权`)
  if (pendingReviewCount > 0) parts.push(`${pendingReviewCount} 条待验收`)
  const boardTitle =
    pending > 0
      ? `任务板：${parts.join(' · ')}，都等你点头（派发确认不点头员工不开工，求助不答他就白等，授权超时按拒绝处理，验收通过才结算）`
      : '任务板：查看进行中 / 待派发 / 待答复 / 待验收 / 历史任务'

  return (
    <div className={styles.ownerCard} ref={cardRef}>
      {/* 右上角：功能入口（原先是一枚「＋」—— 用户反馈不合适：这里不是「新建一个东西」，
          而是五个并列的功能入口（加员工 / 建群 / 会议室 / IM绑定 / 任务板），加号会让人
          以为是「新建当前项」。换成九宫格「入口」图标，语义对得上，视觉仍是同一枚渐变圆钮。
          待办小红点挂这里：不点开弹层也能看见「有事等你」。 */}
      <button
        type="button"
        className={styles.ownerPlus}
        aria-label={pending > 0 ? `更多功能，${pending} 条待办` : '更多功能'}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title={menuOpen ? '更多功能' : boardTitle}
        onClick={() => setMenuOpen((v) => !v)}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round">
          <rect x="4" y="4" width="6.4" height="6.4" rx="1.8" />
          <rect x="13.6" y="4" width="6.4" height="6.4" rx="1.8" />
          <rect x="4" y="13.6" width="6.4" height="6.4" rx="1.8" />
          <rect x="13.6" y="13.6" width="6.4" height="6.4" rx="1.8" />
        </svg>
        {pending > 0 && (
          <span className={styles.ownerPlusDot} aria-hidden="true">
            {pending > 99 ? '99+' : pending}
          </span>
        )}
      </button>

      {/* 弹层：添加员工 / 创建群聊 / 会议室 / IM绑定 / 任务板。
          任务板那项右侧再挂一枚同口径小红点——弹层打开时依然能看见待办数。 */}
      {menuOpen && entries && entries.length > 0 && (
        <div className={styles.ownerMenu} role="menu">
          {entries.map((e) => (
            <button
              key={e.key}
              type="button"
              role="menuitem"
              className={styles.ownerMenuItem}
              title={e.action === 'board' ? boardTitle : undefined}
              onClick={() => {
                setMenuOpen(false)
                onPick?.(e.action)
              }}
            >
              <span className={styles.ownerMenuIcon} aria-hidden="true">{e.icon}</span>
              <span className={styles.ownerMenuLabel}>{e.label}</span>
              {e.action === 'board' && pending > 0 && (
                <span className={styles.ownerMenuDot} aria-hidden="true">
                  {pending > 99 ? '99+' : pending}
                </span>
              )}
            </button>
          ))}
        </div>
      )}

      {/* 机器人头像（2026-11-30：右下角任务板角标已整块删除，入口只留右上九宫格）。 */}
      <div className={styles.ownerAvatarWrap}>
        <div className={styles.ownerAvatar} aria-hidden="true">
          <div className={styles.ownerAvatarInner}>
            <IconRobot />
          </div>
        </div>
      </div>

      {/* 昵称：居中，双击进入编辑；失焦 / 回车保存，Esc 取消 */}
      {editing ? (
        <input
          ref={inputRef}
          className={styles.ownerNameEditing}
          value={draft}
          maxLength={20}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commit()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              cancel()
            }
          }}
        />
      ) : (
        <div className={styles.ownerName} title="双击修改昵称" onDoubleClick={beginEdit}>
          {nick}
        </div>
      )}
    </div>
  )
}
