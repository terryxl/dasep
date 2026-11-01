/**
 * 群聊行「…」弹层（与员工行 EmployeeMenu 同款形态：fixed + Portal 到 body，抗侧栏裁切）。
 * 菜单项（2026-10-30 需求）：重命名（最上）/ 编辑 / 任务列表 / 删除群聊（危险项，父级二次确认）。
 */
import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { TeamDetail } from '@domain/index'
import styles from './employees.module.scss'

/** 悬浮弹层与锚点、视口边缘的间隙（px，与 EmployeeMenu 同款）。 */
const MENU_GAP = 4
const MENU_EDGE = 8

/** 按锚点算弹层坐标（与 EmployeeMenu#placeMenu 同算法）。 */
function placeMenu(anchor: HTMLElement, menu: HTMLElement): { top: number; left: number } {
  const a = anchor.getBoundingClientRect()
  const w = menu.offsetWidth
  const h = menu.offsetHeight
  const roomBelow = window.innerHeight - a.bottom - MENU_GAP - MENU_EDGE
  const roomAbove = a.top - MENU_GAP - MENU_EDGE
  const flip = h > roomBelow && roomAbove > roomBelow
  const rawTop = flip ? a.top - MENU_GAP - h : a.bottom + MENU_GAP
  const top = Math.max(MENU_EDGE, Math.min(rawTop, window.innerHeight - MENU_EDGE - h))
  const rawLeft = a.right - w
  const left = Math.max(MENU_EDGE, Math.min(rawLeft, window.innerWidth - MENU_EDGE - w))
  return { top, left }
}

export type TeamMenuAction = 'rename' | 'addMember' | 'edit' | 'tasks' | 'delete' | 'pin'

export default function TeamMenu({
  anchor,
  team,
  pinned,
  onAction,
}: {
  anchor: HTMLElement | null
  team: TeamDetail
  /** 当前是否已置顶（决定菜单文案：置顶 / 取消置顶）。 */
  pinned: boolean
  onAction: (action: TeamMenuAction) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)

  useLayoutEffect(() => {
    if (!anchor) return
    const update = () => {
      const menu = ref.current
      if (!menu) return
      setPos(placeMenu(anchor, menu))
    }
    update()
    // capture=true：内层滚动容器滚动也能收到（与 EmployeeMenu 同款）
    window.addEventListener('scroll', update, true)
    window.addEventListener('resize', update)
    return () => {
      window.removeEventListener('scroll', update, true)
      window.removeEventListener('resize', update)
    }
  }, [anchor])

  return createPortal(
    <div
      ref={ref}
      className={styles.empMenu}
      style={{
        position: 'fixed',
        right: 'auto',
        bottom: 'auto',
        top: pos ? pos.top : 0,
        left: pos ? pos.left : 0,
        visibility: pos ? 'visible' : 'hidden',
      }}
      data-team-menu
      onClick={(e) => e.stopPropagation()}
    >
      <div className={styles.empMenuTeam} title={team.name}>
        {team.name}（{team.members.length} 人）
      </div>
      <div className={styles.empMenuDivider} />
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('pin')}>
        {pinned ? '取消置顶' : '置顶'}
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('rename')}>
        重命名
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('addMember')}>
        成员（多选，勾上即入群 / 取消即退群）
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('edit')}>
        设置（成员 / Lead / 工作空间）
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('tasks')}>
        任务列表（跳任务板并过滤）
      </button>
      <button
        type="button"
        className={`${styles.empMenuBtn} ${styles.empMenuDanger}`}
        onClick={() => onAction('delete')}
      >
        删除群聊
      </button>
    </div>,
    document.body,
  )
}
