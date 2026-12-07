import { useCallback, useEffect, useRef, useState } from 'react'
import { registerSplitBridge } from './bridge.ts'
import { installSplitScopeTracking, isSplitScopeAllowed } from './scope.ts'
import { splitTabKeyOf, type SplitTab, type SplitTarget } from './types.ts'

/**
 * 右侧分屏的全部**页面级状态与动作**（壳 Chat 页、数字员工单聊、群聊共用）。
 *
 * 一个 hook 负责：tab 列表 / 激活 tab / 展开 / 全屏 / 宽度 / 刷新 token / 复制反馈，
 * 以及把「应用内打开」的两个 window 钩子注册给全窗口（点击落在消息区才接管）。
 * 宿主页面只需要渲染 `<SplitLayout …>` 并把标题栏的开关接到 `toggle()`。
 */
export interface SplitWorkspaceApi {
  /** 分屏是否展开（有 tab 且未收起）。 */
  open: boolean
  /** 全屏：分屏铺满整行（左侧对话被挤没）。 */
  full: boolean
  /** 右列宽度（px）：null = 用样式默认值（46%，上限 680）。 */
  width: number | null
  tabs: SplitTab[]
  activeTabId: string | null
  /** 当前激活 tab 的 target；无 tab = null。 */
  activeTarget: SplitTarget | null
  /** 顶栏「刷新」递增它 → 分屏正文重新加载（iframe 重建 / 文件重读）。 */
  refreshToken: number
  /** 横条「复制」是否刚成功（1.2s 内为 true，按钮换成对勾）。 */
  copied: boolean

  /** 打开（或激活已有）一个 tab；分屏未展开时顺带展开。 */
  openTab(target: SplitTarget): void
  /** 关闭一个 tab：关的是激活 tab 就激活邻位；全关了收起分屏并退出全屏。 */
  closeTab(id: string): void
  setActiveTabId(id: string | null): void
  /** 标题栏开关：展开 / 收起。 */
  toggle(): void
  /** 横条最右：全屏 / 还原。 */
  setFull(next: boolean): void
  setWidth(next: number | null): void
  /** 顶栏「刷新」。 */
  refresh(): void
  /** 横条「复制」：`fallback` 是文件路径 / 网址（正文没文本时用它）。 */
  copyContent(): Promise<void>
  /** 分屏正文文本就绪回调（文件模式才有文本）。 */
  onPaneTextReady(text: string | null): void
}

const COPY_FEEDBACK_MS = 1200

export function useSplitWorkspace(): SplitWorkspaceApi {
  const [open, setOpen] = useState(false)
  const [tabs, setTabs] = useState<SplitTab[]>([])
  const [activeTabId, setActiveTabIdState] = useState<string | null>(null)
  const [full, setFullState] = useState(false)
  const [width, setWidth] = useState<number | null>(null)
  const [refreshToken, setRefreshToken] = useState(0)
  const [copied, setCopied] = useState(false)

  // tabsRef = tabs 的镜像：openTab 需要同步读最新列表（窗口钩子一帧可能连开多个）。
  const tabsRef = useRef<SplitTab[]>([])
  tabsRef.current = tabs
  const seqRef = useRef(0)
  // 分屏正文上报的文本内容（横条「复制」优先复制的就是它）。
  const contentRef = useRef('')

  const activeTarget = tabs.find((t) => t.id === activeTabId)?.target ?? null

  const openTab = useCallback((target: SplitTarget) => {
    setOpen(true)
    const key = splitTabKeyOf(target)
    const list = tabsRef.current
    const exist = list.find((t) => splitTabKeyOf(t.target) === key)
    if (exist !== undefined) {
      // 同一文件换了行号（#L24 之类）：原地更新 target，让正文组件重定位
      if (exist.target.kind === 'file' && target.kind === 'file' && exist.target.line !== target.line) {
        const next = list.map((t) => (t.id === exist.id ? { ...t, target } : t))
        tabsRef.current = next
        setTabs(next)
      }
      setActiveTabIdState(exist.id)
      return
    }
    seqRef.current += 1
    const id = `st-${seqRef.current}`
    const next = [...list, { id, target }]
    tabsRef.current = next
    setTabs(next)
    setActiveTabIdState(id)
  }, [])

  const closeTab = useCallback((id: string) => {
    const list = tabsRef.current
    const idx = list.findIndex((t) => t.id === id)
    if (idx < 0) return
    const next = list.filter((t) => t.id !== id)
    tabsRef.current = next
    setTabs(next)
    setActiveTabIdState((cur) => {
      if (cur !== id) return cur
      return next[Math.min(idx, next.length - 1)]?.id ?? null
    })
    if (next.length === 0) {
      setOpen(false)
      setFullState(false)
    }
  }, [])

  const setActiveTabId = useCallback((id: string | null) => setActiveTabIdState(id), [])

  const toggle = useCallback(() => setOpen((v) => !v), [])
  const setFull = useCallback((next: boolean) => setFullState(next), [])
  const refresh = useCallback(() => setRefreshToken((n) => n + 1), [])

  const onPaneTextReady = useCallback((text: string | null) => {
    contentRef.current = text ?? ''
  }, [])

  const copyContent = useCallback(async () => {
    const active = tabsRef.current.find((t) => t.id === activeTabId)?.target ?? null
    const fallback = active === null
      ? ''
      : active.kind === 'url'
        ? active.url
        : active.kind === 'custom'
          ? active.label
          : active.path
    const text = contentRef.current !== '' ? contentRef.current : fallback
    if (text === '') return
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), COPY_FEEDBACK_MS)
    } catch {
      // 剪贴板被拒只降级（网页 tab 也可从地址栏复制），不打断用户。
    }
  }, [activeTabId])

  /* 全屏时按 Esc 退出（只在真全屏态挂监听）。 */
  useEffect(() => {
    if (!full) return undefined
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setFullState(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [full])

  /* 作用域标记 + 应用内打开钩子：页面挂载期间有效，卸载即注销。 */
  useEffect(() => {
    const disposeScope = installSplitScopeTracking()
    const disposeBridge = registerSplitBridge({
      openUrl: (url) => {
        if (!isSplitScopeAllowed()) return false
        openTab({ kind: 'url', url })
        return true
      },
      openFile: (req) => {
        if (!isSplitScopeAllowed()) return false
        openTab({ kind: 'file', path: req.path, line: req.line })
        return true
      },
    })
    return () => {
      disposeBridge()
      disposeScope()
    }
  }, [openTab])

  return {
    open,
    full,
    width,
    tabs,
    activeTabId,
    activeTarget,
    refreshToken,
    copied,
    openTab,
    closeTab,
    setActiveTabId,
    toggle,
    setFull,
    setWidth,
    refresh,
    copyContent,
    onPaneTextReady,
  }
}
