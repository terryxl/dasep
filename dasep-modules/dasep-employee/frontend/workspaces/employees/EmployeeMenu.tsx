/**
 * 员工行「…」弹层（需求：首行员工名、二行群聊归属、三行职责，随后每行一个操作按钮）。
 * fixed 定位 + Portal 到 body（抗侧栏滚动容器裁切与 transform 祖先），滚动/缩放跟随锚点。
 * 由 Sidebar 引用（弹层小而常驻，不参与懒加载切分）。
 *
 * 菜单项**只服务员工**（与群聊 TeamMenu 严格分开，2026-11-01 用户反馈：员工菜单里混进过
 * 「设置群聊」且指向 rename，等于两条重命名）：
 *   置顶/取消置顶 · 重命名 · 任务列表 · 设置（权限/模型/技能）· 常驻职责 · 禁用/启用 · 删除当前员工
 * 群聊侧（团队名/成员数/编辑成员/删除群聊）一律在 TeamMenu.tsx，别往这里加。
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

export type EmployeeMenuAction =
  | 'rename'
  | 'msg'
  | 'toggle'
  | 'delete'
  | 'settings'
  | 'tasks'
  | 'pin'
  | 'routine'
  /** 跳到「群聊编辑页」（该员工所属群聊；成员/Lead/配额），非重命名。 */
  | 'teamSettings'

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
  /** 菜单标题 = 数字员工名；有昵称时「名字(昵称)」（与左栏/聊天里的喊法一致）。 */
  const displayName = emp.nickname !== null && emp.nickname !== '' ? `${emp.name}(${emp.nickname})` : emp.name
  /** 角色描述：空串/null 视为没有（整行不渲染）。 */
  const role = emp.role !== null && emp.role.trim() !== '' ? emp.role.trim() : null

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
      {/* 标题行 = 员工名（有昵称时「名字(昵称)」）。
          原先是群聊名、没有群聊就写「未入组」——那行对「这是谁」毫无信息量（用户 2026-11-01 反馈）。 */}
      <div className={styles.empMenuTeam} title={displayName}>
        {displayName}
      </div>
      {/* 群聊归属：有才显示，不再用「未入组」占位 */}
      {teamNames.length > 0 && (
        <div className={styles.empMenuRole} title={teamNames.join('、')}>
          群聊：{teamNames.join('、')}
        </div>
      )}
      {/* 职责副标题：无角色描述时整行不渲染（原先是「（无角色描述）」占位） */}
      {role !== null && (
        <div className={styles.empMenuRole} title={role}>
          {role}
        </div>
      )}
      <div className={styles.empMenuDivider} />
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('pin')}>
        {pinned ? '取消置顶' : '置顶'}
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('rename')}>
        重命名
      </button>
      {/* 设置群聊 = 打开「群聊编辑页」（成员 / Lead / 配额；不是重命名）。
          员工可能属多个群：父级挑群（Lead 优先 → 第一个）后跳页并 toast 说明打开了哪个。 */}
      {/* <button type="button" className={styles.empMenuBtn} onClick={() => onAction('teamSettings')}>
        设置群聊（成员 / Lead / 配额）
      </button> */}
      {/* <button type="button" className={styles.empMenuBtn} onClick={() => onAction('msg')}>
        新窗口中分配任务
      </button> */}
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('settings')}>
        设置（权限、模型、技能等）
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('tasks')}>
        任务列表（跳任务板并过滤）
      </button>
      {/* G1（2026-11-01）：常驻职责 —— 没人发话也自己开工（定时 / 事件） */}
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('routine')}>
        常驻职责（定时/事件自动开工）
      </button>
      <button type="button" className={styles.empMenuBtn} onClick={() => onAction('toggle')}>
        {emp.status === 'active' ? '禁用' : '启用'}
      </button>
      <button type="button" className={`${styles.empMenuBtn} ${styles.empMenuDanger}`} onClick={() => onAction('delete')}>
        删除
      </button>
    </div>,
    document.body,
  )
}
