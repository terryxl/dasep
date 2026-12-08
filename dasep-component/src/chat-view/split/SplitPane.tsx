import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createRpcClient } from '../services/client.ts'
import { CodeBlock } from '../components/chat/markdown/CodeBlock.tsx'
import { MarkdownText } from '../components/chat/markdown/MarkdownText.tsx'
import { ICONS } from '../../components/icons.tsx'
import css from './split.module.scss'
import { IMAGE_EXT, TEXT_EXT, extOf, type SplitTarget } from './types.ts'
import type { LocalDirEntry } from '../services/list-local-dir.ts'

/**
 * 右侧「分屏预览」的**正文**——独立组件、按需懒加载。
 *
 * 头部（文件名 / 路径 / 刷新 / 系统打开 / 收起 / 全屏）由宿主页面用
 * `SplitPaneBar` 渲染在分屏顶栏那一行，这样分屏顶部与左侧标题栏共用一条分隔线；
 * 本组件只负责「把内容显示出来」。
 *
 * 为什么要有它：模型回复里的**网址**和**本地文件**如果都交给系统去开，在部分 Windows
 * 环境里会「调用返回成功、其实什么都没打开」（详见 src-tauri/src/desktop/open.rs 注释）。
 * 分屏把它们都收进应用内渲染：网址用 iframe，md/代码用 Markdown/纯文本，图片直接显示。
 */

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
  return out
}

/** 本地文件读取状态（分屏内的「文件模式」）。 */
interface FileState {
  status: 'loading' | 'ready' | 'error'
  name: string
  path: string
  size: number
  mtimeMs: number
  text?: string
  dataUrl?: string
  tooLarge?: boolean
  error?: string
}

const rpc = createRpcClient()

export default function SplitPane({
  target,
  refreshToken = 0,
  onTextReady,
  onOpenTarget,
  renderCustom,
}: {
  target: SplitTarget | null
  /** 外部（顶栏「刷新」按钮）递增这个值即可重新加载内容。 */
  refreshToken?: number
  /** 文件文本就绪回调：非文本/图片/超限 → null。横条「复制」按钮据此复制内容。 */
  onTextReady?: (text: string | null) => void
  /** 在分屏内打开新目标（目录下点子目录 / 文件）；分屏层注入。 */
  onOpenTarget?: (target: SplitTarget) => void
  /** 自定义视图正文（2026-12-05）：`kind:'custom'` 的 tab 由宿主渲染 —— 公共层不依赖业务模块。 */
  renderCustom?: (target: SplitTarget) => ReactNode
}) {
  const [loading, setLoading] = useState(false)
  const [file, setFile] = useState<FileState | null>(null)
  const textRef = useRef<HTMLPreElement>(null)

  const fileTarget = target !== null && target.kind === 'file' ? target : null

  // 文本就绪即上报（横条复制用）；url / 图片 / 超限 / 读取失败 → null（复制退回路径）。
  useEffect(() => {
    onTextReady?.(file !== null && file.status === 'ready' && typeof file.text === 'string' ? file.text : null)
  }, [file?.status, file?.text, onTextReady]) // eslint-disable-line react-hooks/exhaustive-deps

  /* ── 文件模式：读内容（图片为 dataURL，文本解码成字符串）── */
  useEffect(() => {
    if (fileTarget === null) {
      setFile(null)
      return undefined
    }
    let alive = true
    setFile({
      status: 'loading',
      name: fileTarget.path.split(/[\\/]/).pop() ?? fileTarget.path,
      path: fileTarget.path,
      size: 0,
      mtimeMs: 0,
    })
    void rpc
      .readLocalFile(fileTarget.path)
      .then((res) => {
        if (!alive) return
        if (!res.ok) {
          setFile({
            status: 'error',
            name: res.name,
            path: res.path,
            size: res.size,
            mtimeMs: res.mtimeMs,
            error: res.error ?? '读取失败',
          })
          return
        }
        const ext = extOf(res.name)
        let dataUrl: string | undefined
        let text: string | undefined
        if (res.base64 !== undefined && res.tooLarge !== true) {
          const bytes = base64ToBytes(res.base64)
          if (IMAGE_EXT.has(ext) || res.mime.startsWith('image/')) {
            dataUrl = `data:${res.mime || 'image/png'};base64,${res.base64}`
          } else {
            // 先按 UTF-8 解码；出现替换符（\uFFFD）就当二进制，退回「用默认程序打开」。
            const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
            if (!decoded.includes('\uFFFD')) text = decoded
          }
        }
        setFile({
          status: 'ready',
          name: res.name,
          path: res.path,
          size: res.size,
          mtimeMs: res.mtimeMs,
          text,
          dataUrl,
          tooLarge: res.tooLarge,
        })
      })
      .catch((err: unknown) => {
        if (!alive) return
        setFile({
          status: 'error',
          name: fileTarget.path.split(/[\\/]/).pop() ?? fileTarget.path,
          path: fileTarget.path,
          size: 0,
          mtimeMs: 0,
          error: err instanceof Error ? err.message : String(err),
        })
      })
    return () => {
      alive = false
    }
    // refreshToken 变化 = 顶栏点了刷新
  }, [fileTarget?.path, refreshToken]) // eslint-disable-line react-hooks/exhaustive-deps

  /* 链接带 `#L24` 时：文本渲染完成后按行高估算滚动到那一行附近。 */
  useEffect(() => {
    const line = fileTarget?.line
    if (line === undefined || file === null || file.status !== 'ready') return
    const el = textRef.current
    if (el === null) return
    const lh = parseFloat(getComputedStyle(el).lineHeight || '20') || 20
    el.scrollTop = Math.max(0, (line - 1) * lh - lh * 3)
  }, [file?.status, fileTarget?.line])

  /* 网页模式：换目标或刷新时回到加载态。 */
  useEffect(() => {
    if (target !== null && target.kind === 'url') setLoading(true)
  }, [target, refreshToken])

  /** 文件读不出内容时，交给宿主默认程序。 */
  const openWithSystemApp = useCallback(() => {
    if (fileTarget === null) return
    void rpc.openFileAtLine(fileTarget.path, fileTarget.line).catch(() => undefined)
  }, [fileTarget])

  return (
    // data-selectable：放开「全局 Ctrl+A 只作用于可选中区域」的限制，分屏内也能全选复制
    <div className={css.pane} data-selectable>
      <div className={css.body}>
        {target === null ? (
          <div className={css.empty}>
            <p className={css.emptyTitle}>分屏已就绪</p>
            <p className={css.emptyHint}>点击回复里的网址或文件（md、代码等），会在这里打开</p>
          </div>
        ) : target.kind === 'file' ? (
          <FileView state={file} line={target.line} textRef={textRef} onOpenSystem={openWithSystemApp} />
        ) : target.kind === 'folder' ? (
          <DirView path={target.path} refreshToken={refreshToken} onOpenTarget={onOpenTarget} />
        ) : target.kind === 'custom' ? (
          // 宿主自绘视图（数字员工「任务列表」等）：公共层只提供容器与 tab 体系，
          // 正文内容 / 数据加载 / 交互全由 renderCustom 决定（未注入 = 友好提示）。
          renderCustom?.(target) ?? (
            <div className={css.empty}>
              <p className={css.emptyTitle}>{target.label}</p>
              <p className={css.emptyHint}>当前宿主未提供该视图的渲染器</p>
            </div>
          )
        ) : (
          <>
            {loading && <div className={css.loading}>加载中…</div>}
            <iframe
              key={refreshToken}
              className={css.frame}
              src={target.url}
              title={target.url}
              referrerPolicy="no-referrer"
              onLoad={() => setLoading(false)}
            />
          </>
        )}
      </div>
    </div>
  )
}

/** 文件模式的正文：md → Markdown，其它文本 → 纯文本，图片 → dataURL，二进制/超限 → 提示。 */
function FileView({
  state,
  line,
  textRef,
  onOpenSystem,
}: {
  state: FileState | null
  line?: number
  textRef: RefObject<HTMLPreElement | null>
  onOpenSystem: () => void
}) {
  if (state === null || state.status === 'loading') {
    return <div className={css.loading}>读取中…</div>
  }
  if (state.status === 'error') {
    return (
      <div className={css.empty}>
        <p className={css.emptyTitle}>读不到这个文件</p>
        <p className={css.emptyHint}>{state.error ?? '未知错误'}</p>
        <button type="button" className={css.textBtn} onClick={onOpenSystem}>
          用默认应用打开
        </button>
      </div>
    )
  }
  const ext = extOf(state.name)
  if (state.dataUrl !== undefined) {
    return (
      <div className={css.imageWrap}>
        <img className={css.image} src={state.dataUrl} alt={state.name} />
      </div>
    )
  }
  if (state.text !== undefined && TEXT_EXT.has(ext)) {
    if (ext === 'md' || ext === 'markdown') {
      return (
        <div className={css.mdWrap}>
          {line !== undefined && <div className={css.lineChip}>跳转到第 {line} 行附近</div>}
          <div className={css.mdBody}>
            <MarkdownText text={state.text} linkFiles={false} />
          </div>
        </div>
      )
    }
    // 大文件兜底（>6000 行）：CodeBlock 逐行 span 太重，退回纯文本 pre（保留行跳转）。
    if (state.text.split('\n').length > 6000) {
      return (
        <pre ref={textRef} className={css.code}>
          {state.text}
        </pre>
      )
    }
    // 代码/文本文件：走公共 CodeBlock（simple 简易模式：无头部工具钮/无边框背景，
    // 行号恒显 —— 工具钮已在分屏横条上：复制/刷新/系统打开）。
    return <CodeBlock code={state.text} lang={ext} scrollToLine={line} simple />
  }
  return (
    <div className={css.empty}>
      <p className={css.emptyTitle}>{state.name}</p>
      <p className={css.emptyHint}>
        {state.tooLarge === true
          ? '文件过大，分屏不预览（文本上限 256KB）'
          : '这个格式分屏不渲染，可用默认应用打开'}
      </p>
      <button type="button" className={css.textBtn} onClick={onOpenSystem}>
        用默认应用打开
      </button>
    </div>
  )
}

/**
 * 目录浏览视图：**就地树形展开**——文件夹点击只在当前树里展开 / 收起下级（不新开 tab、不切目标）；点文件才在分屏内预览。
 *
 * 2026-12-07：加载态一律**行内**，不再用 `.loading`（它是 `position:absolute; inset:0`
 * 的全屏遮罩，子目录懒加载复用它会把整个面板盖成「读取中…」，看起来像整页刷新）。
 * 顶栏「刷新」也改成保留旧树、只局部替换，不再清空重绘。
 */
function DirView({
  path,
  refreshToken,
  onOpenTarget,
}: {
  path: string
  refreshToken: number
  onOpenTarget?: (target: SplitTarget) => void
}) {
  const [entries, setEntries] = useState<LocalDirEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  // 记住本次树对应的目录：只有**真的换了目录**才清空列表；刷新（refreshToken 变）保留旧树。
  const loadedPathRef = useRef<string | null>(null)

  useEffect(() => {
    let alive = true
    if (loadedPathRef.current !== path) {
      setEntries(null)
      setError(null)
      loadedPathRef.current = path
    }
    setRefreshing(true)
    rpc
      .listLocalDir(path)
      .then((res) => {
        if (!alive) return
        setRefreshing(false)
        if (!res.ok) {
          setError(res.error ?? '读取目录失败')
          setEntries([])
          return
        }
        setEntries(res.entries.filter((e) => !e.hidden))
      })
      .catch((err: unknown) => {
        if (!alive) return
        setRefreshing(false)
        setError(err instanceof Error ? err.message : String(err))
        setEntries([])
      })
    return () => { alive = false }
  }, [path, refreshToken])

  /** 只有文件才打开分屏目标；文件夹走节点自己的展开/收起。 */
  const openFile = (filePath: string): void => {
    onOpenTarget?.({ kind: 'file', path: filePath })
  }

  return (
    <div className={css.body}>
      <div className={css.dirPath} title={path}>
        <span className={css.dirPathText}>{path}</span>
        {/* 有旧树时才在路径行挂圈：首次加载由下面的行内提示统一反馈，不重复显示。 */}
        {refreshing && entries !== null && <DirSpinner />}
      </div>
      {error !== null && (
        <div className={css.empty}>
          <p className={css.emptyTitle}>读不到这个目录</p>
          <p className={css.emptyHint}>{error}</p>
        </div>
      )}
      {entries === null && (
        <div className={css.dirInlineLoading}><DirSpinner />读取中…</div>
      )}
      {entries !== null && entries.length === 0 && error === null && (
        <div className={css.empty}><p className={css.emptyHint}>该目录下没有文件或子文件夹</p></div>
      )}
      {entries?.map((e) => (
        <DirTreeNode key={e.path} entry={e} depth={0} onOpenFile={openFile} />
      ))}
    </div>
  )
}

/** 行内等待圈：只占名字后面一点位置，绝不铺满面板。 */
function DirSpinner() {
  return <span className={css.dirSpin} role="status" aria-label="读取中" title="读取中…" />
}

/** 文件夹行的直接子文件 / 子文件夹数量（宿主 2026-12-08 起随条目返回；-1=未知不显示）。 */
function dirCountsLabel(entry: LocalDirEntry): string {
  const f = entry.childFileCount
  const d = entry.childDirCount
  if (f === undefined && d === undefined) return ''
  const parts: string[] = []
  if (typeof f === 'number' && f >= 0) parts.push(`${f} 个文件`)
  if (typeof d === 'number' && d >= 0) parts.push(`${d} 个文件夹`)
  return parts.join(' · ')
}

/** 树节点：文件夹就地展开/收起（懒加载下级）；文件点击在分屏打开。 */
function DirTreeNode({
  entry,
  depth,
  onOpenFile,
}: {
  entry: LocalDirEntry
  depth: number
  onOpenFile: (path: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [children, setChildren] = useState<LocalDirEntry[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 节点可能随父级收起 / 换目录而卸载：卸载后 RPC 回来不再 setState（旧实现 alive 恒为 true）。
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  const loadChildren = (): void => {
    setError(null)
    setLoading(true)
    rpc
      .listLocalDir(entry.path)
      .then((res) => {
        if (!aliveRef.current) return
        setLoading(false)
        if (!res.ok) {
          setError(res.error ?? '读取目录失败')
          return
        }
        setChildren(res.entries.filter((e) => !e.hidden))
      })
      .catch((err: unknown) => {
        if (!aliveRef.current) return
        setLoading(false)
        setError(err instanceof Error ? err.message : String(err))
      })
  }

  const toggle = (): void => {
    if (!entry.isDir) {
      onOpenFile(entry.path)
      return
    }
    if (expanded) {
      setExpanded(false)
      return
    }
    // 已拉到子目录就不回源：收起再展开只就地复用缓存；失败（children 仍为 null）允许重试。
    // 正在加载时别重复发请求。
    if (children === null && !loading) loadChildren()
    setExpanded(true)
  }

  return (
    <div>
      <div
        role="button"
        tabIndex={0}
        className={css.dirRow}
        style={{ paddingLeft: `${14 + depth * 16}px` }}
        onClick={toggle}
        onKeyDown={(ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault()
            toggle()
          }
        }}
      >
        {entry.isDir ? (
          <span className={expanded ? `${css.dirCaret} ${css.dirCaretOpen}` : css.dirCaret}>
            {ICONS.down}
          </span>
        ) : (
          <span className={css.dirCaret} aria-hidden="true" />
        )}
        <span className={css.dirRowIcon}>{ICONS[entry.isDir ? 'folder' : 'filetext']}</span>
        <span className={css.dirRowName}>{entry.name}</span>
        {entry.isDir && dirCountsLabel(entry) !== '' && (
          <span className={css.dirRowCount}>{dirCountsLabel(entry)}</span>
        )}
        {/* 懒加载子目录时，等待圈只挂在**该文件夹名字后面**，其它行原封不动。 */}
        {entry.isDir && expanded && loading && <DirSpinner />}
      </div>
      {entry.isDir && expanded && (
        <div className={css.dirChildren}>
          {error !== null && <div className={css.dirMuted}>读取子目录失败：{error}</div>}
          {error === null && !loading && children !== null && children.length === 0 && (
            <div className={css.dirMuted}>（空文件夹）</div>
          )}
          {children?.map((c) => (
            <DirTreeNode key={c.path} entry={c} depth={depth + 1} onOpenFile={onOpenFile} />
          ))}
        </div>
      )}
    </div>
  )
}
