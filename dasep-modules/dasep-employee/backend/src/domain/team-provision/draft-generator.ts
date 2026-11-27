/**
 * 一句话 → 团队草案（2026-11-09 定版）：**唯一生成路径是模型**。
 *
 * 本文件刻意不含任何行业词表、岗位库、默认岗位或示例业务 —— 用户可能来自任何行业、
 * 任何规模、任何业务环节，岗位与团队名只能从他自己的那段自述里推导出来。
 * 代码只干四件事：装配提示词、注入运行时的能力/技能真源清单、解析模型 JSON、服务端清洗校验。
 *
 * 提示词真源：`skills/team-builder/references/draft-method.md`（方法与输出契约，通用，无示例业务）。
 * 能力清单真源：`config/permission-matrix.json` 的 `toolGroups`（经 `loadPermissionMatrix()`）；
 * 技能清单真源：`dasep_skill` 表里当前已安装且启用的记录（由调用方从 skillStore 传入）。
 * 两者都在**每次请求时**拼进 system prompt，模型只能从当次清单里挑名字，代码里不抄一份死清单。
 *
 * 失败口径：LLM 未注入 / 调用异常 / 输出不是合法草案 → 带反馈重试一次（放大 token 预算，
 * 推理型模型常把小预算耗在 thinking 上）；仍失败则抛带原因的错误，由前端确认卡原样展示。
 * 这里**不做**「兜底假草案」：写死几个岗位会回到按行业预设的老路，宁可明确报错让用户重试。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDefaultLogger, loadPermissionMatrix } from '@dasep-ai/common'
import type { DistillLlm } from '../../employee-memory-distill.ts'
import { DEFAULT_EMPLOYEE_CAPABILITIES } from '../capabilities.ts'
import {
  TEAM_DRAFT_MAX_BUSINESS_CHARS,
  TEAM_DRAFT_MAX_EMPLOYEES,
  TEAM_PROMPT_MAX_CHARS,
  businessExcerpt,
  errorContext,
  type TeamDraft,
} from './contract.ts'
import { normalizeDraftCapabilities, validateTeamDraft } from './validate.ts'

const log = () => getDefaultLogger('dasep-employee.team-provision')
const SKILL_REL = join('skills', 'team-builder')

/** 首轮 / 重试的预算：结构化 JSON 含多段 persona，推理型模型需要给足余量。 */
const FIRST_MAX_TOKENS = 4096
const RETRY_MAX_TOKENS = 8192
// 一轮超时：团队草案要产出含多段 persona 的完整 JSON，30s 对稍慢的真实模型偏紧，
// 提到 60s 给可用模型留出生成余量（模型不可用时仍会按 AbortSignal 提前中断，不会无限等）。
// 2026-11-13 二次调整 60s → 240s：doubao 走「驱动豆包客户端」的上游通道（适配器自身
// 空闲上限 300s），复杂提示词（3.5k 系统 + 大 JSON 输出）会先思考很久才吐正文；实测
// 30s/60s 超时都把还在思考的流掐成了 aborted（rawChars=0）。240s 留足思考+生成余量，
// 同时仍小于适配器 300s 空闲上限（真挂死时由适配器先报「N 秒内没有返回任何数据」）。
const LLM_TIMEOUT_MS = 240_000

/** 注入给模型的技能简介（只取 name + 一句话描述，不把整张表塞进 prompt）。 */
export interface TeamBuilderSkillBrief {
  name: string
  description: string
}

export interface BuildDraftOptions {
  /** 壳侧注入的 LLM 句柄（通常取 `getDistillLlm()`）；未注入则明确报错，不伪造草案。 */
  llm?: DistillLlm | null
  /** 当前库已安装且启用的技能；调用方过滤掉管家专用技能后传入。 */
  availableSkills?: readonly TeamBuilderSkillBrief[]
}

/** 模块根候选：显式环境变量 → 从本文件上溯 → cwd 下的仓库相对位置。 */
function candidateRoots(): string[] {
  const out: string[] = []
  const fromEnv = process.env.DASEP_EMPLOYEE_MODULE_ROOT
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') out.push(fromEnv.trim())
  try {
    let dir = dirname(fileURLToPath(import.meta.url))
    for (let i = 0; i < 7; i += 1) {
      out.push(dir)
      dir = dirname(dir)
    }
  } catch {
    // 非 file: 加载（测试桩 / 打包内联）忽略，后面还有 cwd 兜底。
  }
  out.push(join(process.cwd(), 'dasep-modules', 'dasep-employee'))
  return out
}

/** 模块根缺失只告警一次，避免每次生成草案都刷同一条（属部署问题，不是单次请求问题）。 */
let rootMissingLogged = false

/** 找到含 SKILL.md 的模块根；找不到返回 null。 */
export function resolveSkillRoot(): string | null {
  const where = 'domain/team-provision/draft-generator.ts#resolveSkillRoot'
  for (const root of candidateRoots()) {
    try {
      const file = join(root, SKILL_REL, 'SKILL.md')
      if (existsSync(file) && statSync(file).isFile()) return root
    } catch (err) {
      log().debug('团队构建助手候选模块根不可读', {
        where,
        root, error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  if (!rootMissingLogged) {
    rootMissingLogged = true
    log().warn('团队构建助手找不到模块根（提示词回落内联契约）', {
      where,
      cwd: process.cwd(), hint: 'DASEP_EMPLOYEE_MODULE_ROOT',
    })
  }
  return null
}

/** 读 references 下的提示词文件；失败返回 undefined（不抛，调用方用内联通用契约兜底）。 */
export function readReference(name: string): string | undefined {
  const root = resolveSkillRoot()
  if (root === null) return undefined
  try {
    return readFileSync(join(root, SKILL_REL, 'references', name), 'utf8')
  } catch (err) {
    log().warn('团队构建助手读取提示词失败（回落内联通用契约）', {
      where: 'domain/team-provision/draft-generator.ts#readReference',
      name, error: err instanceof Error ? err.message : String(err),
    })
    return undefined
  }
}

/**
 * md 没打进包时的内联兜底：只有方法与输出契约，没有行业、岗位或示例业务。
 * 它不是第二套「模板」，只是把 draft-method.md 的硬约束压成一段纯文本。
 */
const INLINE_METHOD = [
  '你是数字员工团队的架构助手。用户会给出一段业务自述：他做什么、平时有哪些环节、想把哪些事交给数字员工。',
  '从自述里找出反复发生的业务环节与可交付产物，用用户自己的词归并成岗位；一个岗位 = 一类能独立负责并交付的工作。',
  `岗位 1–${TEAM_DRAFT_MAX_EMPLOYEES} 个，自述提到几类活就配几个；不要按部门、职级或行业惯例补岗位，不要套固定团队名后缀。`,
  '团队名取自用户自述本身（主体、品牌、场景、目标均可），自述没有可命名信息时才用中性名。',
  'role 写清负责什么；persona 写成能直接当系统提示词用的第二人称说明，并把业务背景自然带进去。',
  'capabilities 与 skills 只能从本次给出的可用清单里挑，清单外一律不要写；不确定就留空数组。',
  '汇报进度/求助/查我名下任务/群聊发言与读消息/转派协办这 8 项协作能力由服务端为每个新员工自动加入，不要写进 capabilities，也不要删。',
  'sandboxMode：产出文件/物料的岗位用 workspace-write，纯检索/问答/审核类用 read-only，永远不要 danger-full-access。',
  'tags 取用户描述里的业务词，2–4 个。',
  // 群级提示词（2026-11-25）：这段是「整个群共读」的事实与边界，不是某个岗位的手艺。
  'teamPrompt 写这个团队「服务谁、能用哪些数据、权限到哪、交付去哪」四项，每人共读；只写事实与边界，不写某个岗位的做法（那属于 persona）；自述里没有的信息就写「待补」，不要编。',
  `只输出一个 JSON 对象：{"teamName":"字符串","teamPrompt":"字符串","employees":[{"key":"英文 kebab-case","name":"中文岗位名","role":"职责","persona":"人设提示词","capabilities":[],"skills":[],"tags":[],"sandboxMode":"workspace-write"}]}。`,
  '不要 Markdown 代码块、不要解释、不要 business / quota / model 字段，不要把系统管家写进员工清单。',
].join('\n')

/** 能力清单：从权限矩阵真源动态拼，绝不抄一份死列表。 */
function capabilitySection(): string {
  try {
    const groups = loadPermissionMatrix().toolGroups
    const lines = Object.entries(groups).map(([group, names]) => `- ${group}：${names.join('、')}`)
    return [
      '## 当前可用能力清单（capabilities 只能从这里挑）',
      ...lines,
      '写组名，或写组内的具体工具名都可以；组名会被服务端展开成该组全部工具。清单外的名字一律不要写。',
      '不确定就少写或留空数组，服务端会补默认能力。',
    ].join('\n')
  } catch (err) {
    log().warn('团队构建助手读取权限矩阵失败（本次能力清单置空）', {
      where: 'domain/team-provision/draft-generator.ts#capabilitySection',
      error: err instanceof Error ? err.message : String(err),
    })
    return [
      '## 当前可用能力清单',
      '本次未能读取能力清单，capabilities 一律留空数组（服务端会补默认能力）。',
    ].join('\n')
  }
}

/** 技能清单：由调用方从 dasep_skill 现读，禁用/未安装的根本不出现在提示词里。 */
function skillSection(briefs: readonly TeamBuilderSkillBrief[] | undefined): string {
  if (briefs === undefined || briefs.length === 0) {
    return ['## 当前可用技能清单', '本次没有可用技能，skills 一律留空数组。'].join('\n')
  }
  const lines = briefs.slice(0, 80).map((s) =>
    `- ${s.name}：${s.description.replace(/\s+/g, ' ').trim().slice(0, 60)}`)
  return [
    '## 当前可用技能清单（skills 只能从这里挑，写 name）',
    ...lines,
    '清单外的名字会被服务端静默过滤；不确定就留空数组。',
  ].join('\n')
}

function buildSystem(briefs: readonly TeamBuilderSkillBrief[] | undefined): string {
  return [
    readReference('draft-method.md') ?? INLINE_METHOD,
    capabilitySection(),
    skillSection(briefs),
    [
      '## 硬约束',
      `- employees 至少 1 个、最多 ${TEAM_DRAFT_MAX_EMPLOYEES} 个；同一份草案里 key 与 name 都不重复。`,
      `- teamPrompt 可省略；写了就 ≤ ${TEAM_PROMPT_MAX_CHARS} 字，且只写群级事实与边界（服务对象 / 数据口径 / 权限与发布 / 交付去处）。`,
      '只输出 JSON 对象本身，不要代码块、不要前后缀、不要解释。',
    ].join('\n'),
  ].join('\n\n')
}

/** 从模型输出里抠出第一个完整 JSON 对象（跳过围栏、前后缀，字符串内的括号不算）。 */
function extractJsonObject(raw: string): string | null {
  let t = raw.trim()
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t)
  if (fence !== null && fence[1] !== undefined) t = fence[1].trim()
  const start = t.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < t.length; i += 1) {
    const c = t[i]
    if (inString) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') inString = true
    else if (c === '{') depth += 1
    else if (c === '}') {
      depth -= 1
      if (depth === 0) return t.slice(start, i + 1)
    }
  }
  return null
}

function stringList(v: unknown, max: number): string[] {
  if (!Array.isArray(v)) return []
  return v.filter((s): s is string => typeof s === 'string' && s.trim() !== '')
    .map((s) => s.trim().slice(0, max))
    .slice(0, 32)
}

/**
 * 模型字段清洗：key 缺失/重复自动补、能力按在册清单归一并剔除编造名、
 * 空能力补系统默认（空白名单 = 员工一个本地工具都没有）、权限档收敛成两档。
 * 这里不替模型改岗位名或职责 —— 那些属于「替用户决定」，宁可让校验报错重试。
 */
function cleanEmployees(
  list: readonly unknown[],
  skillNames: ReadonlySet<string> | null,
): Record<string, unknown>[] {
  const seenKeys = new Set<string>()
  return list.map((item, i) => {
    const e = (typeof item === 'object' && item !== null && !Array.isArray(item))
      ? item as Record<string, unknown>
      : {}
    let key = typeof e.key === 'string' ? e.key.trim() : ''
    if (key === '' || seenKeys.has(key)) key = `employee-${i + 1}`
    seenKeys.add(key)

    let capabilities: string[]
    try {
      const r = normalizeDraftCapabilities(stringList(e.capabilities, 64))
      capabilities = r.normalized.filter((c) => !r.unknown.includes(c))
    } catch {
      capabilities = [...DEFAULT_EMPLOYEE_CAPABILITIES]
    }
    if (capabilities.length === 0) capabilities = [...DEFAULT_EMPLOYEE_CAPABILITIES]

    return {
      key,
      name: typeof e.name === 'string' ? e.name : '',
      role: typeof e.role === 'string' ? e.role : '',
      persona: typeof e.persona === 'string' ? e.persona : '',
      capabilities,
      // 清单现读注入了就按真源裁掉没装/禁用的技能名，别让确认卡显示不存在的技能。
      skills: stringList(e.skills, 64).filter((s) => skillNames === null || skillNames.has(s)),
      tags: stringList(e.tags, 24),
      sandboxMode: e.sandboxMode === 'read-only' ? 'read-only' : 'workspace-write',
    }
  })
}

function parseDraftJson(raw: string): { teamName: string; employees: readonly unknown[]; teamPrompt?: string } {
  const json = extractJsonObject(raw)
  if (json === null) throw new Error('模型没有返回完整的 JSON 对象')
  const parsed: unknown = JSON.parse(json)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('模型返回的不是 JSON 对象')
  }
  const obj = parsed as Record<string, unknown>
  const teamName = obj.teamName
  const employees = obj.employees
  if (typeof teamName !== 'string' || !Array.isArray(employees)) {
    throw new Error('缺少 teamName 或 employees')
  }
  if (employees.length < 1 || employees.length > TEAM_DRAFT_MAX_EMPLOYEES) {
    throw new Error(`employees 数量必须在 1–${TEAM_DRAFT_MAX_EMPLOYEES} 之间`)
  }
  // 群设定：可选字段。模型没写就留空（团队照建），服务端校验只管长度，不替模型编内容。
  const teamPrompt = typeof obj.teamPrompt === 'string' && obj.teamPrompt.trim() !== ''
    ? obj.teamPrompt
    : undefined
  return teamPrompt === undefined ? { teamName, employees } : { teamName, employees, teamPrompt }
}

/**
 * 一句话 → 已校验清洗的 TeamDraft。零写库；落库只在 `teamProvision.commit`。
 *
 * 两轮尝试：第一轮直接生成，第二轮把第一轮的校验错误回灌给模型并放大 token 预算。
 * 全部失败抛带原因的错误 —— 前端确认卡会原样展示，绝不回落到写死的岗位清单。
 */

/**
 * 模型不可用的错误（重试无意义）：超时 / 中断 / 未配置 / 零输出。
 * 这类失败放大 token 预算也救不回一个没响应的模型，应当直接失败，避免把等待时间翻倍
 * （30s×2 → 60s）还误导日志「首轮不合格重试」。
 * 与之相对，「模型有输出但格式 / 校验不合格」才值得把错误回灌再试一次。
 */
function isModelUnavailableError(msg: string): boolean {
  return /终止原因：aborted|aborted|超时|timeout|提前结束|响应被中断|当前没有可用模型|无可用模型|请先在[「"']?设置\s*·\s*模型[」"']?里配置模型|未配置默认模型|模型没有返回内容/i.test(msg)
}

export async function buildTeamDraft(business: string, options: BuildDraftOptions = {}): Promise<TeamDraft> {
  const started = Date.now()
  const where = 'domain/team-provision/draft-generator.ts#buildTeamDraft'
  const text = business.trim().slice(0, TEAM_DRAFT_MAX_BUSINESS_CHARS)
  /** 每次日志都带这份现场：用户说了什么、当次清单有多大、第几轮、耗时。 */
  const context = {
    businessChars: text.length,
    business: businessExcerpt(text),
    availableSkills: options.availableSkills?.length ?? 0,
  }
  if (text === '') {
    log().warn('团队草案生成入参为空', { where, ...context })
    throw new Error('请先描述你的业务（做什么、平时有哪些环节、想让数字员工分担什么）')
  }
  const llm = options.llm ?? null
  if (llm === null) {
    log().warn('团队草案生成无可用模型（不伪造岗位）', { where, ...context })
    throw new Error('当前没有可用模型，无法生成团队方案。请先在「设置 · 模型」里配置模型后重试。')
  }
  const system = buildSystem(options.availableSkills)
  const skillNames = options.availableSkills === undefined
    ? null
    : new Set(options.availableSkills.map((s) => s.name))
  log().info('团队草案生成启动', {
    where,
    ...context, maxAttempts: 2, systemChars: system.length, firstMaxTokens: FIRST_MAX_TOKENS,
  })
  let lastError = '模型未返回可解析的草案'
  let lastRaw = ''

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const attemptStarted = Date.now()
    const prompt = attempt === 0
      ? text
      : `${text}\n\n【上一次输出不合格，请修正后重新只输出 JSON】\n${lastError}`
    const round = {
      ...context,
      attempt: attempt + 1,
      maxTokens: attempt === 0 ? FIRST_MAX_TOKENS : RETRY_MAX_TOKENS,
    }
    try {
      lastRaw = await llm({
        system,
        prompt,
        maxTokens: round.maxTokens,
        timeoutMs: LLM_TIMEOUT_MS,
      })
      const parsed = parseDraftJson(lastRaw)
      const candidate: unknown = {
        teamName: parsed.teamName,
        business: text,
        ...(parsed.teamPrompt === undefined ? {} : { teamPrompt: parsed.teamPrompt }),
        employees: cleanEmployees(parsed.employees, skillNames),
      }
      const v = validateTeamDraft(candidate)
      if (v.ok && v.draft !== undefined) {
        log().info('团队草案生成通过校验', {
          where,
          ...round, teamName: v.draft.teamName, employees: v.draft.employees.length,
          rawChars: lastRaw.length, attemptMs: Date.now() - attemptStarted,
          elapsedMs: Date.now() - started,
        })
        return v.draft
      }
      lastError = v.errors.length > 0 ? v.errors.join('；') : '草案未通过服务端校验'
      // 带上模型原始输出片段：事后能看出是格式错、字段错还是编造了清单外的名字。
      log().warn('团队草案未通过校验（回灌错误重试）', {
        where,
        ...round, errors: v.errors, parsedTeamName: parsed.teamName,
        parsedEmployees: parsed.employees.length,
        rawChars: lastRaw.length, rawExcerpt: businessExcerpt(lastRaw, 300),
        attemptMs: Date.now() - attemptStarted,
      })
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      log().warn('团队草案生成本轮失败', {
        where,
        ...round, rawChars: lastRaw.length,
        rawExcerpt: businessExcerpt(lastRaw, 300),
        attemptMs: Date.now() - attemptStarted, elapsedMs: Date.now() - started,
        ...errorContext(err),
      })
    }
    if (attempt === 0) {
      if (isModelUnavailableError(lastError)) {
        // 模型没响应（超时 / 中断 / 未配置 / 零输出）：再放大预算也救不回，直接失败，
        // 避免把等待时间翻倍（60s×2）并误导日志「首轮不合格重试」。
        log().info('团队草案首轮即模型不可用，直接失败（不再放大预算重试）', {
          where,
          ...context, reason: businessExcerpt(lastError, 300),
        })
        break
      }
      log().info('团队草案首轮不合格，放大预算重试一次', {
        where,
        ...context, reason: businessExcerpt(lastError, 300), retryMaxTokens: RETRY_MAX_TOKENS,
      })
    }
  }
  log().error('团队草案生成最终失败（两轮均未产出合法草案）', {
    where,
    ...context, attempts: 2, lastError,
    rawExcerpt: businessExcerpt(lastRaw, 300), elapsedMs: Date.now() - started,
  })
  throw new Error(`团队草案生成失败：${lastError}`)
}
