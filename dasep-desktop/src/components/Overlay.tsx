/**
 * Overlay —— 全局蒙层底座（模态 / 全屏浮层都复用它，别再各写一份 backdrop）。
 *
 * 它做三件事：
 * 1. 一个 `position: fixed; inset: 0` 的全屏遮罩，盖住底下**所有**内容
 *    （浅色薄雾 `--scrim`，不压暗，见 overlay.module.scss）；
 * 2. 吃掉全部鼠标 / 滚轮 / 触摸事件 —— 背景彻底不可点，只能操作内容里的控件；
 * 3. 默认把内容居中（`centered={false}` 关掉，交给使用方自己定位）。
 * 也可以只当「一层遮罩」用（不传 children）——比如等系统原生文件夹选择器返回期间，
 * 应用窗口本身没被压住，就靠这层顶上。
 *
 * **默认点遮罩不关闭**：这是刻意的默认值——点页面不该误关弹窗，关闭交给内容
 * 自己的 ✕ / 取消按钮。确实需要「点外部关闭」时再传 `onBackdropClick`。
 *
 * Esc 也不在这里统一处理：各弹层的 Esc 语义不一样（比如目录浏览器里 Esc 先退回
 * 浏览态、再按才关闭），由内容自己监听，别在这里抢。
 *
 * 层级：`zIndex` 默认 900。页面上已有 55（放大聊天窗的 mask）、200（工作空间浮层），
 * 900 稳定压住它们；同页叠两层模态时给上层传更大的值。
 *
 * 滚动锁定：默认开（`lockScroll`），用引用计数支持多层叠加时不提前解锁。
 */

import { useEffect, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import styles from '../styles/overlay.module.scss'

/** 蒙层默认层级；叠层时给上层传更大的值。 */
export const OVERLAY_Z = 900

/** 同时挂载的蒙层数——只有全部卸载完才恢复页面滚动。 */
let mounted = 0
let previousOverflow = ''

interface Props {
  /** 蒙层内容；不传 = 纯遮罩（例如等系统原生选择器返回时，只给页面盖一层）。 */
  children?: ReactNode
  /** 层级，默认 `OVERLAY_Z`。 */
  zIndex?: number
  /** 内容是否居中，默认 true。 */
  centered?: boolean
  /** 点遮罩时的回调；**不传则点遮罩什么都不发生**（不会关闭）。 */
  onBackdropClick?: () => void
  /** 挂载期间是否锁住页面滚动，默认 true。 */
  lockScroll?: boolean
}

export default function Overlay({
  children,
  zIndex = OVERLAY_Z,
  centered = true,
  onBackdropClick,
  lockScroll = true,
}: Props) {
  useEffect(() => {
    if (!lockScroll) return
    if (mounted === 0) {
      previousOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
    }
    mounted += 1
    return () => {
      mounted -= 1
      if (mounted === 0) document.body.style.overflow = previousOverflow
    }
  }, [lockScroll])

  return createPortal(
    <div
      className={centered ? `${styles.overlay} ${styles.centered}` : styles.overlay}
      style={{ zIndex }}
      // 只有点在遮罩本身（不是内容）上才算「点外部」——内容里的点击一律不触发
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onBackdropClick?.()
      }}
    >
      {children}
    </div>,
    document.body,
  )
}
