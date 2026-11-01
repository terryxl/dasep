/**
 * 左栏顶部「真人档案」头像卡（参考 GrokBot 首页左上）：
 *  - 中央一枚「外层渐变圆环抱着内层圆」的机器人图标（IconRobot），代表本机真人（你）；
 *  - 下方居中显示真人昵称，双击可改（落 localStorage，按本机偏好持久化）；
 *  - 右上角一枚渐圆钮（九宫格「入口」图标）：点击弹出「添加员工 / 创建群聊 / 会议室 /
 *    IM绑定 / 任务板」层 —— 是「入口」不是「新建」，所以不用加号。
 * 纯展示 + 本地持久化，不发任何 RPC。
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
}: {
  entries?: OwnerQuickEntry[]
  onPick?: (action: string) => void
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

  return (
    <div className={styles.ownerCard} ref={cardRef}>
      {/* 右上角：功能入口（原先是一枚「＋」—— 用户反馈不合适：这里不是「新建一个东西」，
          而是五个并列的功能入口（加员工 / 建群 / 会议室 / IM绑定 / 任务板），加号会让人
          以为是「新建当前项」。换成九宫格「入口」图标，语义对得上，视觉仍是同一枚渐变圆钮。 */}
      <button
        type="button"
        className={styles.ownerPlus}
        aria-label="更多功能"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title="更多功能"
        onClick={() => setMenuOpen((v) => !v)}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round">
          <rect x="4" y="4" width="6.4" height="6.4" rx="1.8" />
          <rect x="13.6" y="4" width="6.4" height="6.4" rx="1.8" />
          <rect x="4" y="13.6" width="6.4" height="6.4" rx="1.8" />
          <rect x="13.6" y="13.6" width="6.4" height="6.4" rx="1.8" />
        </svg>
      </button>

      {/* 加号弹层：添加员工 / 创建群聊 / 会议室 / IM绑定 / 任务板 */}
      {menuOpen && entries && entries.length > 0 && (
        <div className={styles.ownerMenu} role="menu">
          {entries.map((e) => (
            <button
              key={e.key}
              type="button"
              role="menuitem"
              className={styles.ownerMenuItem}
              onClick={() => {
                setMenuOpen(false)
                onPick?.(e.action)
              }}
            >
              <span className={styles.ownerMenuIcon} aria-hidden="true">{e.icon}</span>
              <span className={styles.ownerMenuLabel}>{e.label}</span>
            </button>
          ))}
        </div>
      )}

      {/* 机器人头像：外层品牌渐变圆环抱着内层圆（内层装机器人图标） */}
      <div className={styles.ownerAvatar} aria-hidden="true">
        <div className={styles.ownerAvatarInner}>
          <IconRobot />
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
