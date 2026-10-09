/**
 * SlashMenu —— 聊天输入框打 `/` 或 `、` 时弹出的 slash 目录层。
 *
 * 数据来自 {@link useSlashCommands}（DSH `commands/list` + `skills/list`，
 * 见 hooks/useSlashCommands.ts）；本组件**只负责呈现与交互**：
 * - 定位：左边缘与聊天窗口（`.composer`）对齐、底边贴在它上方 8px。
 *   `.composer` 有 `overflow: hidden`，直接在里面绝对定位会被裁掉，所以
 *   portal 到 body 用 fixed 定位（与 WorkspacePicker / ComposerPlus 同一套做法）。
 * - 命名：`/name` 用等宽字体，后面跟一句话说明（超长省略）；命令额外显示输入提示。
 * - 键盘：↑/↓ 移动、Enter/Tab 选中、Esc 关闭 —— 键事件由 Composer 在
 *   textarea 上捕获后驱动（焦点始终留在输入框，见 Composer），本组件只消费
 *   `activeIndex` 并把鼠标悬停回写出去，键盘与鼠标共用同一套高亮。
 * - 鼠标：`mousedown` 一律 `preventDefault`，避免点面板时把焦点从 textarea 抢走。
 *
 * 过滤规则与触发符识别都在同目录的 `slash-menu.model.ts`（纯逻辑、可单测）：
 * 过滤沿用 DSH 官方菜单的「忽略大小写有序子序列、前缀优先」；触发符只在
 * 「草稿开头 / 空白之后 / 标点之后」生效，`/` 额外避开 URL（`//`、`https:/…`）。
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ICONS } from '../icons'
import { useAutoScrollbar } from '../../hooks/useAutoScrollbar'
import type { SlashGroup, SlashItem, SlashStatus } from '../../hooks/useSlashCommands.ts'
import styles from '../../styles/slash-menu.module.scss'

/** 每组用哪个图标：命令 = 闪电，技能 = 星芒。 */
const GROUP_ICON: Record<SlashGroup['kind'], string> = {
  command: 'bolt',
  skill: 'sparkles',
}

interface Props {
  /** 锚点：聊天窗口元素；弹层左边缘与它对齐，底边贴在它上方 8px。 */
  anchor: HTMLElement | null
  /** 已过滤的分组（命令在前、技能在后）。 */
  groups: readonly SlashGroup[]
  /** 当前高亮项在拍平行里的下标（-1 = 无）。 */
  activeIndex: number
  status: SlashStatus
  error: string | null
  /** 选中一行（回车/点击）。 */
  onPick: (item: SlashItem) => void
  /** 鼠标移到某行 → 把高亮移过去（下标是拍平行的下标）。 */
  onHover: (index: number) => void
  /** 「重试」按钮。 */
  onReload: () => void
}

export default function SlashMenu({
  anchor,
  groups,
  activeIndex,
  status,
  error,
  onPick,
  onHover,
  onReload,
}: Props) {
  const listRef = useAutoScrollbar<HTMLDivElement>()
  const panelRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; bottom: number; width: number } | null>(null)

  // 定位：左边缘贴聊天窗口左侧，底边贴其上方 8px；宽度不超出聊天窗口。
  // ResizeObserver 兼顾窗口缩放与「放大聊天窗口」切换（后者不触发 window resize）。
  useLayoutEffect(() => {
    if (!anchor) return
    const update = () => {
      const r = anchor.getBoundingClientRect()
      setPos({
        left: r.left,
        bottom: window.innerHeight - r.top + 8,
        width: Math.min(560, Math.max(280, r.width)),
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
  }, [anchor])

  // 拍平行：把每行绑上它在整体顺序里的下标，鼠标悬停才能回报正确的 activeIndex。
  const rows = useMemo(() => {
    let index = 0
    return groups.map((group) => ({
      kind: group.kind,
      title: group.title,
      items: group.items.map((item) => ({ item, index: index++ })),
    }))
  }, [groups])

  // 高亮行始终滚进可视区（键盘连续按 ↓ 时列表要跟着走）
  useEffect(() => {
    const list = panelRef.current?.querySelector<HTMLElement>('[data-active="true"]')
    list?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, groups])

  if (!pos) return null

  const empty = groups.length === 0
  const loading = status === 'loading' && empty

  return createPortal(
    <div
      className={styles.panel}
      ref={panelRef}
      style={{ position: 'fixed', left: pos.left, bottom: pos.bottom, width: pos.width }}
      role="listbox"
      aria-label="命令与技能"
    >
      <div
        className={styles.list}
        ref={listRef}
        // 焦点始终留给 textarea：点列表不抢焦点。但**不能**连滚动条一起拦——
        // mousedown 落在内容盒右侧（垂直滚动条那一条）时放行，否则拖不动滚动条。
        onMouseDown={(e) => {
          const box = e.currentTarget.getBoundingClientRect()
          if (e.clientX - box.left <= e.currentTarget.clientWidth) e.preventDefault()
        }}
      >
        {loading && <div className={styles.note}>正在读取 DSH 命令…</div>}

        {!loading && status === 'error' && (
          <div className={styles.note}>
            <div className={styles.noteBad}>{error ?? '读取失败'}</div>
            <button className={styles.retry} onClick={onReload}>
              {ICONS['refresh']}重试
            </button>
          </div>
        )}

        {!loading && status !== 'error' && empty && (
          <div className={styles.note}>{status === 'ready' ? '没有匹配的命令' : '正在读取 DSH 命令…'}</div>
        )}

        {!loading &&
          rows.map((group) => (
            <div key={group.kind} className={styles.group}>
              <div className={styles.groupHead}>
                <span className={styles.groupIcon}>{ICONS[GROUP_ICON[group.kind]]}</span>
                {group.title}
              </div>
              {group.items.map(({ item, index }) => (
                <div
                  key={`${item.kind}:${item.name}`}
                  className={index === activeIndex ? `${styles.row} ${styles.rowOn}` : styles.row}
                  data-active={index === activeIndex}
                  onMouseMove={() => onHover(index)}
                  onClick={() => onPick(item)}
                  role="option"
                  aria-selected={index === activeIndex}
                >
                  <span className={styles.name}>/{item.name}</span>
                  <span className={styles.desc}>
                    {item.userOnly && <span className={styles.tag}>仅人工</span>}
                    {item.description}
                  </span>
                  {item.hint !== undefined && <span className={styles.hint}>{item.hint}</span>}
                </div>
              ))}
            </div>
          ))}
      </div>
    </div>,
    document.body,
  )
}
