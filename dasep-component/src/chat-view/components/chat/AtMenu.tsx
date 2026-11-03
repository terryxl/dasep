/**
 * AtMenu —— 聊天输入框打 `@` 时弹出的「引用工作区文件」层。
 *
 * 与 SlashMenu 共用外壳 {@link MentionPanel}（portal 定位、限宽滚动、焦点保护），
 * 本组件只管「文件行怎么渲染、选中做什么」。
 *
 * 行与交互对齐 DSH 官方 `dsh-client-ui-reference`（vendor packages/client/ui-reference）：
 * - 行 = 类型图标 + 名字（目录带尾斜杠）+ 所在目录（弱化，超长省略）；
 * - 目录行**两个动词**：点整行 = 选定这个目录（写入 `@dir/`，菜单收）；行尾箭头 /
 *   Tab = **下钻**（只改草稿里的路径、菜单留在原地继续往下），下钻后顶部出现面包屑，
 *   可以沿路径点回任意一层；
 * - 只列 DSH 给的候选，顺序也不动（后端已按相关度排好，前端再过滤只会漏项）。
 *
 * @module components/chat/AtMenu
 */

import { Fragment, useEffect, useMemo } from 'react'
import { getDefaultLogger } from '@dasep-ai/common'
import { errorFields } from '../../services/log.ts'
const log = getDefaultLogger("dasep-ui.at-menu")
import { ICONS } from "@dasep-ai/component"
import MentionPanel, { PanelNote, PanelRetry, panelStyles } from './MentionPanel'
import { atCrumbs, splitCandidatePath, type AtCandidate } from './at-menu.model'
import type { FileRefStatus } from '../../hooks/useFileReferences.ts'
import styles from '../../styles/at-menu.module.scss'

interface Props {
  /** 锚点：聊天窗口元素。 */
  anchor: HTMLElement | null
  /** 当前候选（已由后端排好序）。 */
  items: readonly AtCandidate[]
  /** 当前高亮项下标（-1 = 无）。 */
  activeIndex: number
  status: FileRefStatus
  error: string | null
  /** 当前这份列表是不是「下钻」得到的（决定要不要显示面包屑）。 */
  drilled: boolean
  /** 当前被列的路径文本（面包屑用）。 */
  query: string
  /** 当前 token 是否处于 `@"…` 引号打开态。 */
  quoted: boolean
  /** 选定一行：文件 → 写入 `@path`；目录 → 写入 `@dir/`。两种情况菜单都收起。 */
  onPick: (candidate: AtCandidate) => void
  /** 下钻到子目录（Tab / 行尾箭头）：菜单保持打开。 */
  onDrill: (candidate: AtCandidate) => void
  /** 点面包屑回退到某一层（mention 由 {@link atCrumbs} 算好）。 */
  onCrumb: (mention: string) => void
  /** 鼠标移到某行 → 回写高亮下标。 */
  onHover: (index: number) => void
  onReload: () => void
}

export default function AtMenu({
  anchor,
  items,
  activeIndex,
  status,
  error,
  drilled,
  query,
  quoted,
  onPick,
  onDrill,
  onCrumb,
  onHover,
  onReload,
}: Props) {
  // 手敲路径的人自带上下文，只有下钻才给面包屑（官方同款判断）
  const crumbs = useMemo(() => (drilled ? atCrumbs(query, quoted) : []), [drilled, query, quoted])

  const empty = items.length === 0
  const loading = status === 'loading' && empty

  return (
    <MentionPanel anchor={anchor} ariaLabel="引用工作区文件" activeIndex={activeIndex} scrollKey={items}>
      {crumbs.length > 0 && (
        <div className={styles.crumb}>
          {crumbs.map((crumb, index) => (
            <Fragment key={`${index}:${crumb.label}`}>
              {index > 0 && <span className={styles.crumbSep}>/</span>}
              {index === crumbs.length - 1 ? (
                <span className={styles.crumbCur}>{crumb.label}</span>
              ) : (
                <button type="button" className={styles.crumbBtn} onClick={() => onCrumb(crumb.mention)}>
                  {crumb.label}
                </button>
              )}
            </Fragment>
          ))}
        </div>
      )}

      {loading && <PanelNote>正在读取工作目录…</PanelNote>}

      {!loading && status === 'error' && (
        <PanelNote>
          <div className={panelStyles.noteBad}>{error ?? '读取失败'}</div>
          <PanelRetry onClick={onReload}>
            {ICONS['refresh']}重试
          </PanelRetry>
        </PanelNote>
      )}

      {!loading && status !== 'error' && empty && (
        <PanelNote>{status === 'ready' ? '没有匹配的文件' : '正在读取工作目录…'}</PanelNote>
      )}

      {!loading && !empty && (
        <div>
          <div className={styles.groupHead}>
            <span className={styles.groupIcon}>{ICONS['filetext']}</span>
            工作区文件
          </div>
          {items.map((item, index) => {
            const { name, parent } = splitCandidatePath(item.path)
            const directory = item.kind === 'directory'
            return (
              <div
                key={`${item.kind}:${item.path}`}
                className={index === activeIndex ? `${styles.row} ${styles.rowOn}` : styles.row}
                data-active={index === activeIndex}
                onMouseMove={() => onHover(index)}
                onClick={() => onPick(item)}
                role="option"
                aria-selected={index === activeIndex}
                title={item.path}
              >
                <span className={styles.rowIcon}>{ICONS[directory ? 'folder' : 'filetext']}</span>
                <span className={styles.name}>
                  {name}
                  {directory ? '/' : ''}
                </span>
                {parent !== '' && <span className={styles.parent}>{parent}</span>}
                {directory && (
                  <button
                    type="button"
                    className={styles.chev}
                    title="进入该目录（Tab）"
                    aria-label="进入该目录"
                    onClick={(e) => {
                      // 只下钻，不要触发整行的「选定」
                      e.stopPropagation()
                      onDrill(item)
                    }}
                  >
                    {ICONS['arrow']}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
    </MentionPanel>
  )
}
