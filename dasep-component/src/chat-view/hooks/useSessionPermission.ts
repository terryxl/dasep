/**
 * useSessionPermission —— 聊天输入框下方「授权」档位的**唯一来源**（全局默认 + 本次打开生效档）。
 *
 * ## 三档 = DSH sandbox mode
 * `read-only`（只读）/ `workspace-write`（可写）/ `danger-full-access`（完全控制），
 * 与 permission-presets 的预设名一一对应（见 base bundle cordis.patch.yml）。
 *
 * ## 档位从哪来：**对话级**（2026-10-20 改）——表有值用表值，无值走默认
 * - **进入会话**（新建窗口 / 打开已有对话）→ 读该会话的 `dasep_session_meta.permission`：
 *   库里存了档（用户曾在该会话切过）就用它；没存 → 回落「设置 · 通用 · 默认操作权限」
 *   （真源 = `~/.dasep/dasep-desktop/config.yml` 的 `defaultPermission`）。
 * - **窗内点选** → 落库到**当前会话**（`sessionMeta/setPermission`）+ 两条腿下发，只影响本会话；
 * - **重开应用 / 切换会话** → 各自读各自的库值，无值再走默认 —— 天然不影响其他对话。
 *
 * ## ★ 读路径（2026-11-14 抽离到会话状态 store）
 *
 * 本 hook **不再自己发 `sessionMeta/get`，也不再自己发 `session/projections`**：
 *  - 库值 / 投影都来自 `sessionStateStore` 里「本对话那个实例」，进会话只加载一次，
 *    ModelPicker / 会话模式 / 工作空间 / useChatSession 读同一份；
 *  - 显示值由 `pending`（用户手选、未落库）+ `meta`（权威行）+ 全局默认档派生，**组件零副本**；
 *  - 原来的模块级 `activeMode` / `pickedMode` 是**全局单例**，主任务对话与员工单聊同时打开会串档，
 *    现改为按 `scope:sessionId` 从 store 读（{@link activePermissionOf}）。
 *  - 投影只在「与会话实际档不一致」时触发一次 `/permission` 纠偏（见 readSandboxProjection 注释）；
 *    follow 的 snapshot 帧自带投影会回写桶，因此这里通常不需要任何额外请求。
 *
 * 窗口卸载 → 租约归零 → 实例销毁 → 下次进来重新读权威数据；草稿与正在执行的流不在此 store。
 *
 * ## 写档要两条腿（都要走）
 * 1. `setSandboxMode(mode)`：推给 Node 侧，dasep-skill-guard 的 `tools/pre-execute`
 *    按此档归一化 escalation 参数；
 * 2. `commands/execute(sid, '/permission <preset>')`：真正的会话沙箱策略，落 session 事件、
 *    可回放、持久化（**该 RPC 不把命令发给模型**）。
 *
 * ## 与「首条提问」的配合
 * 新建窗口时还没有 sessionId（会话延迟到首次发送才创建），此时只能显示、下发不了。
 * 故 `useChatSession#submit` 在 `createSessionOnce()` 之后、`prompt()` 之前
 * `await syncPermissionToSession(sid, mode, scope)`（与模型同步同一手法）—— 保证第一条提问就用对档位。
 *
 * 日志：scope `dasep-ui.permission`。
 * 落点：本模块同时是**设置页**读写的入口（`getDefaultPermission` / `setDefaultPermission`），
 * 不再另开 store —— 聊天侧与设置侧共用这一份，避免同一配置出现两个来源。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { createRpcClient } from '../services/client.ts'
import type { SandboxMode } from '../components/chat/PermissionPicker.tsx'
import { errorFields } from '../services/log.ts'
import { getDefaultLogger } from "@dasep-ai/common"
import {
  conversationKey,
  sessionStateOf,
  setPendingSessionMeta,
  replaceSessionMeta,
  useSessionState,
  useSessionStateLease,
  type SessionScope,
} from '../store/sessionStateStore.ts'

/** 调用方（设置页 / Composer）统一从本模块取档位类型，不必再去够聊天组件。 */
export type { SandboxMode }

/** ★ 惰性取：模块顶层零副作用（log.ts 自己也会走 RPC，避免任何加载期环）。 */
const log = () => getDefaultLogger('dasep-ui.permission')
const WHERE = 'hooks/useSessionPermission.ts'

/** 三档（顺序即界面顺序）。 */
export const PERMISSION_MODES: readonly SandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access']

/**
 * 三档在界面上的短名 —— **Composer 按钮与设置页分段共用这一份**，别再各写一份三元表达式。
 * （浮层里的长名「只读模式 / 工作空间写入 / 完全访问」+ 能力描述在 `PermissionPicker.tsx`
 * 的 OPTIONS 里，那是解释行为的另一套口径，不要合并。）
 */
export const PERMISSION_LABELS: Record<SandboxMode, string> = {
  'read-only': '仅可查看',
  'workspace-write': '工作区可写',
  'danger-full-access': '完全权限',
}

/**
 * 兜底档 = 部署档（`preset-dasep.yml` 的 `sandbox-policy.mode`）。
 * 只在「config.yml 读不到 / 取值非法」时用 —— 正常情况档位来自用户的「默认操作权限」。
 */
export const DEFAULT_PERMISSION_MODE: SandboxMode = 'workspace-write'

/** config.yml 顶层键（与 `taskGate` / `defaultWorkspace` 同文件、同一条桥）。 */
const CONFIG_KEY = 'defaultPermission'

function isMode(value: unknown): value is SandboxMode {
  return typeof value === 'string' && (PERMISSION_MODES as readonly string[]).includes(value)
}

/**
 * 读「默认操作权限」（设置 · 通用 · 工作空间）。
 * 桥不可用 / 值非法 → 回落 {@link DEFAULT_PERMISSION_MODE}。
 * ★ 不抛：这是「打开聊天窗」路径上的调用，读失败只该降级成部署档，不该把聊天卡住。
 */
export async function getDefaultPermission(): Promise<SandboxMode> {
  try {
    const config = (await createRpcClient().getDesktopConfig()) as Record<string, unknown>
    const value = config[CONFIG_KEY]
    if (isMode(value)) return value
    if (value !== undefined) {
      // 手改 yml 写成脏值：预期内降级，但要留痕 —— 否则用户会以为「设置没生效」。
      log().warn('默认操作权限取值非法，按部署档处理', {
        op: 'read',
        where: `${WHERE}#getDefaultPermission`,
        fields: { value: String(value), fallback: DEFAULT_PERMISSION_MODE },
      })
    }
    return DEFAULT_PERMISSION_MODE
  } catch (error: unknown) {
    log().warn('读取默认操作权限失败，按部署档处理', {
      op: 'read',
      where: `${WHERE}#getDefaultPermission`,
      fields: errorFields(error),
    })
    return DEFAULT_PERMISSION_MODE
  }
}

/**
 * 写「默认操作权限」（设置页用；顶层键整体替换，与 `workspaceStore#setDefaultWorkspace` 同款）。
 * @returns true = 已落盘；false = 写入失败（本次未生效，设置页应提示「未保存」）。
 */
export async function setDefaultPermission(mode: SandboxMode): Promise<boolean> {
  try {
    await createRpcClient().setDesktopConfig({ [CONFIG_KEY]: mode })
    log().info('默认操作权限已保存到 config.yml（来自设置 · 通用 · 工作空间）', {
      op: 'config',
      where: `${WHERE}#setDefaultPermission`,
      fields: { mode },
    })
    return true
  } catch (error: unknown) {
    // 用户动作失败 = 业务失败：error 级（含 stack），别让它只体现在「点了没反应」。
    log().error('默认操作权限保存失败', {
      op: 'config',
      where: `${WHERE}#setDefaultPermission`,
      fields: errorFields(error, { mode }),
    })
    return false
  }
}

/**
 * 同步取**某个对话**当前生效的档（取代旧的模块级 `activeMode` 全局单例）。
 *
 * 供 `useChatSession#submit` 在 prompt 前下发：按 `scope:sessionId` 读本对话实例的
 * `pending`（用户手选、未落库）→ `meta`（库值）→ 部署档，绝不读别的窗口的值。
 */
export function activePermissionOf(scope: SessionScope = 'main', sid: string | null = null): SandboxMode {
  const state = sessionStateOf(conversationKey(scope, sid))
  const raw = state.pending.permission ?? state.meta?.permission
  return isMode(raw) ? raw : DEFAULT_PERMISSION_MODE
}

/** 兼容旧调用名：当前生效档（供 submit 在 prompt 前下发）。 */
export function getActivePermission(scope: SessionScope = 'main', sid: string | null = null): SandboxMode {
  return activePermissionOf(scope, sid)
}

/**
 * 轻量同步：只把档位推给 Node 侧 store（**不发会话命令、不落会话事件**）。
 *
 * store（`dasep-common` 的 sandbox-mode-store）是两件事的唯一来源：
 *  - `dasep-prompt` 生成的提示词里 `Current permission: <mode>`；
 *  - `dasep-skill-guard` 对工具调用的归一化 / 拦截。
 * 它是**进程级单例**，任何一次切档（含别的窗口、别的会话）都会改写它 —— 所以每次提问前
 * 都按界面当前档推一次，绝不假设「上次推过就一直有效」。
 *
 * 失败只记 debug：DSH 未就绪时推不过去是预期内情况，界面选中态不变，留给下一轮重推。
 */
export async function pushPermissionMode(
  sessionId?: string,
  mode: SandboxMode = DEFAULT_PERMISSION_MODE,
): Promise<void> {
  try {
    // 带 sessionId 时只改这个会话的档（2026-10-29：store 已 per-session，一档不再全放）；
    // 不传（新会话还没建）→ 写默认档，等建会话后由 syncPermissionToSession 再逐会话落一次。
    await createRpcClient().setSandboxMode(mode, sessionId)
  } catch (error: unknown) {
    log().debug('推送权限档到 Node 侧 store 失败（界面选中态不变）', {
      op: 'apply',
      where: `${WHERE}#pushPermissionMode`,
      fields: errorFields(error, { mode }),
    })
  }
}

/**
 * 把档位下发到某个会话（三条腿都走）：
 *   1. 落库 `dasep_session_meta.permission`（对话级：表有值用值，只影响本会话）；
 *   2. 推 Node 侧 store；
 *   3. 发 `/permission <preset>` 会话命令。
 * ★ 必须在 `prompt()` 之前 await —— 新会话的沙箱策略由 DSH 预设决定，晚一步首页提问就用错档。
 * 自身不抛：失败只记 warn（界面选中态照旧，留待 DSH 补挂）。
 *
 * @param scope 窗口归属；写成功后把权威整行并回该对话的 store 实例。
 */
export async function syncPermissionToSession(
  sid: string,
  mode: SandboxMode = DEFAULT_PERMISSION_MODE,
  scope: SessionScope = 'main',
): Promise<void> {
  const rpc = createRpcClient()
  const key = conversationKey(scope, sid)
  // 先落库（对话级持久化）再下发 —— 保证「读库优先」在下次进入会话时能取到本次选择。
  try {
    const row = await rpc.setSessionPermission(sid, mode)
    replaceSessionMeta(key, row)
  } catch (error: unknown) {
    // 落库失败只记 debug：下发继续（界面选中态不变），下次进入会话会以库里的旧值/默认回显。
    log().debug('对话级权限落库失败（继续下发会话命令）', {
      op: 'apply',
      where: `${WHERE}#syncPermissionToSession`,
      fields: errorFields(error, { sessionId: sid, mode }),
    })
  }
  // 再推 Node 侧再发命令，保证下一次工具调用就是新档（命令本身也会落投影）。
  // ★ 这里 await 而不是 fire-and-forget：两条 RPC 走同一连接，await 才能确保「store 已写
  //   成新档」先于「/permission 命令落事件」，提示词与策略不会短暂错位。
  try {
    await rpc.setSandboxMode(mode, sid)
  } catch (error: unknown) {
    log().debug('推送权限档到 Node 侧 store 失败（继续下发会话命令）', {
      op: 'apply',
      where: `${WHERE}#syncPermissionToSession`,
      fields: errorFields(error, { sessionId: sid, mode }),
    })
  }
  try {
    await rpc.executeCommand(sid, `/permission ${mode}`)
  } catch (error: unknown) {
    // 命令未挂载 / 会话未就绪：预期内降级（Node 侧提示已推，界面选中态不变）。
    log().warn('下发权限档到会话失败（界面选中态不变）', {
      op: 'apply',
      where: `${WHERE}#syncPermissionToSession`,
      fields: errorFields(error, { sessionId: sid, mode }),
    })
  }
}

/** 在一段未知投影 JSON 里递归找一个合法的 sandbox 档字符串。 */
function findSandbox(value: unknown, depth = 0): SandboxMode | null {
  if (depth > 6 || value === null || typeof value !== 'object') return null
  const rec = value as Record<string, unknown>
  if (typeof rec.sandbox === 'string' && (PERMISSION_MODES as readonly string[]).includes(rec.sandbox)) {
    return rec.sandbox as SandboxMode
  }
  for (const v of Object.values(rec)) {
    const hit = findSandbox(v, depth + 1)
    if (hit) return hit
  }
  return null
}

/**
 * 从 `session/projections` 的返回里读会话沙箱档（2026-11-04 修「每开一次窗白发一条 /permission」）。
 *
 * ★ 根因（实测 64 次 command/run 只有 1 条 sandbox/mode 事件）：DSH 里「当前权限选择」真源是
 * `permissions` 投影单元（来自 `@deepseek-ai/dsh-permission-presets`，其 state 形如
 * `{ preset, sandbox, approval, seeded }`），picker 也是读 `faceOf('permissions').sandbox`。
 * 而本 hook 旧版递归找名为 `sandbox` 的字段、第一版改读 `sandboxMode` —— 这两个在用户 DSH
 * 实例里都读不到（sandbox-mode 投影单元未注册）→ 每次判「未对齐」→ 补发 `/permission` →
 * 命令成功但 `apply()` 发现已是目标档、不追加 sandbox/mode → 投影不变 → 下次还读不到 → 死循环。
 *
 * 读取优先级（任一取到合法档即返回，`null` 是合法状态=从未切档→走一次纠偏）：
 *   1. `values.permissions?.currentValue` —— ★ 权威。`permissions` 投影注册时带 wire 视图
 *      （`permission-presets/src/index.ts`：`wire.view = state => ({ currentValue: derive(state) })`），
 *      RPC 里看到的是折叠后的 `{ currentValue: '<preset>' }`，**不是**原始 state 的 `sandbox` 字段；
 *      dasep 预设名 = 沙箱档名（workspace-write / danger-full-access / read-only），直接当档用。
 *   2. `values.sandboxMode`（sandbox-mode 投影单元，部分实例有）
 *   3. 递归兜底 `findSandbox`（容忍形状演进）
 */
function readSandboxProjection(projection: unknown): SandboxMode | null {
  if (projection !== null && typeof projection === 'object') {
    const values = (projection as Record<string, unknown>).values
    if (values !== null && typeof values === 'object') {
      const v = values as Record<string, unknown>
      const fromPermissions = (v.permissions as Record<string, unknown> | undefined)?.currentValue
      if (isMode(fromPermissions)) return fromPermissions
      const fromSandboxMode = v.sandboxMode
      if (isMode(fromSandboxMode)) return fromSandboxMode
    }
  }
  return findSandbox(projection)
}

/**
 * 投影对齐：会话实际档 ≠ 目标档时补发一次 `/permission`。
 * ★ 投影直接取 store 里那份（进会话加载一次 / follow 快照回写），**不再单发 `session/projections`**。
 */
async function alignPermissionFromProjection(
  key: string,
  sid: string,
  target: SandboxMode,
  projection: unknown,
  scope: SessionScope,
): Promise<void> {
  let sessionMode: SandboxMode | null = null
  try {
    sessionMode = readSandboxProjection(projection)
  } catch (error: unknown) {
    // 投影读不到 ⇒ sessionMode 保持 null（≠ target）⇒ 走下面的对齐下发，安全的偏保守。
    log().debug('解析会话权限投影失败（按「需要对齐默认档」处理）', {
      op: 'read',
      where: `${WHERE}#alignPermissionFromProjection`,
      fields: errorFields(error, { key, sessionId: sid }),
    })
  }
  if (sessionMode !== target) await syncPermissionToSession(sid, target, scope)
}

export function useSessionPermission(sessionId?: string | null, scope: SessionScope = 'main') {
  const sid = sessionId ?? null
  const key = conversationKey(scope, sid)
  // 员工窗口（dm/team）没有会话级 UI，只占实例不发 RPC；投影由 follow 快照回写。
  useSessionStateLease(key, sid, true, scope === 'main')
  const state = useSessionState(key)

  /** 全局默认档（config.yml）——唯一还需要本地读的配置，不是会话数据。 */
  const [defaultMode, setDefaultMode] = useState<SandboxMode>(DEFAULT_PERMISSION_MODE)
  /**
   * 默认档是否已读到。★ 必须等它就绪才做投影对齐：改造前 refresh() 是
   * `await readSessionPermission() ?? await getDefaultPermission()` 之后才读投影并纠偏，
   * 若这里抢先用部署档对齐，用户把默认设成「只读」时首问会先按 workspace-write 跑。
   */
  const [defaultReady, setDefaultReady] = useState(false)
  const [switching, setSwitching] = useState(false)
  /** 投影对齐只需在「实例加载完成」时跑一次；换会话/换窗口会重新跑。 */
  const alignedKeyRef = useRef<string | null>(null)

  useEffect(() => {
    let alive = true
    void getDefaultPermission().then((m) => {
      if (alive) {
        setDefaultMode(m)
        setDefaultReady(true)
      }
    })
    return () => { alive = false }
  }, [])

  // 库值 > 用户手选（未落库）> 全局默认。全部从共享实例派生，组件不存副本。
  const raw = state.pending.permission ?? state.meta?.permission
  const mode: SandboxMode = isMode(raw) ? raw : defaultMode
  const hasProjection = state.projections !== null

  // 实例就绪 + 默认档读到之后用**同一份投影**做一次对齐；投影由 ensureSessionState 或 follow 快照写入桶。
  // ★ defaultReady 必须进 deps：两条 RPC 并行，若 store 先 ready、默认档后到，门控会先 return；
  //   不重新触发 effect 就永远不会纠偏（首问会按部署档跑，用户设的「只读」被覆盖）。
  // mode 用 ref 读最新值，避免「默认档异步到达」把对齐 effect 又拉起来重发 /permission。
  const modeRef = useRef(mode)
  modeRef.current = mode
  const projectionRef = useRef(state.projections)
  projectionRef.current = state.projections
  useEffect(() => {
    if (!sid || !defaultReady || state.phase !== 'ready' || !hasProjection) return
    if (alignedKeyRef.current === key) return
    alignedKeyRef.current = key
    void alignPermissionFromProjection(key, sid, modeRef.current, projectionRef.current, scope)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在实例就绪/默认档读到/切会话时对齐一次，mode 变化由 setMode 自行下发
  }, [key, sid, defaultReady, state.phase, hasProjection, scope])

  const refresh = useCallback(async () => {
    // 保留原有 API 语义：重新按当前共享快照对齐一次（不再发任何读请求）。
    if (!sid) return
    await alignPermissionFromProjection(key, sid, mode, state.projections, scope)
  }, [key, sid, mode, state.projections, scope])

  const setMode = useCallback(
    async (next: SandboxMode) => {
      if (switching) return
      // 乐观：pending 立即让本对话所有组件看到新档（新会话也能显示，等 submit 落库）。
      setPendingSessionMeta(key, { permission: next })
      if (!sid) return
      setSwitching(true)
      try {
        // 对话级权限：落库 dasep_session_meta.permission + 两条腿下发（只影响本会话）。
        await syncPermissionToSession(sid, next, scope)
      } finally {
        setSwitching(false)
      }
    },
    [key, sid, switching, scope],
  )

  return { mode, setMode, switching, refresh }
}
