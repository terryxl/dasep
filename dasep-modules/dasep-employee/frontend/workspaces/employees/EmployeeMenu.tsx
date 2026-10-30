/**
 * 员工行「…」弹层（需求：首行团队名、二行职责、随后每行一个操作按钮）。
 * fixed 定位 + Portal 到 body（抗侧栏滚动容器裁切与 transform 祖先），滚动/缩放跟随锚点。
 * 由 Sidebar 引用（弹层小而常驻，不参与懒加载切分）。
 */
import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { EmployeeDetail } from '@domain/index'
import styles from './employees.module.scss'

/** 悬浮弹层与锚点、视口边缘的间隙（px，与壳 MoreMenu 同款）。 */
const MENU_GAP = 4
const MENU_EDGE = 8

/** 按锚点算弹层坐标（视口坐标系，配 position: fixed 用；贴锚点右缘向左伸，放不下上翻，夹进视口）。 */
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

export type EmployeeMenuAction = 'rename' | 'msg' | 'toggle' | 'delete' | 'settings' | 'tasks' | 'pin'

export default function EmployeeMenu({
  anchor,
  emp,
  teamNames,
  pinned,
  onAction,
}: {
  anchor: HTMLElement | null
  emp: EmployeeDetail
  teamNames: string[]
  /** 当前是否已置顶（决定菜单文案：置顶 / 取消置顶）。 */
  pinned: boolean
  onAction: (action: EmployeeMenuAction) => void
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
    // capture=true：内层滚动容器滚动也能收到（与壳 MoreMenu 同款）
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
      data-emp-menu
      onClick={(e) => e.stopPropagation()}
    >
      <div className={styles.empMenuTeam} title={teamNames.join('、')}>
        {teamNames.length > 0 ? teamNames.join('、') : '未入组'}
      </div>
      {/* 职责副标题：超长省略号截断，悬浮 title 显示全文（与首行团队名同款原生 tooltip） */}
      <div className={styles.empMenuRole} title={emp.role ?? '（无角色描述）'}>
        {emp.role ?? '（无角色描述）'}
      </div>
      <div className={styles.empMenuDivider} />
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('pin')}>
        {pinned ? '取消置顶' : '置顶'}
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('rename')}>
        重命名
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('tasks')}>
        任务列表（跳任务板并过滤）
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('msg')}>
        新窗口中分配任务
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('toggle')}>
        {emp.status === 'active' ? '禁用员工' : '启用员工'}
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('settings')}>
        设置(权限、模型、技能等)
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('rename')}>
        设置团队
      </button>
      <button type="button" className={`${styles.empMenuBtn} ${styles.empMenuDanger}`} onClick={() => onAction('delete')}>
        删除当前员工
      </button>
    </div>,
    document.body,
  )
}
