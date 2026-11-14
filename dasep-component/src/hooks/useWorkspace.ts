/**
 * useWorkspace —— 「工作空间」widget 的**共享**状态 hook（聊天窗 / 设置·通用 同源同例）。
 *
 * 数据来源（全部走 DSH 接口）：
 * - **历史列表** = 「已登记的 N 个工作空间」：DSH 工作空间注册表（host 桥
 *   `dasep-workspaces` → `ctx.workspaceRegistry.list()`，见 src/services/client.ts 的
 *   `listWorkspaces`）。只有当 `workspace/create` **创建/登记过**的目录才在列
 *   （display order 新登记在前）。旧口径（会话 cwd 反推）只认「开过会话」，
 *   会话攒出来的目录（如 dev 环境被 `process.cwd()` 挂上会话的仓库目录）不算工作空间。
 * - **当前/默认工作空间** = DSH settings 文档里的指针（`dasep-models.defaultWorkspace`，
 *   见 src/store/workspaceStore.ts；localStorage 只作镜像兜底）。创建会话时把
 *   它作为 `cwd` 传下去，会话就会归到该工作空间下。
 * - **登记** = 新选目录时调 `workspace/create`，工作空间本体由 DSH storageDomain 落库。
 *
 * 实现：**模块级单例 + `useSyncExternalStore`**。两个消费端（聊天窗 Composer、
 * 设置弹窗 GeneralSettings / WorkspaceFlow）取到的是同一份状态与同一批动作——
 * 任何一端改动（建项目、选历史项、设默认），另一端立即重渲染。组件与数据路径
 * 全仓库只有这一份，不存在「设置侧一套、聊天侧一套」的分叉。
 *
 * 三个入口（对应浮层里的三处交互）：
 * 1. 点历史项 → `selectPath`（只改指针，不登记；持久化走 DSH settings）；
 * 2. 「创建新项目」→ `openCreate` 打开 `CreateProjectDialog`（项目名 + 本地工作目录），
 *    提交走 `submitCreate`：**先在所选目录下 mkdir 出同名子目录**（`mkdirProject`），
 *    再把那个新目录登记为工作空间 —— 「工作目录」的语义是「项目建在哪个目录下」；
 * 3. 「选择本地文件夹创建项目」→ `pickFolder`，直接弹系统文件夹选择器、选完即建。
 *
 * 为什么不用 `directoryPicker/pick`：它只认 native 能力，是 DSH 后端另起子进程开的
 * 系统窗口，跟我们窗口**没有属主关系 → 不是模态**，点页面就会被盖住（页面侧无法阻止）。
 * browse 能力不开任何系统窗口，见 patch 注释。
 */

import { useEffect, useSyncExternalStore } from 'react'
import { getDefaultLogger } from '@dasep-ai/common'
import {
  conversationKey,
  useSessionStateLease,
  whenSessionStateReady,
  type SessionScope,
} from '../chat-view/store/sessionStateStore.ts'
import {
  getWorkspaceHost,
  workspacePathKey,
  errorFields,
  type WorkspaceHost,
  type CurrentWorkspace,
  type DirectoryListing,
  type WorkspaceView,
} from './workspaceHost.ts'

/**
 * 目录浏览器的用途：
 * - `create` —— 创建项目弹窗里点「添加本地文件夹」，但壳没提供原生选择器时的回退；
 *               选定后只把路径填进弹窗，**不**直接建工作空间；
 * - `pick`   —— 浮层里「选择本地文件夹创建项目」的原生选择器不可用时的回退；
 *               选定后直接登记为该工作空间。
 */
export type BrowseMode = 'create' | 'pick'

/**
 * 工作空间「指针」作用域：
 * - `session` —— 当前会话的工作空间：聊天窗里选择只作用于本次对话，**不落盘、不影响默认**；
 * - `default` —— 设置·通用里的**默认工作空间**：仅此处可改，持久化，供「首页 → 新建会话」使用。
 */
export type WorkspaceScope = 'session' | 'default'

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

/* ------------------------------------------------------------------ */
/* 模块级单例状态：所有 useWorkspace() 消费端共享，改一处全部重渲染。  */
/* ------------------------------------------------------------------ */

interface WorkspaceState {
  /** 已登记的工作空间（DSH 注册表，display order：新登记在前）。 */
  workspaces: readonly WorkspaceView[]
  /** 默认工作空间（设置·通用指定）：持久化，供「首页 → 新建会话」使用。 */
  default: CurrentWorkspace | null
  /** 当前会话的工作空间（仅内存）：聊天窗里选择只作用于本次对话。 */
  current: CurrentWorkspace | null
  /** 目录浏览器：null = 关闭；否则记录本次打开方式。 */
  browseMode: BrowseMode | null
  /** 当前浏览到的那一层（树根 → 当前目录的面包屑都在里面）。 */
  listing: DirectoryListing | null
  /** 「创建项目」弹窗。`createOpen` 为真期间若 `browseMode` 也有值，则弹窗让位给目录浏览器。 */
  createOpen: boolean
  createName: string
  createPath: string | null
  /** 系统原生文件夹选择器是否正在打开（此时页面本身没被压住，靠蒙层顶上）。 */
  picking: boolean
  busy: boolean
  error: string | null
}

// 宿主注入的 WorkspaceHost，见 workspaceHost.ts（壳启动时 registerWorkspaceHost() 注入）。
// 注意：必须**每次调用时再解析**（不能模块级快照）——壳在 import 完成、启动流程里才
// registerWorkspaceHost()，模块级 `const host = getWorkspaceHost()` 会拿到兜底实现快照。
function getHost(): WorkspaceHost {
  return getWorkspaceHost()
}
const log = getDefaultLogger('dasep-ui.workspace')

const state: WorkspaceState = {
  workspaces: [],
  default: null,
  current: null,
  browseMode: null,
  listing: null,
  createOpen: false,
  createName: '',
  createPath: null,
  picking: false,
  busy: false,
  error: null,
}

let version = 0
const listeners = new Set<() => void>()

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange)
  return () => {
    listeners.delete(onChange)
  }
}

function getVersion(): number {
  return version
}

/** 合并进状态并通知全部订阅端（每个 mutable 动作的唯一出口）。 */
function commit(patch: Partial<WorkspaceState>): void {
  Object.assign(state, patch)
  version += 1
  listeners.forEach((l) => l())
}

/** 拉取「已登记的工作空间」（全部；可视区高度与滚动由浮层负责）。 */
async function refresh(): Promise<void> {
  try {
    commit({ workspaces: await getHost().rpc.listWorkspaces() })
  } catch (e) {
    commit({ error: messageOf(e) })
    log.warn('刷新工作空间列表失败', { op: 'read', where: 'hooks/useWorkspace.ts#refresh', fields: errorFields(e) })
  }
}

/** 首次加载：读 DSH settings 里的默认工作空间 + 拉最近使用列表。 */
let started = false
function ensureStarted(): void {
  if (started) return
  started = true
  void (async () => {
    const def = await getHost().getDefaultWorkspace()
    commit({ default: def, current: def })
    await refresh()
    // 兜底：把「默认工作空间」登记进 DSH 工作空间注册表（幂等）。否则注册表为空（如清空
    // .dasep 重建）时，落在默认工作空间下的会话因 cwd 匹配不上任何已登记工作空间而整体隐身。
    // 登记失败（目录不存在 / 桥不可用）不阻塞界面 —— 会话仍可由「未分配工作空间」兜底组显示。
    if (def?.path) {
      const key = workspacePathKey(def.path)
      if (!state.workspaces.some((w) => workspacePathKey(w.path) === key)) {
        getHost()
          .rpc.createWorkspace(def.path, def.name || undefined)
          .then(() => void refresh())
          .catch((e: unknown) =>
            log.warn("自动登记默认工作空间失败（不影响会话显示）", {
              op: "create",
              where: "hooks/useWorkspace.ts#ensureStarted",
              fields: errorFields(e, { path: def.path }),
            }),
          )
      }
    }
  })()
}

/* ---- 对话级工作空间：绑定会话 + 暂存（建会话前 select 的落库延时） ---- */

/** 当前 useWorkspace 实例绑定的会话 id（null/undefined = 首页无会话）；select 落库用。 */
let boundSessionId: string | null | undefined = undefined
/** 会话未建（sessionId 尚为 null）时暂存的会话级工作空间，建会话后由 syncWorkspaceToSession 补落库。 */
let pendingSessionWorkspace: CurrentWorkspace | null = null

/** 把 session_meta.workspace 列里的 JSON 字符串解析成 CurrentWorkspace（脏值返回 null）。 */
function parseCurrentWorkspace(raw: string): CurrentWorkspace | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null) return null
    const doc = value as { path?: unknown; name?: unknown; workspaceId?: unknown }
    if (typeof doc.path !== 'string' || !doc.path) return null
    return {
      path: doc.path,
      ...(typeof doc.workspaceId === 'string' && doc.workspaceId ? { workspaceId: doc.workspaceId } : {}),
      ...(typeof doc.name === 'string' && doc.name ? { name: doc.name } : {}),
    }
  } catch {
    return null
  }
}

/* ---------- 动作 ---------- */

/**
 * 会话内选中某目录为**当前会话**的工作空间：commit 内存 + 落库 dasep_session_meta.workspace。
 * 对话级别：只影响本会话，不写 config.yml 的默认工作空间。
 */
function persistSessionWorkspace(ws: CurrentWorkspace): void {
  commit({ current: ws })
  log.info('选择会话工作空间', {
    op: 'config',
    where: 'hooks/useWorkspace.ts#persistSessionWorkspace',
    fields: { path: ws.path, sessionId: boundSessionId ?? null },
  })
  const sid = boundSessionId
  if (!sid) {
    // 会话还没建（首页）：先存内存，submit 建会话后由 syncWorkspaceToSession 补落库。
    pendingSessionWorkspace = ws
    return
  }
  pendingSessionWorkspace = null
  void getHost().rpc.setSessionWorkspace(sid, JSON.stringify(ws)).catch((e) => {
    log.warn('保存对话级工作空间失败（重进会话会以库为准）', {
      op: 'config',
      where: 'hooks/useWorkspace.ts#persistSessionWorkspace',
      fields: errorFields(e, { sessionId: sid, path: ws.path }),
    })
  })
}

/** 选中某个目录为**当前会话**的工作空间（对话级：落库，只影响本会话）。 */
function selectPath(path: string): void {
  persistSessionWorkspace({ path })
}

/**
 * 建会话后把「当前会话工作空间」补落库（供 useChatSession#submit 在 prompt 前调用）。
 * 覆盖「首页时 select 过、但会话还没建」的延时落库。自身不抛（失败只记 warn）。
 */
export async function syncWorkspaceToSession(sid: string): Promise<void> {
  const ws = pendingSessionWorkspace ?? state.current
  if (!ws) return
  pendingSessionWorkspace = null
  try {
    await getHost().rpc.setSessionWorkspace(sid, JSON.stringify(ws))
  } catch (e) {
    log.warn('同步对话级工作空间到会话失败', {
      op: 'config',
      where: 'hooks/useWorkspace.ts#syncWorkspaceToSession',
      fields: errorFields(e, { sessionId: sid, path: ws.path }),
    })
  }
}

/** 设置**默认工作空间**（仅设置·通用调用；持久化到 config，供「首页 → 新建会话」使用）。 */
function setDefaultPath(path: string): void {
  const next: CurrentWorkspace = { path }
  commit({ default: next })
  log.info('设置默认工作空间', {
    op: 'config',
    where: 'hooks/useWorkspace.ts#setDefaultPath',
    fields: { path },
  })
  void getHost().setDefaultWorkspace(next)
}

/**
 * 把**默认工作空间**应用为当前会话的工作空间（供「首页 → 新建会话」）。
 * 保证新会话总是落在设置里指定的默认目录，而不是上一次会话遗留的选择。
 */
export async function applyDefaultWorkspace(): Promise<void> {
  const def = state.default ?? (await getHost().getDefaultWorkspace())
  commit({ current: def })
}

/**
 * 登记一个目录为工作空间并按作用域设为当前。
 *
 * **先查重目录**：若该目录已登记为工作空间，直接复用已有项（不重复创建、不改名），
 * 只把指针指过去。DSH 后端 `workspace/create` 也会 `resolveByPath` 去重，这里前置一道
 * 是为了复用已有标题、并省掉一次无谓的创建 + 改名。
 *
 * @param name - 项目名；给出时登记后补一次 `workspace/rename`。
 * @param scope - `default` 写默认指针（持久化）；`session` 只改当前会话指针（不落盘）。
 */
async function createAndSelect(path: string, name: string | undefined, scope: WorkspaceScope) {
  const key = workspacePathKey(path)
  const existing = state.workspaces.find((w) => workspacePathKey(w.path) === key)
  if (existing) {
    const next: CurrentWorkspace = {
      path: existing.path,
      workspaceId: existing.workspaceId,
      ...(existing.title ? { name: existing.title } : {}),
    }
    log.debug('选中已登记的工作空间', {
      op: 'select',
      where: 'hooks/useWorkspace.ts#createAndSelect',
      fields: { path: existing.path, workspaceId: existing.workspaceId, scope },
    })
    if (scope === 'default') {
      commit({ default: next })
      await getHost().setDefaultWorkspace(next)
    } else {
      // 会话级：落库 dasep_session_meta.workspace（只影响本会话）。
      persistSessionWorkspace(next)
    }
    return existing
  }
  const view = await getHost().rpc.createWorkspace(path, name)
  const next: CurrentWorkspace = {
    path: view.path || path,
    workspaceId: view.workspaceId,
    ...(name?.trim() ? { name: name.trim() } : {}),
  }
  if (scope === 'default') {
    commit({ default: next })
    await getHost().setDefaultWorkspace(next)
  } else {
    // 会话级：落库 dasep_session_meta.workspace（只影响本会话）。
    persistSessionWorkspace(next)
  }
  await refresh()
  log.info('登记工作空间成功', {
    op: 'create',
    where: 'hooks/useWorkspace.ts#createAndSelect',
    fields: { path: view.path || path, workspaceId: view.workspaceId, scope, existed: false },
  })
  return view
}

/* ---------- 创建项目弹窗 ---------- */

/** 打开「创建项目」弹窗（清空上一次的输入）。 */
function openCreate(): void {
  commit({ createName: '', createPath: null, error: null, createOpen: true })
}

function closeCreate(): void {
  commit({ createOpen: false, createName: '', createPath: null, error: null })
}

/* ---------- 目录浏览器（原生选择器的回退路径） ---------- */

function closeBrowser(): void {
  commit({ browseMode: null, listing: null, error: null })
}

/** 拉取某一层目录（省略 path = 家目录）；失败只报错、不清空已有列表。 */
async function fetchListing(path?: string): Promise<boolean> {
  commit({ busy: true, error: null })
  try {
    const listing = await getHost().rpc.listDirectory(path)
    commit({ listing })
    log.debug('读取目录列表', {
      op: 'read',
      where: 'hooks/useWorkspace.ts#fetchListing',
      fields: { path: listing.path, count: listing.entries.length },
    })
    return true
  } catch (e) {
    commit({ error: messageOf(e) })
    log.warn('读取目录列表失败', { op: 'read', where: 'hooks/useWorkspace.ts#fetchListing', fields: errorFields(e) })
    return false
  } finally {
    commit({ busy: false })
  }
}

/** 打开目录浏览器（从家目录起）。 */
async function openBrowser(mode: BrowseMode): Promise<void> {
  commit({ browseMode: mode, listing: null, error: null })
  await fetchListing(undefined)
}

/** 进入某个目录（列表行 / 面包屑 / 家目录都走它）。 */
function openPath(path: string): void {
  void fetchListing(path)
}

/**
 * 在当前浏览目录下新建子目录；成功后进入该新目录。
 * @returns 新目录的绝对路径；失败返回 null（错误已进 `error`）。
 */
async function createFolder(name: string): Promise<string | null> {
  if (!state.listing) return null
  commit({ busy: true, error: null })
  try {
    const created = await getHost().rpc.createDirectory(state.listing.path, name)
    commit({ listing: await getHost().rpc.listDirectory(created) })
    log.debug('创建文件夹', {
      op: 'add',
      where: 'hooks/useWorkspace.ts#createFolder',
      fields: { parent: state.listing.path, name, created },
    })
    log.info('创建文件夹成功', {
      op: 'add',
      where: 'hooks/useWorkspace.ts#createFolder',
      fields: { parent: state.listing.path, name, created },
    })
    return created
  } catch (e) {
    commit({ error: messageOf(e) })
    log.error('创建文件夹失败', { op: 'add', where: 'hooks/useWorkspace.ts#createFolder', fields: errorFields(e) })
    return null
  } finally {
    commit({ busy: false })
  }
}

/**
 * 目录浏览器里「选定某个目录」。语义按打开方式分：
 * - `create`：只把路径填进创建项目弹窗（弹窗让位结束、重新出现），不登记；
 * - `pick`：登记为工作空间并按作用域设为当前/默认（浏览器关闭后弹窗不参与）。
 */
async function confirmPath(path: string, scope: WorkspaceScope): Promise<void> {
  if (state.browseMode === 'create') {
    commit({ createPath: path })
    closeBrowser()
    return
  }
  commit({ busy: true, error: null })
  try {
    await createAndSelect(path, undefined, scope)
    closeBrowser()
  } catch (e) {
    commit({ error: messageOf(e) })
    log.error('确认工作空间路径失败', { op: 'add', where: 'hooks/useWorkspace.ts#confirmPath', fields: errorFields(e) })
  } finally {
    commit({ busy: false })
  }
}

/**
 * 「添加本地文件夹」/「选择本地文件夹创建项目」：弹**系统原生**文件夹选择器
 * （Tauri 壳的 dialog 插件，本进程模态窗口，不会被页面盖住）；环境不具备该能力
 * （浏览器开发 / 壳未注册插件）时回退到页面内目录浏览器。用户取消则什么都不做。
 *
 * 原生选择器是我们窗口的**属主模态**，点击已被系统挡住，但页面本身不会被压住，
 * 所以期间把 `picking` 打开、由调用方盖一层蒙层（视觉上与自绘弹层一致）。
 *
 * @param mode - 回退到目录浏览器时按哪种语义处理选定结果。
 * @param scope - 选定结果写入哪个指针（默认写当前会话）。
 * @returns 原生选择器中选中的路径；取消返回 `null`；走了回退路径返回 `undefined`。
 */
async function pickFolder(mode: BrowseMode = 'pick', scope: WorkspaceScope = 'session'): Promise<string | null | undefined> {
  commit({ picking: true })
  let path: string | null | undefined
  try {
    path = await getHost().pickFolderNative()
  } finally {
    // 先撤蒙层再决定后续：回退开目录浏览器时它自带 Overlay，别叠两层
    commit({ picking: false })
  }
  if (path === undefined) {
    await openBrowser(mode)
    return undefined
  }
  if (path === null) return null
  if (mode === 'create') commit({ createPath: path })
  else await confirmPath(path, scope)
  return path
}

/**
 * 在 `parent` 下建出名为 `name` 的子目录，返回其**绝对路径**（`<parent>/<name>`）。
 *
 * 同名目录已存在时**直接复用**：此时用户要的项目目录本来就在，报错把人拦住没有意义。
 * 复用路径取自错误的 `details.path`（DSH 的 `DirectoryPickerError` 带 target），
 * 这样不必自己做 Windows/POSIX 分隔符拼接。
 */
async function mkdirProject(parent: string, name: string): Promise<string> {
  try {
    return await getHost().rpc.createDirectory(parent, name)
  } catch (e) {
    if (rpcErrorCode(e) === 'directory-picker/exists') {
      const existing = rpcErrorDetail(e, 'path')
      if (existing) return existing
    }
    throw e
  }
}

/** 提交「创建项目」：项目名 + 本地工作目录都齐了才提交。 */
async function submitCreate(scope: WorkspaceScope = 'session'): Promise<void> {
  const name = state.createName.trim()
  const parent = state.createPath
  if (!name || !parent || state.busy) return
  commit({ busy: true, error: null })
  try {
    // **真正落盘**：在所选目录下 mkdir 出同名子目录，再把 *新目录* 登记为工作空间。
    // 这一步之前漏了 —— 只登记路径不建目录，「创建项目」等于没创建。
    // DSH 的 `directoryPicker/createDirectory` 是非递归 mkdir（父目录必须存在），
    // 因此 createPath 的语义是「项目建在哪个目录下」。
    const dir = await mkdirProject(parent, name)
    await createAndSelect(dir, name, scope)
    log.debug('创建项目', {
      op: 'add',
      where: 'hooks/useWorkspace.ts#submitCreate',
      fields: { parent, name, dir, scope },
    })
    log.info('创建项目成功', {
      op: 'add',
      where: 'hooks/useWorkspace.ts#submitCreate',
      fields: { parent, name, dir, scope },
    })
    commit({ createOpen: false, createName: '', createPath: null })
  } catch (e) {
    commit({ error: messageOf(e) })
    log.error('创建项目失败', { op: 'add', where: 'hooks/useWorkspace.ts#submitCreate', fields: errorFields(e) })
  } finally {
    commit({ busy: false })
  }
}

/* ------------------------------------------------------------------ */
/* Hook 面：返回快照 + 动作。身份每次提交后刷新（组件按订阅重渲染）。  */
/* ------------------------------------------------------------------ */

export function useWorkspace(sessionId?: string | null, scope: SessionScope = 'main') {
  useSyncExternalStore(subscribe, getVersion, getVersion)
  useEffect(() => {
    ensureStarted()
  }, [])

  const sid = sessionId ?? null
  // ★ 只有「显式传了会话 id」的聊天窗实例才占会话状态实例；设置页 / 侧栏 / 首页等
  //   无会话消费端 enabled=false，不凭空建实例、也不发请求。
  const stateKey = conversationKey(scope, sid)
  const bound = sessionId !== undefined && sid !== null
  useSessionStateLease(stateKey, sid, bound, scope === 'main')

  // 对话级工作空间：进入会话读库回显（库有值用之，无值用默认工作空间）；并绑定 sessionId 供 select 落库。
  useEffect(() => {
    // 仅显式传入 sessionId 的实例才绑定 boundSessionId（undefined = 未指定，不覆盖）。
    // 否则 WorkspaceFlow / 设置页等无会话实例挂载时会把聊天窗已绑定的会话覆盖成 undefined，
    // 导致聊天窗内切换工作空间走 pendingSessionWorkspace（不立即落库 dasep_session_meta）。
    if (sessionId !== undefined) {
      boundSessionId = sessionId
    }
    if (!sid) {
      void applyDefaultWorkspace()
      return
    }
    let alive = true
    void (async () => {
      let saved: CurrentWorkspace | null = null
      // ★ 不再单发 sessionMeta/get：读本对话实例那一行（进会话只加载一次，四个组件共享）。
      const snapshot = await whenSessionStateReady(stateKey, sid)
      if (!alive || snapshot === null) return // 窗口切走 / 实例已销毁 → 放弃回显
      const raw = snapshot.pending.workspace ?? snapshot.meta?.workspace
      if (raw) saved = parseCurrentWorkspace(raw)
      if (!alive) return
      if (saved) commit({ current: saved })
      else await applyDefaultWorkspace()
    })()
    return () => {
      alive = false
    }
  }, [stateKey, sid, sessionId])

  const current = state.current
  const currentPath = current?.path ?? null
  const def = state.default
  const defaultPath = def?.path ?? null
  /** 当前项目的展示名：优先用创建时填的项目名，选中历史项时回落目录名。 */
  const wsTitle = current ? current.name || baseName(current.path) : null
  /** 按钮上的文字：没选时保留「工作空间」这个通用标签。 */
  const wsLabel = wsTitle ?? '工作空间'
  /** 悬浮提示用：把「未选择」也写清楚。 */
  const wsName = wsTitle ?? '未选择工作空间'
  /** 默认工作空间的展示名（首页等处显示「当前默认目录」用）。 */
  const defaultLabel = def ? def.name || baseName(def.path) : '工作空间'

  return {
    workspaces: state.workspaces,
    current,
    currentPath,
    wsName,
    wsLabel,
    /** 设置·通用里的**默认工作空间**（持久化）。 */
    default: def,
    defaultPath,
    defaultLabel,
    selectPath,
    setDefaultPath,
    applyDefaultWorkspace,
    refresh,
    // 创建项目弹窗
    createOpen: state.createOpen,
    createName: state.createName,
    createPath: state.createPath,
    setCreateName: (name: string) => commit({ createName: name }),
    openCreate,
    closeCreate,
    submitCreate,
    // 目录浏览器（原生选择器的回退）
    browseMode: state.browseMode,
    listing: state.listing,
    busy: state.busy,
    error: state.error,
    picking: state.picking,
    openBrowser,
    closeBrowser,
    openPath,
    createFolder,
    confirmPath,
    pickFolder,
  }
}
