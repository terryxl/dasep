/**
 * 左栏顶部「真人档案」头像卡（参考 GrokBot 首页左上）：
 *  - 中央一枚「外层渐变圆环抱着内层圆」的机器人图标（IconRobot），代表本机真人（你）；
 *  - 下方居中显示真人昵称，双击可改（落 localStorage，按本机偏好持久化）；
 *  - 右上角一枚好看的加号：点击弹出「添加员工 / 创建群聊 / 会议室 / IM绑定 / 任务板」层。
 * 纯展示 + 本地持久化，不发任何 RPC。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { IconRobot } from '@dasep-ai/component'
import styles from './employees.module.scss'

const NICK_KEY = 'dasep.employee.ownerNickname'
const DEFAULT_NICK = '我'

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
  const [nick, setNick] = useState(DEFAULT_NICK)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)
  // 加号弹层开关
  const [menuOpen, setMenuOpen] = useState(false)
  const cardRef = useRef<HTMLDivElement | null>(null)

  // 挂载即读本地昵称（无 / 空则回落默认「我」）
  useEffect(() => {
    try {
      const saved = localStorage.getItem(NICK_KEY)
      if (saved !== null && saved.trim() !== '') setNick(saved)
    } catch {
      /* 隐私模式等场景忽略 */
    }
  }, [])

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
    const next = draft.trim()
    const value = next === '' ? DEFAULT_NICK : next
    setNick(value)
    try {
      localStorage.setItem(NICK_KEY, value)
    } catch {
      /* 忽略写入失败 */
    }
    setEditing(false)
  }

  const cancel = () => {
    setEditing(false)
    setDraft('')
  }

  return (
    <div className={styles.ownerCard} ref={cardRef}>
      {/* 右上角：好看的加号（点击弹出新建层） */}
      <button
        type="button"
        className={styles.ownerPlus}
        aria-label="新建"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title="新建"
        onClick={() => setMenuOpen((v) => !v)}
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round">
          <path d="M12 5v14M5 12h14" />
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
