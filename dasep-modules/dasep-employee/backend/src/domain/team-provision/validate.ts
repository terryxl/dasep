/**
 * 草案校验（服务端唯一入口，RPC 与协作工具共用）。
 *
 * 为什么还要再校验一次：草案可能来自前端确认卡、也可能来自模型工具调用（`unknown`），
 * 不能信任任何一端。`employee/upsert` 的服务端二次校验在这里提前跑一遍，
 * 免得事务里第 3 个员工抛错、前 2 个白建。
 */
import { loadPermissionMatrix } from '@dasep-ai/common'
import { normalizeCapabilityAllowlist, unknownCapabilities, withDefaultEmployeeCapabilities } from '../capabilities.ts'
import { EMPLOYEE_COLLAB_TOOL_ALL } from '../../collab-contract.ts'
import { lintTeamPrompt } from '../team-prompt.ts'
import {
  TEAM_DRAFT_MAX_BUSINESS_CHARS,
  TEAM_DRAFT_MAX_EMPLOYEES,
  TEAM_PROMPT_MAX_CHARS,
  type TeamDraft,
  type TeamDraftEmployee,
  type TeamDraftValidation,
  type TeamProvisionSandboxMode,
} from './contract.ts'

const SANDBOX_MODES: readonly string[] = ['read-only', 'workspace-write', 'danger-full-access']
const QUOTA_KEYS: readonly string[] = ['maxEmployees', 'maxMembers', 'maxTasks', 'maxMeetings']

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function str(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  if (t === '' || t.length > max) return undefined
  return t
}

function strList(v: unknown, maxItems: number, maxChars: number): string[] | undefined {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.length > maxItems) return undefined
  const out: string[] = []
  for (const item of v) {
    if (typeof item !== 'string') return undefined
    const t = item.trim()
    if (t === '' || t.length > maxChars) return undefined
    if (!out.includes(t)) out.push(t)
  }
  return out
}

/**
 * 能力白名单归一 + 在册硬拒，口径与 `employee-rpc.ts#upsert` 完全一致：
 * 组名（`read` / `write` …）先展开成矩阵真实工具名，再查是否在册。
 */
export function normalizeDraftCapabilities(list: readonly string[]): {
  normalized: string[]
  unknown: string[]
} {
  const matrix = loadPermissionMatrix()
  const normalized = normalizeCapabilityAllowlist([...list], matrix.toolGroups)
  const inCatalog = new Set<string>()
  for (const names of Object.values(matrix.toolGroups)) for (const n of names) inCatalog.add(n)
  return { normalized, unknown: unknownCapabilities(normalized, inCatalog, EMPLOYEE_COLLAB_TOOL_ALL) }
}

/** 严格校验并清洗草案。返回 ok=false 时 errors 可直接回给用户 / 模型。 */
export function validateTeamDraft(raw: unknown): TeamDraftValidation {
  const errors: string[] = []
  if (!isRecord(raw)) return { ok: false, errors: ['草案格式错误：必须是对象'] }

  const teamName = str(raw.teamName, 40)
  if (teamName === undefined) errors.push('团队名必须为 1–40 字非空字符串')

  const businessRaw = typeof raw.business === 'string' ? raw.business.trim() : ''
  if (businessRaw.length > TEAM_DRAFT_MAX_BUSINESS_CHARS) errors.push('业务描述过长')

  /**
   * 群级提示词（2026-11-25）：可选字段，缺省 = 不注入（团队照建）。
   * 超长**报错而不截断**：静默截断会让用户以为写进去了，实际群里每个员工都按半段规矩干活，
   * 这种错在业务结果上表现成「口径飘了」，极难归因。
   */
  let teamPrompt: string | undefined
  if (raw.teamPrompt !== undefined && raw.teamPrompt !== null) {
    if (typeof raw.teamPrompt !== 'string') {
      errors.push('群设定必须是字符串')
    } else {
      const t = raw.teamPrompt.trim()
      if (t.length > TEAM_PROMPT_MAX_CHARS) {
        errors.push(`群设定过长（${t.length} 字，上限 ${TEAM_PROMPT_MAX_CHARS} 字）`)
      } else if (t !== '') {
        // P3（2026-11-25）：进 system 段的东西先过 lint——隐形字符剔掉，覆盖型指令直接报错。
        const lint = lintTeamPrompt(t)
        if (!lint.ok) {
          errors.push(lint.reason ?? '群设定内容不合法')
        } else {
          teamPrompt = lint.cleaned.trim()
        }
      }
    }
  }

  if (!Array.isArray(raw.employees) || raw.employees.length === 0 || raw.employees.length > TEAM_DRAFT_MAX_EMPLOYEES) {
    errors.push(`员工数量必须在 1–${TEAM_DRAFT_MAX_EMPLOYEES} 之间`)
    return { ok: false, errors }
  }

  const employees: TeamDraftEmployee[] = []
  const seenKeys = new Set<string>()
  const seenNames = new Set<string>()
  for (let i = 0; i < raw.employees.length; i += 1) {
    const e = raw.employees[i]
    const at = `第 ${i + 1} 个员工`
    if (!isRecord(e)) {
      errors.push(`${at}格式错误`)
      continue
    }
    const key = str(e.key, 48) ?? `employee-${i + 1}`
    const name = str(e.name, 24)
    const role = str(e.role, 200) ?? ''
    const persona = str(e.persona, 1200) ?? ''
    const capabilities = strList(e.capabilities, 32, 64) ?? []
    const skills = strList(e.skills, 16, 64) ?? []
    const tags = strList(e.tags, 16, 24) ?? []
    const sandboxMode = typeof e.sandboxMode === 'string' && SANDBOX_MODES.includes(e.sandboxMode)
      ? (e.sandboxMode as TeamProvisionSandboxMode)
      : 'workspace-write'

    if (name === undefined) errors.push(`${at}名字必须为 1–24 字`)
    if (seenKeys.has(key)) errors.push(`${at}岗位标识重复：${key}`)
    if (name !== undefined && seenNames.has(name)) errors.push(`${at}名字重复：${name}`)
    seenKeys.add(key)
    if (name !== undefined) seenNames.add(name)

    let normalizedCaps: string[] = []
    try {
      const r = normalizeDraftCapabilities(capabilities)
      // 2026-11-26：技能草案的模型只从权限矩阵挑工具，既挑不全协作面、也常漏掉
      // read/grep/glob/write/edit 等基础工具 —— 以向导默认勾选的同一份真源整体补齐，
      // 去重保序。校验是 preview 与 commit 的唯一公共入口，补完确认卡显示的就是最终落库清单。
      normalizedCaps = withDefaultEmployeeCapabilities(r.normalized)
      if (r.unknown.length > 0) errors.push(`${at}能力白名单含未在册的工具：${r.unknown.join('、')}`)
    } catch (err) {
      errors.push(`${at}能力白名单校验失败：${err instanceof Error ? err.message : String(err)}`)
    }

    if (name !== undefined) {
      employees.push({ key, name, role, persona, capabilities: normalizedCaps, skills, tags, sandboxMode })
    }
  }

  let quota: Record<string, number> | undefined
  if (raw.quota !== undefined && raw.quota !== null) {
    if (!isRecord(raw.quota)) {
      errors.push('quota 必须是对象')
    } else {
      const q: Record<string, number> = {}
      for (const [k, v] of Object.entries(raw.quota)) {
        if (!QUOTA_KEYS.includes(k) || typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
          errors.push(`quota.${k} 不合法（只允许 ${QUOTA_KEYS.join('/')} 的非负整数）`)
        } else {
          q[k] = v
        }
      }
      quota = q
    }
  }

  if (errors.length > 0 || teamName === undefined) return { ok: false, errors }
  const draft: TeamDraft = { teamName, business: businessRaw, employees }
  if (teamPrompt !== undefined) draft.teamPrompt = teamPrompt
  if (quota !== undefined && Object.keys(quota).length > 0) draft.quota = quota
  return { ok: true, errors: [], draft }
}
