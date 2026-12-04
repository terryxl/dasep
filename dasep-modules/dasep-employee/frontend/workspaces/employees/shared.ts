/**
 * 员工工作台拆分后的共享小工具：时间格式化 / 员工→团队名映射 / 运行设置目标。
 *
 * 都是纯函数或轻量 hook，供 Sidebar / ChatPanel / EmployeeWizard / EmpSettingDialog
 * 等拆分组件复用；不放 dasep-component（仅本工作区使用）。
 *
 * 模型下拉的**投影规则**在 `@domain/index` 的 `buildConfiguredLlmOptions()`
 * （纯逻辑，契约层）；本文件只负责取数 + React 状态 + 按 provider 分组。
 */
import { useEffect, useState } from 'react'
import { buildConfiguredLlmOptions, parseEmployeeModuleSettings } from '@domain/index'
import { type ConfiguredLlmOption, type EmployeeDetail, type ModelCatalogGroupsWire, type SettingsDescribeWire, type TeamDetail } from '@domain/index'
import { createDshRpc } from '@dasep-ai/common'
import { createRpcClient } from '@dasep-ai/component'
import type { useEmployeeRpc } from './services/employee.rpc'

/** 员工 RPC 调用器类型（拆分组件统一用它标注 props，避免各自重复推导）。 */
export type EmployeeRpc = ReturnType<typeof useEmployeeRpc>

/** G1（2026-11-01）常驻职责 wire 类型再导出（RoutinePanel 与列表组件共用一份，避免各处重复声明）。 */
export type {
  RoutineWire,
  RoutineEventKindWire,
  RoutineFrequencyWire,
  RoutineUpsertWire,
} from './services/employee.rpc'

/**
 * 把异常转成**给人看**的一句话（toast 正文用）。
 *
 * RPC 层把业务错误包成 `dsh rpc <channel>/<ns>/<method>: <业务原因>`（见
 * `dasep-common/src/rpc/index.ts`），直接把整串丢进提示会带上前缀噪音（用户看到
 * 「加载失败：dsh rpc dasep-employee/employee/remove: …」）。这里只剥传输层前缀，
 * 业务侧原文（含「还在职，请先停用再删除」这类可操作指引）原样保留。
 */
export function errText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^dsh rpc [^\s:]+:\s*/, '').trim() || raw
}

/**
 * 员工**唯一展示名**：`昵称（名字）`；没设昵称 → 只显示名字。
 *
 * 口径定版（2026-11-02，用户要求）：数字员工各处显示（单聊头、左栏行、消息头行、@ 候选、
 * 群聊头行、员工菜单、常驻职责页…）**统一**用这一个函数，别再各处手写拼接。
 *
 * 为什么不放 `@dasep-ai/common`：这是数字员工**领域语义**（哪个字段当前面、括号用全角），
 * 按项目分层约定留在模块内（见 MEMORY「模块自包含」）。
 *
 * 三种退化必须明确：
 *  - `name` 与 `nickname` 相同（有人把名字也填进昵称）→ 只显示一次，不出现「小丽（小丽）」；
 *  - `nickname` 为空白串 → 视同没设；
 *  - 两个都空 → 回落到调用方给的 `fallback`（一般是员工 id，保证不渲染空标签）。
 */
export function employeeDisplayName(
  e: { name?: string | null; nickname?: string | null } | null | undefined,
  fallback = '',
): string {
  if (e === null || e === undefined) return fallback
  const name = typeof e.name === 'string' ? e.name.trim() : ''
  const nick = typeof e.nickname === 'string' ? e.nickname.trim() : ''
  if (nick === '') return name !== '' ? name : fallback
  if (name === '' || name === nick) return nick
  return `${nick}（${name}）`
}

/**
 * 群聊**展示名**（2026-11-02）：显式群名优先；未建名群 → 成员「昵称（无昵称回落名字）」
 * 用中文逗号拼接；一个成员都解析不出 → 「未命名群聊」。
 *
 * 只做展示派生，**不落库** —— `team.name` 保持空串，成员变动后展示名自动跟随。
 * 与 `employeeDisplayName` 同层（模块领域语义，不进 @dasep-ai/common）。
 */
export function teamDisplayName(
  team: {
    name: string
    /** 兼容两种成员形状：TeamDetail.members（employeeId/memberType）与 RosterTeam.members（id/kind）。 */
    members: ReadonlyArray<{ memberType?: string; kind?: string; employeeId?: string | null; id?: string }>
  },
  employees?: ReadonlyArray<Pick<EmployeeDetail, 'id' | 'name' | 'nickname'>> | null,
): string {
  const own = typeof team.name === 'string' ? team.name.trim() : ''
  if (own !== '') return own
  const byId = new Map((employees ?? []).map((e) => [e.id, e]))
  const parts: string[] = []
  for (const m of team.members) {
    const type = m.memberType ?? m.kind
    if (type !== undefined && type !== 'employee') continue
    const mid = m.employeeId ?? m.id ?? null
    const emp = mid !== null && mid !== undefined ? byId.get(mid) : undefined
    const nick = typeof emp?.nickname === 'string' ? emp.nickname.trim() : ''
    const name = typeof emp?.name === 'string' ? emp.name.trim() : ''
    const label = nick !== '' ? nick : name
    if (label !== '') parts.push(label)
  }
  return parts.length > 0 ? parts.join('，') : '未命名群聊'
}

/** 聊天窗口时间：今天 → HH:mm；更早 → MM-DD。 */
export function fmtTime(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return d.toDateString() === now.toDateString()
    ? `${pad(d.getHours())}:${pad(d.getMinutes())}`
    : `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/* ── 「目标不可用」回执（2026-11-03）──
 * 后端 `formatUnavailableHint` 生成的助理回执末尾附原文，前端据此渲染「转交」按钮。
 * 这里**复制**一份标记与解析：前端只以 `import type` 引后端 domain（编译期擦除），
 * 引运行时值会把后端代码拖进包体，所以宁可留两条同口径的字面常量
 * （改动时两处一起改：backend/src/domain/team-router.ts 的 UNAVAILABLE_RECEIPT_MARK）。
 */
export const UNAVAILABLE_RECEIPT_MARK = '本条消息未派发'

/**
 * 系统消息发送方（后端 `employee-identity.ts` 的 SYSTEM_USER_ID / 各处 SYSTEM_SENDER_ID 同值）。
 * 闭环通知、助理回执、看板/授权/工单调度等系统侧发言都挂这个零 UUID，不是任何在册员工；
 * 前端据此渲染成中性系统通知，不套员工头像、不进 @ / 设置等员工交互。
 */
export const SYSTEM_SENDER_ID = 'user:00000000-0000-4000-8000-000000000000'

/** 判断一条聊天消息是否为系统侧发言（非员工、非真人）。 */
export function isSystemMessage(senderKind: string, senderId: string): boolean {
  return senderKind === 'human' && senderId === SYSTEM_SENDER_ID
}

/** 从「目标不可用」回执里取回原文（取不到 → 空串，按钮不渲染）。 */
export function extractUnavailableOriginal(receipt: string): string {
  if (typeof receipt !== 'string' || !receipt.includes(UNAVAILABLE_RECEIPT_MARK)) return ''
  const sep = '┈┈┈┈┈┈'
  const idx = receipt.indexOf(sep)
  return idx < 0 ? '' : receipt.slice(idx + sep.length).trim()
}

/** 员工 → 团队名列表映射（展示徽章 / 向导「所属团队」用；一名员工可在多个团队）。 */
export function buildEmployeeTeamMap(teams: TeamDetail[]): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const team of teams) {
    for (const member of team.members) {
      if (member.memberType === 'employee' && member.employeeId) {
        const list = map.get(member.employeeId) ?? []
        list.push(team.name)
        map.set(member.employeeId, list)
      }
    }
  }
  return map
}

/* ── 置顶（2026-10-30）：员工 tab 里员工/团队行的置顶标记 ──
 * 落 localStorage（纯客户端展示偏好：置顶只是排序权重，不是业务数据，不必进 dasep.db）。
 * 结构 { emp: id[], team: id[] }；写入即持久化，跨会话保留。 */
const PIN_KEY = 'dasep.employee-workspace.pinned'

export interface PinState {
  emp: string[]
  team: string[]
}

function loadPins(): PinState {
  try {
    const raw = window.localStorage.getItem(PIN_KEY)
    if (raw === null) return { emp: [], team: [] }
    const v: unknown = JSON.parse(raw)
    if (v === null || typeof v !== 'object') return { emp: [], team: [] }
    const o = v as Partial<PinState>
    return {
      emp: Array.isArray(o.emp) ? o.emp.filter((x) => typeof x === 'string') : [],
      team: Array.isArray(o.team) ? o.team.filter((x) => typeof x === 'string') : [],
    }
  } catch {
    return { emp: [], team: [] }
  }
}

/** 置顶标记 + 切换动作（员工 tab 混排列表的排序权重；localStorage 持久化）。 */
export function usePins(): {
  pins: PinState
  isPinnedEmp: (id: string) => boolean
  isPinnedTeam: (id: string) => boolean
  toggleEmp: (id: string) => void
  toggleTeam: (id: string) => void
} {
  const [pins, setPins] = useState<PinState>(loadPins)
  const persist = (next: PinState) => {
    setPins(next)
    try {
      window.localStorage.setItem(PIN_KEY, JSON.stringify(next))
    } catch {
      /* 存不进去就只在本会话生效（隐私模式等） */
    }
  }
  return {
    pins,
    isPinnedEmp: (id) => pins.emp.includes(id),
    isPinnedTeam: (id) => pins.team.includes(id),
    toggleEmp: (id) =>
      persist({
        emp: pins.emp.includes(id) ? pins.emp.filter((x) => x !== id) : [...pins.emp, id],
        team: pins.team,
      }),
    toggleTeam: (id) =>
      persist({
        emp: pins.emp,
        team: pins.team.includes(id) ? pins.team.filter((x) => x !== id) : [...pins.team, id],
      }),
  }
}

/** 单聊工具条「修改员工运行设置」弹窗的目标（模型 / 权限 / 工作空间三选一）。 */
export interface EmpSettingTarget {
  employeeId: string
  name: string
  field: 'model' | 'sandbox' | 'memory'
}

/**
 * S18b 模型下拉选项：**列 DSH 内核目录里当前能跑的 LLM**。
 *
 * 真源是 `session/modelCatalog` 的 groups（内核视角，含插件动态注册、
 * 不接 settings seam 的 provider）；`settings/describe` 退为补显示名 /
 * 点名清单 / 兜底已声明但暂时列不出模型的 route。口径与对话页「选择模型」
 * 弹层一致，判据不含任何插件名或模型名，装/卸插件自动跟随。
 *
 * 只在向导 / 弹窗挂载时拉一次（懒加载 = 用到才请求）。
 */
export function useModelOptions(): ConfiguredLlmOption[] {
  const [options, setOptions] = useState<ConfiguredLlmOption[]>([])
  useEffect(() => {
    let alive = true
    const rpc = createDshRpc()
    void (async () => {
      // 设置文档只影响显示名与补全清单，读不到不该让整个下拉变空
      // （插件模型本来就不写 settings，模型池以内核目录为准）。
      let describe: SettingsDescribeWire = { namespaces: [] }
      try {
        describe = await rpc.call<SettingsDescribeWire>('settings/describe', { args: {} })
      } catch {
        // 保持空文档，继续用 catalog
      }
      let catalog: ModelCatalogGroupsWire | null = null
      try {
        catalog = await rpc.call<ModelCatalogGroupsWire>('session/modelCatalog', { args: {} })
      } catch {
        catalog = null
      }
      if (!alive) return
      setOptions(buildConfiguredLlmOptions(describe, catalog))
    })()
    return () => {
      alive = false
    }
  }, [])
  return options
}

/** 按 provider 分组的模型选项（对话页「选择模型」弹层同款口径，用于 `<optgroup>`）。 */
export interface ModelOptionGroup {
  /** 供应商展示名（= optgroup 的 label）。 */
  readonly provider: string
  readonly options: readonly ConfiguredLlmOption[]
}

/**
 * 把平铺选项按 provider 归并，顺序沿用内核目录顺序（先出现的分组在前）。
 * 选项量只有几十到几百条，每次渲染现算即可，不必引入 useMemo。
 */
export function useGroupedModelOptions(): ModelOptionGroup[] {
  const options = useModelOptions()
  const byProvider = new Map<string, ConfiguredLlmOption[]>()
  for (const option of options) {
    const list = byProvider.get(option.provider)
    if (list) list.push(option)
    else byProvider.set(option.provider, [option])
  }
  return [...byProvider].map(([provider, list]) => ({ provider, options: list }))
}

/**
 * 「允许管家代批」开关（设置 · 数字员工 · 容错与审批）。
 *
 * 真源 = config.yml 顶层 `employeeModule.fault.leadProxyEnabled`，与后端
 * `employee-approvals.ts#decide` 读的是同一份配置。前端**只**拿它给群聊授权弹层加提示，
 * 不在这里复制「哪些能代批」的策略判定（那是后端 policyOf 的职责，复制必漂移）。
 *
 * 读失败回落 false（fail-closed）：按「一律等真人」展示，不误导用户以为管家会接手。
 * 设置改完后重新进入群聊即生效；页面常驻时由后端的代批结果（pending 消失）驱动弹层关闭。
 */
export function useLeadProxyEnabled(): boolean {
  const [enabled, setEnabled] = useState(false)
  useEffect(() => {
    let alive = true
    const client = createRpcClient()
    void client.getDesktopConfig()
      .then((cfg) => {
        if (!alive) return
        const parsed = parseEmployeeModuleSettings((cfg as Record<string, unknown>).employeeModule)
        setEnabled(parsed.fault.leadProxyEnabled === true)
      })
      .catch(() => { if (alive) setEnabled(false) })
    return () => { alive = false }
  }, [])
  return enabled
}
