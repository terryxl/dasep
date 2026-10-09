/**
 * useWorkspace —— Chat 页工作空间 widget 的状态 hook。
 *
 * 数据来源（全部走 DSH 接口）：
 * - **历史列表** = 「最近使用过的 N 个工作空间」。DSH 判定「会话属于哪个工作空间」
 *   的唯一依据是 `canonical(cwd) === workspace.path`（vendor workspace/src/index.ts:844），
 *   所以用 `session/list`（已按活跃度降序、每项带 cwd）按 cwd 去重取前 N 个即得。
 *   只有**真正在该目录下创建过会话**的才算「用过」；仅被选中过、没开过会话的不算。
 * - **当前工作空间** = 前端 localStorage 里的指针（DSH 无此概念）；创建会话时把它
 *   作为 `cwd` 传下去，会话就会归到该工作空间下。
 * - **登记** = 新选目录时调 `workspace/create`，工作空间本体由 DSH storageDomain 落库。
 *
 * 三个入口（对应浮层里的三处交互）：
 * 1. 点历史项 → `selectPath`（只改当前指针，不登记）；
 * 2. 「创建新项目」→ `openCreate` 打开 `CreateProjectDialog`（项目名 + 本地工作目录），
 *    提交走 `submitCreate`：**先在所选目录下 mkdir 出同名子目录**（`mkdirProject`），
 *    再把那个新目录登记为工作空间 —— 「工作目录」的语义是「项目建在哪个目录下」；
 * 3. 「选择本地文件夹创建项目」→ `pickFolder`，直接弹系统文件夹选择器、选完即建。
 *
 * 为什么不用 `directoryPicker/pick`：它只认 native 能力，是 DSH 后端另起子进程开的
 * 系统窗口，跟我们窗口**没有属主关系 → 不是模态**，点页面就会被盖住（页面侧无法阻止）。
 * browse 能力不开任何系统窗口，见 patch 注释。
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { createRpcClient } from '../dsh/client.ts'
import type { DirectoryListing, RecentWorkspace } from '../dsh/client.ts'
import {
  getCurrentWorkspace,
  setCurrentWorkspace,
  type CurrentWorkspace,
} from '../data/workspaceStore.ts'
import { pickFolderNative } from '../lib/nativeFolderPicker.ts'

/**
 * 目录浏览器的用途：
 * - `create` —— 创建项目弹窗里点「添加本地文件夹」，但壳没提供原生选择器时的回退；
 *               选定后只把路径填进弹窗，**不**直接建工作空间；
 * - `pick`   —— 浮层里「选择本地文件夹创建项目」的原生选择器不可用时的回退；
 *               选定后直接登记为该工作空间。
 */
export type BrowseMode = 'create' | 'pick'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 取出 RPC 业务错误码（`dsh rpc` 抛出的错误带 `code`/`details`）。 */
function rpcErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null
  const code = (error as { code: unknown }).code
  return typeof code === 'string' ? code : null
}

/** 取出 RPC 错误的 details 字段（字符串才算数）。 */
function rpcErrorDetail(error: unknown, key: string): string | null {
  if (typeof error !== 'object' || error === null || !('details' in error)) return null
  const details = (error as { details: unknown }).details
  if (typeof details !== 'object' || details === null || !(key in details)) return null
  const value = (details as Record<string, unknown>)[key]
  return typeof value === 'string' && value ? value : null
}

/** 取路径最后一段作为展示名。 */
function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  return trimmed.split(/[\\/]/).pop() || path
}

export function useWorkspace() {
  /** 最近使用过的工作空间（DSH 真实数据，按最近使用倒序）。 */
  const [recent, setRecent] = useState<readonly RecentWorkspace[]>([])
  /** 当前工作空间指针（localStorage）。 */
  const [current, setCurrent] = useState<CurrentWorkspace | null>(null)
  /** 目录浏览器：null = 关闭；否则记录本次打开方式。 */
  const [browseMode, setBrowseMode] = useState<BrowseMode | null>(null)
  /** 当前浏览到的那一层（树根 → 当前目录的面包屑都在里面）。 */
  const [listing, setListing] = useState<DirectoryListing | null>(null)
  /** 「创建项目」弹窗。`createOpen` 为真期间若 `browseMode` 也有值，则弹窗让位给目录浏览器。 */
  const [createOpen, setCreateOpen] = useState(false)
  const [createName, setCreateName] = useState('')
  const [createPath, setCreatePath] = useState<string | null>(null)
  /** 系统原生文件夹选择器是否正在打开（此时页面本身没被压住，靠蒙层顶上）。 */
  const [picking, setPicking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const rpc = useMemo(() => createRpcClient(), [])

  useEffect(() => {
    setCurrent(getCurrentWorkspace())
  }, [])

  /** 拉取「最近使用的工作空间」（全部；可视区高度与滚动由浮层负责）。 */
  const refresh = useCallback(async () => {
    try {
      setRecent(await rpc.recentWorkspaces())
    } catch (e) {
      setError(messageOf(e))
    }
  }, [rpc])

  useEffect(() => {
    void refresh()
  }, [refresh])

  /** 把某目录设为当前工作空间（不登记；用于选中历史项）。 */
  const selectPath = useCallback((path: string) => {
    const next: CurrentWorkspace = { path }
    setCurrent(next)
    setCurrentWorkspace(next)
  }, [])

  /**
   * 登记一个目录为工作空间并设为当前（`workspace/create` 落 DSH storageDomain）。
   * @param name - 项目名；给出时登记后补一次 `workspace/rename`。
   */
  const createAndSelect = useCallback(
    async (path: string, name?: string) => {
      const view = await rpc.createWorkspace(path, name)
      const next: CurrentWorkspace = {
        path: view.path || path,
        workspaceId: view.workspaceId,
        ...(name?.trim() ? { name: name.trim() } : {}),
      }
      setCurrent(next)
      setCurrentWorkspace(next)
      await refresh()
      return view
    },
    [rpc, refresh],
  )

  /* ---------- 创建项目弹窗 ---------- */

  /** 打开「创建项目」弹窗（清空上一次的输入）。 */
  const openCreate = useCallback(() => {
    setCreateName('')
    setCreatePath(null)
    setError(null)
    setCreateOpen(true)
  }, [])

  const closeCreate = useCallback(() => {
    setCreateOpen(false)
    setCreateName('')
    setCreatePath(null)
    setError(null)
  }, [])

  /* ---------- 目录浏览器（原生选择器的回退路径） ---------- */

  const closeBrowser = useCallback(() => {
    setBrowseMode(null)
    setListing(null)
    setError(null)
  }, [])

  /** 拉取某一层目录（省略 path = 家目录）；失败只报错、不清空已有列表。 */
  const fetchListing = useCallback(
    async (path?: string) => {
      setBusy(true)
      setError(null)
      try {
        setListing(await rpc.listDirectory(path))
        return true
      } catch (e) {
        setError(messageOf(e))
        return false
      } finally {
        setBusy(false)
      }
    },
    [rpc],
  )

  /** 打开目录浏览器（从家目录起）。 */
  const openBrowser = useCallback(
    async (mode: BrowseMode) => {
      setBrowseMode(mode)
      setListing(null)
      setError(null)
      await fetchListing(undefined)
    },
    [fetchListing],
  )

  /** 进入某个目录（列表行 / 面包屑 / 家目录都走它）。 */
  const openPath = useCallback(
    (path: string) => {
      void fetchListing(path)
    },
    [fetchListing],
  )

  /**
   * 在当前浏览目录下新建子目录；成功后进入该新目录。
   * @returns 新目录的绝对路径；失败返回 null（错误已进 `error`）。
   */
  const createFolder = useCallback(
    async (name: string): Promise<string | null> => {
      if (!listing) return null
      setBusy(true)
      setError(null)
      try {
        const created = await rpc.createDirectory(listing.path, name)
        setListing(await rpc.listDirectory(created))
        return created
      } catch (e) {
        setError(messageOf(e))
        return null
      } finally {
        setBusy(false)
      }
    },
    [rpc, listing],
  )

  /**
   * 目录浏览器里「选定某个目录」。语义按打开方式分：
   * - `create`：只把路径填进创建项目弹窗（弹窗让位结束、重新出现），不登记；
   * - `pick`：登记为工作空间并设为当前（浏览器关闭后弹窗不参与）。
   */
  const confirmPath = useCallback(
    async (path: string) => {
      if (browseMode === 'create') {
        setCreatePath(path)
        closeBrowser()
        return
      }
      setBusy(true)
      setError(null)
      try {
        await createAndSelect(path)
        closeBrowser()
      } catch (e) {
        setError(messageOf(e))
      } finally {
        setBusy(false)
      }
    },
    [browseMode, createAndSelect, closeBrowser],
  )

  /**
   * 「添加本地文件夹」/「选择本地文件夹创建项目」：弹**系统原生**文件夹选择器
   * （Tauri 壳的 dialog 插件，本进程模态窗口，不会被页面盖住）；环境不具备该能力
   * （浏览器开发 / 壳未注册插件）时回退到页面内目录浏览器。用户取消则什么都不做。
   *
   * 原生选择器是我们窗口的**属主模态**，点击已被系统挡住，但页面本身不会被压住，
   * 所以期间把 `picking` 打开、由调用方盖一层蒙层（视觉上与自绘弹层一致）。
   *
   * @param mode - 回退到目录浏览器时按哪种语义处理选定结果。
   * @returns 原生选择器中选中的路径；取消返回 `null`；走了回退路径返回 `undefined`。
   */
  const pickFolder = useCallback(
    async (mode: BrowseMode = 'pick'): Promise<string | null | undefined> => {
      setPicking(true)
      let path: string | null | undefined
      try {
        path = await pickFolderNative()
      } finally {
        // 先撤蒙层再决定后续：回退开目录浏览器时它自带 Overlay，别叠两层
        setPicking(false)
      }
      if (path === undefined) {
        await openBrowser(mode)
        return undefined
      }
      if (path === null) return null
      if (mode === 'create') setCreatePath(path)
      else await confirmPath(path)
      return path
    },
    [openBrowser, confirmPath],
  )

  /**
   * 在 `parent` 下建出名为 `name` 的子目录，返回其**绝对路径**（`<parent>/<name>`）。
   *
   * 同名目录已存在时**直接复用**：此时用户要的项目目录本来就在，报错把人拦住没有意义。
   * 复用路径取自错误的 `details.path`（DSH 的 `DirectoryPickerError` 带 target），
   * 这样不必自己做 Windows/POSIX 分隔符拼接。
   */
  const mkdirProject = useCallback(
    async (parent: string, name: string): Promise<string> => {
      try {
        return await rpc.createDirectory(parent, name)
      } catch (e) {
        if (rpcErrorCode(e) === 'directory-picker/exists') {
          const existing = rpcErrorDetail(e, 'path')
          if (existing) return existing
        }
        throw e
      }
    },
    [rpc],
  )

  /** 提交「创建项目」：项目名 + 本地工作目录都齐了才提交。 */
  const submitCreate = useCallback(async () => {
    const name = createName.trim()
    const parent = createPath
    if (!name || !parent || busy) return
    setBusy(true)
    setError(null)
    try {
      // **真正落盘**：在所选目录下 mkdir 出同名子目录，再把 *新目录* 登记为工作空间。
      // 这一步之前漏了 —— 只登记路径不建目录，「创建项目」等于没创建。
      // DSH 的 `directoryPicker/createDirectory` 是非递归 mkdir（父目录必须存在），
      // 因此 createPath 的语义是「项目建在哪个目录下」。
      const dir = await mkdirProject(parent, name)
      await createAndSelect(dir, name)
      setCreateOpen(false)
      setCreateName('')
      setCreatePath(null)
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }, [busy, createName, createPath, createAndSelect, mkdirProject])

  const currentPath = current?.path ?? null
  /** 当前项目的展示名：优先用创建时填的项目名，选中历史项时回落目录名。 */
  const wsTitle = current ? current.name || baseName(current.path) : null
  /** 按钮上的文字：没选时保留「工作空间」这个通用标签。 */
  const wsLabel = wsTitle ?? '工作空间'
  /** 悬浮提示用：把「未选择」也写清楚。 */
  const wsName = wsTitle ?? '未选择工作空间'

  return {
    recent,
    current,
    currentPath,
    wsName,
    wsLabel,
    selectPath,
    refresh,
    // 创建项目弹窗
    createOpen,
    createName,
    createPath,
    setCreateName,
    openCreate,
    closeCreate,
    submitCreate,
    // 目录浏览器（原生选择器的回退）
    browseMode,
    listing,
    busy,
    error,
    picking,
    openBrowser,
    closeBrowser,
    openPath,
    createFolder,
    confirmPath,
    pickFolder,
  }
}
