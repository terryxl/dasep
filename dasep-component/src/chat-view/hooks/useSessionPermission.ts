/**
 * useSessionPermission —— 聊天输入框下方「授权」档位的**唯一来源**（全局默认 + 本次打开生效档）。
 *
 * ## 三档 = DSH sandbox mode
 * `read-only`（只读）/ `workspace-write`（可写）/ `danger-full-access`（完全控制），
 * 与 permission-presets 的预设名一一对应（见 base bundle cordis.patch.yml）。
 *
 * ## 档位从哪来：**对话级**（2026-10-20 改）——表有值用表值，无值走默认
 * - **进入会话**（新建窗口 / 打开已有对话）→ 先读该会话的 `dasep_session_meta.permission`：
 *   库里存了档（用户曾在该会话切过）就用它；没存 → 回落「设置 · 通用 · 默认操作权限」
 *   （真源 = `~/.dasep/dasep-desktop/config.yml` 的 `defaultPermission`）。
 * - **窗内点选** → 落库到**当前会话**（`sessionMeta/setPermission`）+ 两条腿下发，只影响本会话；
 * - **重开应用 / 切换会话** → 各自读各自的库值，无值再走默认 —— 天然不影响其他对话。
 *   模块级 {@link activeMode} 只作本次生效档的快照（提交前下发用），不作真源。
 *
 * ## ★ 档位优先级：对话级库值 > 全局默认（2026-10-17 起演进，10-20 定为对话级）
 * 曾经的 bug：新窗口选「只读」→ 第一条提问正确，但 `setActiveId(sid)` 让 `sessionId` 从 null
 * 变实值 → `refresh()` 重新跑 → 又把档位读回 config.yml 的全局默认并下发 → 第二条提问变回
 * workspace-write。
 * 现在的规则：**进入会话先读库，库有值用之、无值走默认**；窗内点选立即落库到该会话。
 * 会话投影只在「与会话实际档不一致」时触发一次 `/permission` 纠偏。
 *
 * ★ 所以**不再拿会话投影里的 `permissions.sandbox` 当显示值**：那是「上次在这个会话里切过的档」，
 *   按需求它不该盖过库值/默认。投影只用来判断「会话上的旧档与目标档不一致 → 要不要纠回来」——
 *   这样既保证进来就是库值或默认，又不会每次打开都白发一条 `/permission` 事件。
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
 * `await syncPermissionToSession(sid)`（与模型同步同一手法）—— 保证第一条提问就用对档位。
 *
 * 日志：scope `dasep-ui.permission`。
 * 落点：本模块同时是**设置页**读写的入口（`getDefaultPermission` / `setDefaultPermission`），
 * 不再另开 store —— 聊天侧与设置侧共用这一份，避免同一配置出现两个来源。
 */

import { useCallback, useEffect, useState } from 'react'
import { createRpcClient } from '../services/client.ts'
import type { SandboxMode } from '../components/chat/PermissionPicker.tsx'
import { errorFields } from '../services/log.ts'
import { getDefaultLogger } from "@dasep-ai/common"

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
 * 本次聊天窗打开期间生效的档位（模块级，**不落盘**）。
 * Composer 的 hook 每次落档都写这里；`useChatSession#submit` 建会话后按它下发 ——
 * 它不写 config.yml，所以「重开应用」自然重新从全局默认起算；但本次运行内一旦手选过，
 * 就以它为准（见上方「档位优先级」）。
 */
let activeMode: SandboxMode = DEFAULT_PERMISSION_MODE

/**
 * 新会话（sessionId 为 null）未建时**暂存**的手选档（null = 从没点过）。
 *
 * 只服务「首页 → 首条提问」这一个场景：会话还没建、没有可落库的 sessionId，
 * 先存内存，submit 建会话后由 {@link syncPermissionToSession} 落到 dasep_session_meta。
 * 已有会话一律以库为准（refresh 读库），**不再**用「本次运行手选过」去覆盖其他会话的默认。
 * 不用 React state：`refresh` 是异步的，用模块值才能读到**点选那一刻**的最新档。
 */
let pickedMode: SandboxMode | null = null

/** 当前生效档（供 submit 在 prompt 前下发）。 */
export function getActivePermission(): SandboxMode {
  return activeMode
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
export async function pushPermissionMode(sessionId?: string, mode: SandboxMode = activeMode): Promise<void> {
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
 */
export async function syncPermissionToSession(sid: string, mode: SandboxMode = activeMode): Promise<void> {
  const rpc = createRpcClient()
  // 先落库（对话级持久化）再下发 —— 保证「读库优先」在下次进入会话时能取到本次选择。
  try {
    await rpc.setSessionPermission(sid, mode)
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

/** 读该会话的对话级权限（`dasep_session_meta.permission`；库无值/脏值返回 null → 走默认）。 */
async function readSessionPermission(sessionId: string): Promise<SandboxMode | null> {
  try {
    const row = await createRpcClient().getSessionMeta(sessionId)
    const saved = row?.permission
    return saved !== null && saved !== undefined && isMode(saved) ? (saved as SandboxMode) : null
  } catch (error: unknown) {
    log().debug('读取对话级权限失败（按默认处理）', {
      op: 'read',
      where: `${WHERE}#readSessionPermission`,
      fields: errorFields(error, { sessionId }),
    })
    return null
  }
}

export function useSessionPermission(sessionId?: string | null) {
  // 初值先给部署档（读 config 是异步的），读到用户默认后立刻纠正；不做「闪一下旧值」。
  const [mode, setModeState] = useState<SandboxMode>(DEFAULT_PERMISSION_MODE)
  const [switching, setSwitching] = useState(false)

  /**
   * 进入会话：显示值取**对话级权限**——先读库（表有值用值），无值再回落默认
   * （config.yml 的 defaultPermission）。
   *
   * 新会话（sessionId 为 null）没会话可读：用手选暂存值（pickedMode），否则全局默认。
   * 投影只在「会话实际档 ≠ 目标档」时用来决定要不要纠一次；投影读不到时按「需要对齐」处理。
   */
  const refresh = useCallback(async () => {
    let target: SandboxMode
    if (sessionId) {
      target = (await readSessionPermission(sessionId)) ?? (await getDefaultPermission())
    } else {
      target = pickedMode ?? (await getDefaultPermission())
    }
    activeMode = target
    setModeState(target)
    if (!sessionId) return // 新窗口还没会话：只显示，下发留给 submit
    let sessionMode: SandboxMode | null = null
    try {
      const proj = await createRpcClient().projections({ sessionId })
      sessionMode = readSandboxProjection(proj)
    } catch (error: unknown) {
      // 投影读不到 ⇒ sessionMode 保持 null（≠ target）⇒ 走下面的对齐下发，安全的偏保守。
      log().debug('读取会话权限投影失败（按「需要对齐默认档」处理）', {
        op: 'read',
        where: `${WHERE}#refresh`,
        fields: errorFields(error, { sessionId }),
      })
    }
    if (sessionMode !== target) await syncPermissionToSession(sessionId, target)
  }, [sessionId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const setMode = useCallback(
    async (next: SandboxMode) => {
      if (switching) return
      // 乐观更新：先把选中态切过来（浮层不关，用户能看到单选已落到该项）。
      activeMode = next
      setModeState(next)
      if (!sessionId) {
        // 新会话还没建：先暂存手选值，submit 建会话后由 syncPermissionToSession 落库+下发。
        pickedMode = next
        return
      }
      setSwitching(true)
      try {
        // 对话级权限：落库 dasep_session_meta.permission + 两条腿下发（只影响本会话）。
        await syncPermissionToSession(sessionId, next)
      } finally {
        setSwitching(false)
      }
    },
    [sessionId, switching],
  )

  return { mode, setMode, switching, refresh }
}
