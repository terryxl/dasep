/**
 * MentionPanel —— 聊天输入框**触发符弹层**的公共外壳（`/` 命令技能、`@` 引用文件…）。
 *
 * 为什么抽出来：SlashMenu 与 AtMenu 的「壳」完全一样 —— portal 到 body 用 fixed 定位
 * （`.composer` 有 `overflow: hidden`，在里面绝对定位会被裁掉）、左边缘与聊天窗口对齐、
 * 底边贴其上方 8px、宽度受限、最多约 8 行后自身滚动、滚动条仅在滚动时出现、点面板不抢
 * 输入框焦点、高亮行始终滚进可视区。差异只在**行怎么渲染、选中做什么**，那部分留在
 * 各弹层自己手里（`children`）。后续再加 `#` 之类触发符弹层时，直接用这个壳即可。
 *
 * 键盘不在这里：焦点始终留在 textarea，键事件由 Composer 捕获后驱动 `activeIndex`，
 * 本组件只消费它并负责「滚到它」，鼠标悬停也由调用方回写同一个 `activeIndex`。
 *
 * @module components/chat/MentionPanel
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useAutoScrollbar } from '../../hooks/useAutoScrollbar'
import styles from '../../styles/mention-panel.module.scss'

interface Props {
  /** 锚点：聊天窗口元素；弹层左边缘与它对齐，底边贴在它上方 8px。 */
  anchor: HTMLElement | null
  /** 无障碍名（透传到 `role="listbox"`）。 */
  ariaLabel: string
  /** 当前高亮项在拍平行里的下标（-1 = 无）。 */
  activeIndex: number
  /** 行集合的标识：变化时即使下标没变也重新滚一次（换了候选列表）。 */
  scrollKey?: unknown
  /** 面板宽度上限（默认 560）。 */
  maxWidth?: number
  /** 面板内容：各行与「读取中/空/失败」占位都由调用方给。 */
  children: ReactNode
}

export default function MentionPanel({
  anchor,
  ariaLabel,
  activeIndex,
  scrollKey,
  maxWidth = 560,
  children,
}: Props) {
  const panelRef = useRef<HTMLDivElement>(null)
  const listEl = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; bottom: number; width: number } | null>(null)
  // 滚动条「仅滚动时出现」：ref 回调里顺带把元素记下来，供下面滚动高亮行用
  const attachScrollbar = useAutoScrollbar<HTMLDivElement>()
  const setList = useCallback(
    (el: HTMLDivElement | null) => {
      listEl.current = el
      attachScrollbar(el)
    },
    [attachScrollbar],
  )

  // 定位：左边缘贴聊天窗口左侧，底边贴其上方 8px；宽度不超出聊天窗口。
  // ResizeObserver 兼顾窗口缩放与「放大聊天窗口」切换（后者不触发 window resize）。
  useLayoutEffect(() => {
    if (!anchor) return
    const update = () => {
      const r = anchor.getBoundingClientRect()
      setPos({
        left: r.left,
        bottom: window.innerHeight - r.top + 8,
        width: Math.min(maxWidth, Math.max(280, r.width)),
      })
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(anchor)
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [anchor, maxWidth])

  // 高亮行始终滚进可视区（键盘连续按 ↓ 时列表要跟着走）
  useEffect(() => {
    const list = listEl.current?.querySelector<HTMLElement>('[data-active="true"]')
    list?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, scrollKey])

  if (!pos) return null

  return createPortal(
    <div
      className={styles.panel}
      ref={panelRef}
      style={{ position: 'fixed', left: pos.left, bottom: pos.bottom, width: pos.width }}
      role="listbox"
      aria-label={ariaLabel}
      data-mention-panel=""
    >
      <div
        className={styles.list}
        ref={setList}
        // 焦点始终留给 textarea：点列表不抢焦点。但**不能**连滚动条一起拦——
        // mousedown 落在内容盒右侧（垂直滚动条那一条）时放行，否则拖不动滚动条。
        onMouseDown={(e) => {
          const box = e.currentTarget.getBoundingClientRect()
          if (e.clientX - box.left <= e.currentTarget.clientWidth) e.preventDefault()
        }}
      >
        {children}
      </div>
    </div>,
    document.body,
  )
}

/** 外壳自带的状态占位（读取中 / 空），与两个弹层共用一套样式。 */
export function PanelNote({ children, bad = false }: { children: ReactNode; bad?: boolean }) {
  return <div className={bad ? `${styles.note} ${styles.noteBad}` : styles.note}>{children}</div>
}

/** 「重试」按钮（失败态里用）。 */
export function PanelRetry({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button className={styles.retry} onClick={onClick}>
      {children}
    </button>
  )
}

/** 面板内统一的行类名（各弹层渲染行时取用，保证 p 间距/圆角一致）。 */
export const panelStyles = styles
