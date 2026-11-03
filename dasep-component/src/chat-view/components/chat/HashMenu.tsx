/**
 * HashMenu —— 聊天输入框打 `#` 时弹出的「业务系统表单」检索层。
 *
 * 检索对象 = **连接器（MCP）的表单入口** = 「全域数映」左树上的叶子。
 * ★ 数据来自 `hooks/useBusinessForms`（内部即 `data/reflect.ts#searchViews()`），
 * 与左树**共用同一个方法、同一棵树** ⇒ 这里搜得到的，左树一定看得到；反之亦然。
 *
 * 与 AtMenu 的关系：**外壳完全共用**（`MentionPanel` 负责 portal 定位 / 限宽滚动 / 焦点保护），
 * 行样式也直接复用 `at-menu.module.scss`（同一套 `名字 + 弱化尾注` 的读法）。
 * 差异只有两处：**没有下钻 / 面包屑**（表单是平的，没有层级好钻）、**行怎么展示**。
 *
 * 行展示口径（用户 2026-10-16 定）：**主名 = 表单**，后面弱化跟「**模块 · 系统**」；
 * 无模块层的系统（飞书 / 钉钉这类）只给系统 —— 见 `hash-menu.model.ts#splitViewHit`。
 * **行图标 = 所属系统的产品线矢量图标**（`systemIcons.tsx`；认不出的产品线有默认图标兜底）。
 *
 * @module components/chat/HashMenu
 */

import { useEffect } from 'react'
import { ICONS, systemIcon } from "@dasep-ai/component"
import { getDefaultLogger } from '@dasep-ai/common'
import { errorFields } from '../../services/log.ts'
const log = getDefaultLogger("dasep-ui.hash-menu")
// 行图标 = **该表单所属系统**的产品线图标（用友 / 金蝶 / 飞书 / 钉钉 / 企业微信 / OA，认不出回落默认）
import MentionPanel, { PanelNote, PanelRetry, panelStyles } from './MentionPanel'
import { splitViewHit, type LocatedView } from '@dasep-ai/common'
import type { FormRefStatus } from '../../hooks/useBusinessForms.ts'
import styles from '../../styles/at-menu.module.scss'

interface Props {
  /** 锚点：聊天窗口元素。 */
  anchor: HTMLElement | null
  /** 命中的表单（顺序 = 左树顺序，与 `searchViews()` 的输出一致）。 */
  items: readonly LocatedView[]
  /** 当前高亮项下标（-1 = 无）。 */
  activeIndex: number
  status: FormRefStatus
  error: string | null
  /** 选定一行：把 `#表单名` 写进草稿，菜单收起。 */
  onPick: (hit: LocatedView) => void
  /** 悬停行尾「数据引用」图标：跳全域数映对应表单页（不选中该行、菜单不关）。（2026-10-18） */
  onLocateView?: (hit: LocatedView) => void
  /** 鼠标移到某行 → 回写高亮下标。 */
  onHover: (index: number) => void
  onReload: () => void
}

export default function HashMenu({ anchor, items, activeIndex, status, error, onPick, onLocateView, onHover, onReload }: Props) {
  const empty = items.length === 0
  const loading = status === 'loading' && empty

  return (
    <MentionPanel anchor={anchor} ariaLabel="引用业务系统表单" activeIndex={activeIndex} scrollKey={items}>
      {loading && <PanelNote>正在读取业务系统表单…</PanelNote>}

      {!loading && status === 'error' && (
        <PanelNote>
          <div className={panelStyles.noteBad}>{error ?? '读取失败'}</div>
          <PanelRetry onClick={onReload}>
            {ICONS['refresh']}重试
          </PanelRetry>
        </PanelNote>
      )}

      {!loading && status !== 'error' && empty && (
        <PanelNote>{status === 'ready' ? '没有匹配的业务系统表单' : '正在读取业务系统表单…'}</PanelNote>
      )}

      {!loading && !empty && (
        <div>
          <div className={styles.groupHead}>
            <span className={styles.groupIcon}>{ICONS['db']}</span>
            业务系统表单
          </div>
          {items.map((hit, index) => {
            const { name, path } = splitViewHit(hit)
            return (
              <div
                key={hit.view.viewId}
                className={index === activeIndex ? `${styles.row} ${styles.rowOn}` : styles.row}
                data-active={index === activeIndex}
                onMouseMove={() => onHover(index)}
                onClick={() => onPick(hit)}
                role="option"
                aria-selected={index === activeIndex}
                title={`${name} ｜ ${path}`}
              >
                {/* ★ 图标 = 该表单**所属系统**的产品线图标 —— 让平铺列表里"这张表属于哪个系统"
                    不用读尾注就能扫出来。左树叶子仍用统一的「表单」图标：那里父级已挂了系统图标，
                    同系统内的叶子用同一图标反而更好读。 */}
                <span className={styles.rowIcon}>{systemIcon(hit.system.systemCode)}</span>
                <span className={styles.name}>{name}</span>
                <span className={styles.parent}>{path}</span>
                {/* 行尾「数据引用」：悬停才出现；点击跳全域数映那张表的列表页 —— 与聊天里
                    外部引用卡「回到数据源头」同一条通道（store/reflectLocate.ts），不触发选中。 */}
                {onLocateView !== undefined && (
                  <button
                    type="button"
                    className={styles.rowJump}
                    title="数据引用 · 到全域数映查看"
                    aria-label={`数据引用：到全域数映查看${name}`}
                    onClick={(e) => {
                      // 不让冒泡到行：行点击 = 选中表单写进草稿，两个动作互不干扰。
                      e.stopPropagation();
                      onLocateView(hit);
                    }}
                  >
                    {ICONS['link']}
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
