/**
 * WorkspacePicker —— Chat 页底部「工作空间」按钮上方的下拉层。
 *
 * - 列表 = **最近使用过的工作空间**（DSH 真实数据：在该目录下创建过会话才算，
 *   见 `client.recentWorkspaces()`），按最近使用倒序，全部呈现；
 * - 可视区最多 6 行，超出由列表自身滚动（滚动条与聊天页一致，仅滚动时出现）；
 * - 每条：目录图标 + 名称 + 路径（路径紧跟名称之后，仅悬停该行时显示）；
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
import { ICONS } from '../icons'
import { workspacePathKey, type RecentWorkspace } from '../../dsh/client.ts'
import { useAutoScrollbar } from '../../hooks/useAutoScrollbar'
import styles from '../../styles/workspace-picker.module.scss'

/** 取路径最后一段作为展示名。 */
function baseName(p: string): string {
  const t = p.replace(/[\\/]+$/, '')
  return t.split(/[\\/]/).pop() || p
}

interface Props {
  /** 锚点按钮（「工作空间」按钮），浮层定位于其正上方。 */
  anchor: HTMLElement | null
  /** 最近使用过的工作空间（按最近使用倒序）。 */
  items: readonly RecentWorkspace[]
  /** 当前工作空间的目录路径：命中项右侧显示对号。 */
  currentPath: string | null
  /** 浮层层级：聊天窗默认 200；叠在设置弹窗（蒙层 z=900）里要传更高值。 */
  zIndex?: number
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
  onClose,
  onSelect,
  onCreateNew,
  onCreatePick,
}: Props) {
  const ref = useRef<HTMLDivElement>(null)
  // 列表滚动条：仅在滚动中出现（data-sb），与聊天历史区同一套行为
  const listRef = useAutoScrollbar<HTMLDivElement>()
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null)

  // 依据锚点按钮位置，把浮层底部贴到按钮上方 8px。
  useLayoutEffect(() => {
    if (!anchor) return
    const update = () => {
      const r = anchor.getBoundingClientRect()
      setPos({ left: r.left, bottom: window.innerHeight - r.top + 8 })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [anchor])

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
      style={{ position: 'fixed', left: pos.left, bottom: pos.bottom, zIndex: zIndex ?? 200 }}
    >
      <div className={styles.list} ref={listRef}>
        {items.length === 0 && (
          <div className={styles.empty}>暂无使用过的工作空间，点击下方创建</div>
        )}
        {items.map((w) => (
          <div key={w.path} className={styles.item} onClick={() => onSelect(w.path)}>
            <span className={styles.icon}>{ICONS['folder']}</span>
            <span className={styles.title}>{baseName(w.path)}</span>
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
