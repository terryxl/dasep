/**
 * SlashMenu —— 聊天输入框打 `/` 或 `、` 时弹出的 slash 目录层。
 *
 * 数据来自 {@link useSlashCommands}（DSH `commands/list` + `skills/list`，
 * 见 hooks/useSlashCommands.ts）；本组件**只负责行怎么渲染与交互**：
 * - 「壳」在 {@link MentionPanel}（portal 定位、限宽、滚动、点面板不抢焦点、
 *   高亮行滚入可视区）——与 `@` 引用弹层共用同一套，改壳别改两处。
 * - 命名：`/name` 用等宽字体，后面跟一句话说明（超长省略）；命令额外显示输入提示。
 * - 键盘：↑/↓ 移动、Enter/Tab 选中、Esc 关闭 —— 键事件由 Composer 在
 *   textarea 上捕获后驱动（焦点始终留在输入框，见 Composer），本组件只消费
 *   `activeIndex` 并把鼠标悬停回写出去，键盘与鼠标共用同一套高亮。
 *
 * 过滤规则与触发符识别都在同目录的 `slash-menu.model.ts`（纯逻辑、可单测）：
 * 过滤沿用 DSH 官方菜单的「忽略大小写有序子序列、前缀优先」；触发符只在
 * 「草稿开头 / 空白之后 / 标点之后」生效，`/` 额外避开 URL（`//`、`https:/…`）。
 */

import { useEffect, useMemo } from 'react'
import { getDefaultLogger } from '@dasep-ai/common'
import { errorFields } from '../../services/log.ts'
const log = getDefaultLogger("dasep-ui.slash-menu")
import { ICONS } from "@dasep-ai/component"
import MentionPanel, { PanelNote, PanelRetry, panelStyles } from './MentionPanel'
import type { SlashGroup, SlashItem, SlashStatus } from '../../hooks/useSlashCommands.ts'
import styles from '../../styles/slash-menu.module.scss'

/** 每组用哪个图标：命令 = 闪电，技能 = 星芒，提示词 = 铅笔（文字模板），本机 = 房子。 */
const GROUP_ICON: Record<SlashGroup['kind'], string> = {
  command: 'bolt',
  skill: 'sparkles',
  prompt: 'pencil',
  local: 'house',
}

interface Props {
  /** 锚点：聊天窗口元素；弹层左边缘与它对齐，底边贴在它上方 8px。 */
  anchor: HTMLElement | null
  /** 已过滤的分组（技能在前、命令在后）。 */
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
  // 拍平行：把每行绑上它在整体顺序里的下标，鼠标悬停才能回报正确的 activeIndex。
  const rows = useMemo(() => {
    let index = 0
    return groups.map((group) => ({
      kind: group.kind,
      title: group.title,
      items: group.items.map((item) => ({ item, index: index++ })),
    }))
  }, [groups])

  const empty = groups.length === 0
  const loading = status === 'loading' && empty

  return (
    <MentionPanel anchor={anchor} ariaLabel="命令、技能与提示词" activeIndex={activeIndex} scrollKey={groups}>
      {loading && <PanelNote>正在读取 DSH 命令…</PanelNote>}

      {!loading && status === 'error' && (
        <PanelNote>
          <div className={panelStyles.noteBad}>{error ?? '读取失败'}</div>
          <PanelRetry onClick={onReload}>
            {ICONS['refresh']}重试
          </PanelRetry>
        </PanelNote>
      )}

      {!loading && status !== 'error' && empty && (
        <PanelNote>{status === 'ready' ? '没有匹配的命令' : '正在读取 DSH 命令…'}</PanelNote>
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
                <span className={styles.name}>/{item.label ?? item.name}</span>
                <span className={styles.desc}>
                  {item.userOnly && !item.local && <span className={styles.tag}>仅人工</span>}
                  {item.description}
                </span>
                {item.hint !== undefined && <span className={styles.hint}>{item.hint}</span>}
                {item.local && <span className={styles.tagLocal}>本地</span>}
              </div>
            ))}
          </div>
        ))}
    </MentionPanel>
  )
}
