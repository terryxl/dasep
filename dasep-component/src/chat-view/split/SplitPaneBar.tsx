import { createRpcClient } from '../services/client.ts'
import {
  ChatPaneIconCheck,
  ChatPaneIconClose,
  ChatPaneIconCopy,
  ChatPaneIconExternal,
  ChatPaneIconFolder,
  ChatPaneIconFull,
  ChatPaneIconRefresh,
} from '../../components/chatPaneIcons.tsx'
import css from './split.module.scss'
import { splitTabLabel, splitTabTitle, type SplitTab, type SplitTarget } from './types.ts'

const rpc = createRpcClient()

/**
 * 分屏「横条」：结构 = [tab tab tab …] [目录 / 刷新 / 复制 / 系统打开 / 全屏]。
 * 「目录」按钮对文件 tab = 打开所在目录并选中文件，对目录 tab = 直接进入该目录（2026-12-03）。
 *
 * 高度 35px，与聊天标题栏同高：两列的底边线因此在同一水平线上，看起来是一条贯穿整窗的分隔线。
 * tab 条占满剩余宽度并横向滚动；全屏按钮贴最右（展开/收起按钮在宿主标题栏与最左 tab 上）。
 */
export default function SplitPaneBar({
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  target,
  copied,
  onRefresh,
  onCopy,
  full,
  onToggleFull,
}: {
  tabs: SplitTab[]
  activeTabId: string | null
  onSelectTab: (id: string) => void
  onCloseTab: (id: string) => void
  target: SplitTarget | null
  copied: boolean
  onRefresh: () => void
  onCopy: () => void
  full: boolean
  onToggleFull: () => void
}) {
  /** 文件 tab → 资源管理器定位到该文件；目录 tab → 直接进入该目录。不做失败提示（与壳 Chat 页一致，只留痕）。 */
  const revealActive = (): void => {
    if (target === null || (target.kind !== 'file' && target.kind !== 'folder')) return
    void rpc.revealPath(target.path).catch(() => undefined)
  }

  /** 文件 → 系统默认程序按行打开；网址 → 强制系统浏览器（绕开分屏钩子，避免自己套自己）。 */
  const openSystem = (): void => {
    if (target === null) return
    if (target.kind === 'file') {
      void rpc.openFileAtLine(target.path, target.line).catch(() => undefined)
      return
    }
    const bridge = (window as unknown as { __dasepOpenExternalSystem?: (u: string) => Promise<boolean> })
      .__dasepOpenExternalSystem
    if (target.kind === 'url' && typeof bridge === 'function') void bridge(target.url)
  }

  return (
    <div className={css.paneHead} data-selectable>
      <div className={css.tabStrip} role="tablist" aria-label="分屏标签">
        {tabs.map((t) => {
          const active = t.id === activeTabId
          return (
            <div
              key={t.id}
              role="tab"
              aria-selected={active}
              className={active ? `${css.tab} ${css.tabOn}` : css.tab}
              title={splitTabTitle(t.target)}
              onClick={() => onSelectTab(t.id)}
            >
              <span className={css.tabName}>{splitTabLabel(t.target)}</span>
              <button
                type="button"
                className={css.tabClose}
                aria-label="关闭此标签"
                title="关闭此标签"
                onClick={(e) => {
                  e.stopPropagation()
                  onCloseTab(t.id)
                }}
              >
                <ChatPaneIconClose />
              </button>
            </div>
          )
        })}
      </div>
      <div className={css.paneActions}>
        {target !== null && (target.kind === 'file' || target.kind === 'folder') && (
          <button
            type="button"
            className={css.paneBtn}
            title={target.kind === 'file' ? '打开所在目录' : '打开此目录'}
            aria-label={target.kind === 'file' ? '打开所在目录' : '打开此目录'}
            onClick={revealActive}
          >
            <ChatPaneIconFolder />
          </button>
        )}
        <button
          type="button"
          className={css.paneBtn}
          title="刷新"
          aria-label="刷新"
          disabled={target === null}
          onClick={onRefresh}
        >
          <ChatPaneIconRefresh />
        </button>
        {/* 复制：文件 tab 复制文本内容（SplitPane 就绪上报），没有内容退回复制路径/网址 */}
        <button
          type="button"
          className={css.paneBtn}
          title={copied ? '已复制' : '复制内容'}
          aria-label="复制内容"
          disabled={target === null}
          onClick={onCopy}
        >
          {copied ? <ChatPaneIconCheck /> : <ChatPaneIconCopy />}
        </button>
        <button
          type="button"
          className={css.paneBtn}
          title={
            target === null || target.kind === 'folder' || target.kind === 'custom'
              ? '不可用'
              : target.kind === 'file'
                ? '用默认应用打开'
                : '在系统浏览器打开'
          }
          aria-label="在系统打开"
          disabled={target === null || target.kind === 'folder' || target.kind === 'custom'}
          onClick={openSystem}
        >
          <ChatPaneIconExternal />
        </button>
        {/* 最右：全屏/还原（收起在宿主标题栏；单 tab 关闭用 tab 上的 ✕） */}
        <button
          type="button"
          className={css.paneBtn}
          title={full ? '退出全屏（Esc）' : '全屏'}
          aria-label={full ? '退出全屏' : '全屏'}
          onClick={onToggleFull}
        >
          <ChatPaneIconFull exit={full} />
        </button>
      </div>
    </div>
  )
}
