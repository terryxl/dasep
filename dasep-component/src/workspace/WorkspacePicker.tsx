/**
 * WorkspacePicker —— Chat 页底部「工作空间」按钮上方的下拉层。
 *
 * - 列表 = **已登记的工作空间**（DSH 注册表：`workspace/create` 创建/登记过才算，
 *   见 `client.listWorkspaces()`），display order 新登记在前，全部呈现；
 * - 可视区最多 6 行，超出由列表自身滚动（滚动条与聊天页一致，仅滚动时出现）；
 * - 每条：目录图标 + 标题（登记时目录名，可被项目名覆盖）+ 路径（路径紧跟名称之后，
 *   仅悬停该行时显示）；
 * - 当前工作空间在行尾显示对号；
 * - 分隔线下方为两个图文动作：「创建新项目」「选择本地文件夹创建项目」；
 * - 点击历史项即设为当前；点击面板外部或按 Esc 关闭。
 *
 * 定位说明：`.composer` 设了 overflow:hidden，直接在其内部绝对定位会被裁剪，
 * 因此这里 portal 到 document.body，并按锚点按钮的 rect 以 fixed 定位到其正上方
 * （与「+」号弹层同一套做法）。
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ICONS, useAutoScrollbar } from '@dasep-ai/component'
import { workspacePathKey, type WorkspaceView } from '../hooks/workspaceHost.ts'
import styles from '../styles/workspace-picker.module.scss'

/** 浮层定位方式：`above` = 左缘贴按钮、向右展开（聊天窗底栏）；`top-left` = 右缘贴按钮、向左展开（设置弹窗内防右侧出界）。 */
export type WorkspacePickerPlacement = 'above' | 'below' | 'top-left'

interface Props {
  /** 锚点按钮（「工作空间」按钮），浮层定位于其正上方。 */
  anchor: HTMLElement | null
  /** 已登记的工作空间（DSH 注册表，新登记在前）。 */
  items: readonly WorkspaceView[]
  /** 当前工作空间的目录路径：命中项右侧显示对号。 */
  currentPath: string | null
  /** 浮层层级：聊天窗默认 200；叠在设置弹窗（蒙层 z=900）里要传更高值。 */
  zIndex?: number
  /**
   * 定位方式。都浮在锚点按钮正上方 8px，仅水平锚点不同：
   * 默认 `above` 左缘贴按钮左缘（向右展开）；`top-left` 右缘贴按钮右缘、向左展开，
   * 供设置弹窗里按钮靠右时使用，避免浮层顶出视口右侧。
   */
  placement?: WorkspacePickerPlacement
  onClose: () => void
  onSelect: (path: string) => void
  /** 创建新项目。 */
  onCreateNew: () => void
  /** 选择本地文件夹创建项目。 */
  onCreatePick: () => void
}

export default function WorkspacePicker({
  anchor,
  items,
  currentPath,
  zIndex,
  placement = 'above',
  onClose,
  onSelect,
  onCreateNew,
  onCreatePick,
}: Props) {
  const ref = useRef<HTMLDivElement>(null)
  // 列表滚动条：仅在滚动中出现（data-sb），与聊天历史区同一套行为
  const listRef = useAutoScrollbar<HTMLDivElement>()
  const [pos, setPos] = useState<{ left?: number; right?: number; top?: number; bottom?: number } | null>(null)

  // 定位：`above` 浮在锚点按钮正上方 8px；`below` 浮在按钮正下方 8px（自动化弹窗里按钮靠上，
  // 浮层向上会顶出弹窗/视口，需向下展开）；`top-left` 右缘贴按钮右缘向上展开（设置弹窗按钮靠右）。
  useLayoutEffect(() => {
    if (!anchor) return
    const update = () => {
      const r = anchor.getBoundingClientRect()
      if (placement === 'top-left') {
        setPos({ right: window.innerWidth - r.right, bottom: window.innerHeight - r.top + 8 })
        return
      }
      if (placement === 'below') {
        setPos({ left: r.left, top: r.bottom + 8 })
        return
      }
      setPos({ left: r.left, bottom: window.innerHeight - r.top + 8 })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [anchor, placement])

  // 点击面板与锚点以外的区域关闭。
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (ref.current?.contains(t) || anchor?.contains(t)) return
      onClose()
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [onClose, anchor])

  if (!pos) return null

  const currentKey = currentPath === null ? null : workspacePathKey(currentPath)

  return createPortal(
    <div
      className={styles.panel}
      ref={ref}
      style={{
        position: 'fixed',
        left: pos.left,
        right: pos.right,
        top: pos.top,
        bottom: pos.bottom,
        zIndex: zIndex ?? 200,
      }}
    >
      <div className={styles.list} ref={listRef}>
        {items.length === 0 && (
          <div className={styles.empty}>暂无已创建工作空间，点击下方创建</div>
        )}
        {items.map((w) => (
          <div key={w.workspaceId} className={styles.item} onClick={() => onSelect(w.path)}>
            <span className={styles.icon}>{ICONS['folder']}</span>
            <span className={styles.title}>{w.title || w.path.split(/[\\/]/).filter(Boolean).pop() || w.path}</span>
            <span className={styles.path}>{w.path}</span>
            {currentKey !== null && workspacePathKey(w.path) === currentKey && (
              <span className={styles.check}>{ICONS['check']}</span>
            )}
          </div>
        ))}
      </div>
      <div className={styles.footer}>
        <div className={styles.action} onClick={onCreateNew}>
          <span className={styles.actionIcon}>{ICONS['plus']}</span>
          <span className={styles.actionLabel}>创建新项目</span>
        </div>
        <div className={styles.action} onClick={onCreatePick}>
          <span className={styles.actionIcon}>{ICONS['folder']}</span>
          <span className={styles.actionLabel}>选择本地文件夹创建项目</span>
        </div>
      </div>
    </div>,
    document.body,
  )
}
