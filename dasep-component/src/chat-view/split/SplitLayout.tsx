import {
  useCallback,
  useRef,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import SplitPane from './SplitPane.tsx'
import SplitPaneBar from './SplitPaneBar.tsx'
import css from './split.module.scss'
import type { SplitTab, SplitTarget } from './types.ts'
import type { SplitWorkspaceApi } from './useSplitWorkspace.ts'

/**
 * 聊天页「左内容 + 右分屏」的布局骨架（壳 Chat 页、数字员工单聊/群聊共用）。
 *
 * 结构：两列各自纵向排列 —— 左列 = 宿主原有内容（标题栏 / tab / 历史 / 输入框），
 * 右列 = 分屏横条 / 分屏正文。两列顶栏同高（35px，含 1px 底边线），
 * 底边线因此在同一水平线上，看起来就是一条贯穿整窗的分隔线。
 *
 * 分屏正文在这里**静态**引入、不 lazy：组件包会被 vendor-shim 整体 re-export，
 * 若在这里 `lazy(() => import(...))`，动态 chunk 会挂到 shim 的导入图上，
 * 模块侧经 import map 取符号时容易拿到 {default} facade（组件导出变对象 → React #130）。
 * 正文体积本来就和 ChatHistory 同级，静态引入没有首屏代价问题。
 */

/** 拖拽时的最小宽度：分屏 280px、主区 360px。 */
const MIN_PANE = 280
const MIN_MAIN = 360

export default function SplitLayout({
  workspace,
  children,
  /** 左列是否作为「对话消息区」白名单容器（打 `data-dasep-chat-messages`）。 */
  scopeMain = true,
  mainClassName,
  className,
  style,
  renderCustom,
}: {
  /** `useSplitWorkspace()` 的返回值 —— 状态与动作全在公共 hook 里。 */
  workspace: SplitWorkspaceApi
  children: ReactNode
  scopeMain?: boolean
  mainClassName?: string
  className?: string
  style?: CSSProperties
  /** 自定义分屏正文（`kind:'custom'` 的 tab）：宿主业务侧渲染，公共层只透传。 */
  renderCustom?: (target: SplitTarget) => ReactNode
}) {
  const rowRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ startX: number; startW: number } | null>(null)

  /** 按下分隔条：记录起始宽度并捕获指针（拖动时即使移出元素也能收到 move）。 */
  const onSplitterDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    const pane = e.currentTarget.nextElementSibling as HTMLElement | null
    dragRef.current = { startX: e.clientX, startW: pane?.getBoundingClientRect().width ?? 0 }
    e.currentTarget.setPointerCapture(e.pointerId)
  }, [])

  /** 拖动：分屏宽度 = 起始宽度 + 鼠标向左的位移；两侧各留最小宽度。 */
  const onSplitterMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const d = dragRef.current
      const row = rowRef.current
      if (d === null || row === null) return
      const total = row.getBoundingClientRect().width
      const next = Math.min(
        Math.max(d.startW + (d.startX - e.clientX), MIN_PANE),
        Math.max(MIN_PANE, total - MIN_MAIN),
      )
      workspace.setWidth(next)
    },
    [workspace],
  )

  /** 松开：结束拖拽并释放指针捕获（指针已被释放属正常竞争，忽略即可）。 */
  const onSplitterUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current = null
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      // 指针已释放：拖拽收尾不必打断。
    }
  }, [])

  const bar: {
    tabs: SplitTab[]
    activeTabId: string | null
    target: SplitTarget | null
  } = {
    tabs: workspace.tabs,
    activeTabId: workspace.activeTabId,
    target: workspace.activeTarget,
  }

  return (
    <div className={className === undefined ? css.row : `${css.row} ${className}`} ref={rowRef} style={style}>
      {/* 分屏白名单：只有这一列里的「当前对话消息区」链接/文件才允许在右侧分屏打开。
          设置弹窗 / 市场 / 其他页都渲染在本列之外，分屏钩子据此直接走系统浏览器。 */}
      <div
        className={mainClassName === undefined ? css.main : `${css.main} ${mainClassName}`}
        {...(scopeMain ? { 'data-dasep-chat-messages': '1' } : {})}
      >
        {children}
      </div>
      {workspace.open && (
        <>
          {!workspace.full && (
            <div
              className={css.splitter}
              role="separator"
              aria-orientation="vertical"
              aria-label="拖动调整分屏宽度"
              title="拖动调整分屏宽度"
              onPointerDown={onSplitterDown}
              onPointerMove={onSplitterMove}
              onPointerUp={onSplitterUp}
              onPointerCancel={onSplitterUp}
              onDoubleClick={() => workspace.setWidth(null)}
            />
          )}
          <div
            className={workspace.full ? `${css.paneCol} ${css.paneFull}` : css.paneCol}
            style={
              workspace.full
                ? { width: '100%' }
                : workspace.width === null
                  ? undefined
                  : { width: `${workspace.width}px` }
            }
          >
            <SplitPaneBar
              tabs={bar.tabs}
              activeTabId={bar.activeTabId}
              target={bar.target}
              copied={workspace.copied}
              full={workspace.full}
              onSelectTab={workspace.setActiveTabId}
              onCloseTab={workspace.closeTab}
              onRefresh={workspace.refresh}
              onCopy={() => void workspace.copyContent()}
              onToggleFull={() => workspace.setFull(!workspace.full)}
            />
            {workspace.open && <SplitPane target={bar.target} refreshToken={workspace.refreshToken} onTextReady={workspace.onPaneTextReady} onOpenTarget={workspace.openTab} renderCustom={renderCustom} />}
          </div>
        </>
      )}
    </div>
  )
}
