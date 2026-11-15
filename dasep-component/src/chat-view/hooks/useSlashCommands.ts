/**
 * DSH slash 目录 —— 聊天输入框打 `/`（或 `、`）时那个弹层的数据源。
 *
 * 一个 `/` 菜单在 DSH 里其实是**两批数据合并**（vendor client/ui-input-trigger
 * 允许同触发符注册多个 source）：
 * 1. `commands/list` —— Host 命令注册表（vendor interaction/commands，
 *    `@Remote list(agent)`）。这是真正「DSH 的命令」：/compact /goal /plan
 *    /permission /feedback 之类，按该会话的 composition 解析。
 * 2. `skills/list` —— 对该会话**对人可调**的 Skill（vendor client/ui-skill，
 *    `trigger: '/'`、order 2）。就是输入框提示里「`/` 唤起 Skill」那一批。
 *
 * 两者都**必须挂在一个会话上**：`commands/list` 是 agent-scoped 端点，线侧
 * args 要带 `agentId`（= sessionId）；`skills/list` 要 `request.sessionId`。
 * 所以本模块先解析出一个「当前 agent」：读**共享会话列表快照**
 * （`store/sessionListStore.ts`，已按活跃度降序、且已过滤墓碑 / 员工团队会话）的第一条；
 * 一条会话都没有时用 `session/create` 建一个空会话兜底 —— 否则这两个端点无从调用。
 * 解析结果与目录都模块级缓存（新鲜期 {@link FRESH_MS}），多个组件共享、单飞。
 *
 * ★ 不再自己发 `session/list`：侧栏已经拉过的那份就是权威，读它零请求；快照还空时补一次
 * 基线（状态机单飞，与侧栏首拉合并成同一发）。
 *
 * 端点与类型都在 `src/services/client.ts` / `types.ts` 收口，本文件不新增 RPC。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRpcClient, type RpcClient } from '../services/client.ts'
import type { CommandDescriptor, DasepCommandMeta, SkillEntry } from '../services/types.ts'
import { type PromptRecord, type SkillRecord, getDefaultLogger } from '@dasep-ai/common'
import { errorFields } from '../services/log.ts'
import { getFrontendConfig, invalidateFrontendConfig, type FrontendConfig } from '../engine/frontendConfig'
import { isSessionListReady, readSessionListSnapshot } from '../store/sessionListStore.ts'

const client: RpcClient = createRpcClient()
const log = getDefaultLogger('dasep-ui.slash-commands')

/** 目录新鲜期：打开菜单时若缓存在此之内就直接用，不再打后端。 */
const FRESH_MS = 60_000

/** 加载生命周期。 */
export type SlashStatus = 'idle' | 'loading' | 'ready' | 'error'

/** 一行的来源：Host 命令 / Skill / 提示词 / 本机（.agents 技能根）技能。 */
export type SlashKind = 'command' | 'skill' | 'prompt' | 'local'

/** 拍平成一行（弹层直接渲染它，不关心来源差异）。 */
export interface SlashItem {
  readonly kind: SlashKind
  /** 命令/技能名，**不含**前导斜杠；DSH 派发用的 kebab-case 英文标识。 */
  readonly name: string
  /** 一句话说明。 */
  readonly description: string
  /** 命令的输入占位提示（`/plan` 的 `[off|message]` 之类）；技能没有。 */
  readonly hint?: string
  /** 仅人工可调（对应 Skill 的 `modelInvocable === false`）。 */
  readonly userOnly?: boolean
  /** 中文显示名：菜单里 `/` 后面展示它；选中后仍按 {@link name} 插入输入框。 */
  readonly label?: string
  /** 提示词正文（kind='prompt' 时携带）：选中后整段替换触发符前的草稿，光标落末尾。 */
  readonly content?: string
  /** 来自本机技能根（`~/.agents/skills` 等 .agents 目录）的技能：行尾渲染「本地」标记。 */
  readonly local?: boolean
}

/**
 * 内置办公技能的中文显示名。
 *
 * DSH 的 skill `name` 必须是 kebab-case 英文（`skills/list` 直接把它当 `/name`），
 * 派发也按英文名查；但给中文用户看的菜单希望 `/` 后面是中文。这里只做「显示层」映射：
 * 菜单展示 label，选中后 pickSlash 仍插入英文 name，DSH 照常识别。
 */
const SKILL_LABELS: Readonly<Record<string, string>> = {
  'doc-summary': '文档摘要',
  'doc-write': '文档写作',
  'docx': 'Word文档',
  'pdf-tool': 'PDF工具',
  'xlsx-analyze': '表格分析',
  'ppt-maker': 'PPT制作',
  'meeting-minutes': '会议纪要',
  'kb-qa': '知识库问答',
  'office-translate': '文档翻译',
}

/**
 * 内置 dasep 命令的 pluginId 来源（`dasep-common/src/command/config.ts` 的
 * `BUILTIN_COMMANDS` 装配进 `ctx.dasepCommands`）。这些「内置」命令可按
 * dasep.command.yml 的 `cmd-<name>` 排除；模块注入的命令（video-hub 等，
 * 其他 pluginId）不受控。
 */
const BUILTIN_CMD_PLUGIN_IDS = new Set(['dasep-skill-pack', 'dasep-preference'])

/**
 * 内置命令短名 → 原始技能名（skillId）映射。
 *
 * `dasep-common/src/command/config.ts` 的 `skillCommand(skillId, name, ...)` 把命令
 * 的短名（`pdf`/`ppt`/`table`…）注册进 `ctx.dasepCommands`，但命令的**原始名字**是
 * `dasep-desktop/assets/<skill>/SKILL.md` 的 `name`（`pdf-tool`/`ppt-maker`…）。
 * 前端 `/` 面板显示的是中文 label，输入框插入的是 `command.name`（短名）；而配置
 * dasep.command.yml 用**原始名**（`cmd-ppt-maker`），这里把短名映射回原始名再匹配，
 * 使两种写法都能排除。preference（action 命令）无技能包，映射同 key。
 */
const CMD_TO_SKILL: Readonly<Record<string, string>> = {
  'summary': 'doc-summary',
  'draft': 'doc-write',
  'docx': 'docx',
  'pdf': 'pdf-tool',
  'table': 'xlsx-analyze',
  'ppt': 'ppt-maker',
  'minutes': 'meeting-minutes',
  'kb': 'kb-qa',
  'translate': 'office-translate',
  'preference': 'preference',
}

/** 一个分组（弹层里的分节）。 */
export interface SlashGroup {
  readonly kind: SlashKind
  readonly title: string
  readonly items: readonly SlashItem[]
}

/** 一次成功加载的完整目录。 */
export interface SlashCatalog {
  /** 这批命令/技能挂在哪个会话上（= `commands/list` 的 agentId）。 */
  readonly agentId: string
  /** vendor 命令（DSH 官方 `commands/list`）。 */
  readonly commands: readonly CommandDescriptor[]
  /** dasep 命令（`ctx.dasepCommands`，如 video-hub 的 `/视频下载`）；经 dasep-tools `commands/list` 取。 */
  readonly dasepCommands: readonly DasepCommandMeta[]
  readonly skills: readonly SkillEntry[]
  /** dasep_skill 表里被「禁用」（详情 switch 关闭）的技能名：/ 目录不出现，但技能文件保留。 */
  readonly disabledSkillNames: readonly string[]
  /** dasep.command.yml 的 excludes（原始名）：内置技能/vendor 命令/内置 dasep 命令按此隐藏。
   *  每次目录重拉都会重读配置（invalidateFrontendConfig），改 yml 后下一次 `/` 即时生效。 */
  readonly commandsExcludes: readonly string[]
  /** dasep_prompt 表（DB）的用户提示词；无执行层，选中即插入正文草稿。 */
  readonly prompts: readonly PromptRecord[]
  /** 本机技能：DSH `skills/list` 里来源为 .agents 技能根（user-agents = `~/.agents/skills`、
   *  project-agents = `<项目>/.agents/skills`）的那批。靠 SkillEntry.path 识别（vendor
   *  线格式不带 source，只有文件系统来源才有 path）。独立成组展示为「来自本机 (N)」。 */
  readonly localSkills: readonly SkillEntry[]
  /** `skills/list` 单独失败时的原因；命令照常可用。 */
  readonly skillsError: string | null
}

// —— 模块级缓存（跨组件共享） ——
let cache: { value: SlashCatalog; at: number } | null = null
let inflight: Promise<SlashCatalog> | null = null
let agentId: string | null = null
let agentIdInflight: Promise<string> | null = null

/** 取出错误码（`DshRpcError` 才有）——把 `gateway/*`、`session/not-found` 这类码也显出来。 */
function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code !== '' ? `${code}：${message}` : message
}

/**
 * 解析「把命令/技能挂在哪个会话上」。
 *
 * 优先复用最近活跃的会话（共享快照本身按活跃度降序）；一条都没有时
 * 建一个空会话 —— `commands/list` / `skills/list` 都必须有 agent 才能调用。
 * 失败不缓存，下次可重试。
 * @returns 会话 id（同时作为 `commands/list` 的 agentId）。
 */
function resolveAgentId(): Promise<string> {
  if (agentId !== null) return Promise.resolve(agentId)
  if (agentIdInflight !== null) return agentIdInflight
  const request = (async () => {
    const sessions = await readSessionListSnapshot()
    const recent = sessions[0]?.sessionId
    if (recent !== undefined) return recent
    // 空快照有两种含义，不能混同：真没有会话 → 建一个兜底；列表没读成功 → 必须失败。
    // 把读失败当「没有会话」会凭空空建一个会话塞进用户列表（原实现由 listSessions 抛错挡住）。
    if (!isSessionListReady()) throw new Error('会话列表加载失败，无法确定命令目录挂在哪个会话上')
    const created = await client.createSession({})
    log.debug('自动创建会话（命令/技能目录需要 agent）', {
      op: 'add',
      where: 'hooks/useSlashCommands.ts#resolveAgentId',
      fields: { sessionId: created.sessionId },
    })
    return created.sessionId
  })()
  agentIdInflight = request
  void request.then(
    (value) => {
      agentId = value
      if (agentIdInflight === request) agentIdInflight = null
    },
    () => {
      if (agentIdInflight === request) agentIdInflight = null
    },
  )
  return request
}

/** 拉一次目录：命令必成功，技能/提示词失败只降级（不拖垮整个菜单）；dasep 命令失败同样降级。
 *  每次调用都重读 dasep.command.yml 配置（invalidateFrontendConfig → 重新 fetch），
 *  保证改 yml 后下一次目录加载即生效。 */
async function fetchCatalog(): Promise<SlashCatalog> {
  const id = await resolveAgentId()
  invalidateFrontendConfig()
  const [commands, skills, dasepCommands, prompts, installedSkills, config, authResult] = await Promise.all([
    client.listCommands(id),
    client.listSkills(id).then(
      (value) => ({ value, error: null as string | null }),
      (error: unknown) => {
        log.warn('加载技能目录失败（仅降级，命令仍可用）', { op: 'read', where: 'hooks/useSlashCommands.ts#fetchCatalog', fields: errorFields(error) })
        return { value: [] as readonly SkillEntry[], error: errorText(error) }
      },
    ),
    client.listDasepCommands().then(
      (value) => value,
      (error: unknown) => {
        // dasep 命令取不到只降级（vendor 命令仍可用），不拖垮整个 `/` 菜单。
        log.warn('加载 dasep 命令失败（仅降级）', { op: 'read', where: 'hooks/useSlashCommands.ts#fetchCatalog', fields: errorFields(error) })
        return [] as readonly DasepCommandMeta[]
      },
    ),
    client.listPrompts().then(
      (value) => value,
      (error: unknown) => {
        // 提示词（DB）取不到只降级（技能/命令仍可用），不拖垮整个 `/` 菜单。
        log.warn('加载提示词目录失败（仅降级）', { op: 'read', where: 'hooks/useSlashCommands.ts#fetchCatalog', fields: errorFields(error) })
        return [] as readonly PromptRecord[]
      },
    ),
    client.listInstalledSkills().then(
      (value) => value,
      (error: unknown) => {
        // 技能启用状态（DB）取不到只降级：不按 disabled 过滤（技能照常全量显示），不拖垮菜单。
        log.warn('加载技能启用状态失败（仅降级，/ 目录不按禁用过滤）', { op: 'read', where: 'hooks/useSlashCommands.ts#fetchCatalog', fields: errorFields(error) })
        return [] as readonly SkillRecord[]
      },
    ),
    getFrontendConfig().then(
      (value) => value,
      (error: unknown) => {
        // 前端配置（命令排除）取不到只降级：不按 excludes 过滤（全量显示），不拖垮菜单。
        log.warn('加载命令排除配置失败（仅降级，/ 目录不按 excludes 过滤）', { op: 'read', where: 'hooks/useSlashCommands.ts#fetchCatalog', fields: errorFields(error) })
        return { excludes: [], commandsExcludes: [], startPage: null } as FrontendConfig
      },
    ),
    client.listAssetAuth().then(
      (value) => value,
      (error: unknown) => {
        // 白名单取不到只降级：不过滤（全量显示），不拖垮菜单。
        log.warn('加载资产白名单失败（仅降级，/ 目录不按白名单过滤）', { op: 'read', where: 'hooks/useSlashCommands.ts#fetchCatalog', fields: errorFields(error) })
        return { active: false, entries: [] as readonly { name: string; kind: string; state: string }[] }
      },
    ),
  ])
  const disabledSkillNames = installedSkills.filter((s) => !s.enabled).map((s) => s.name)
  // 企业态白名单：active=true 时，只在 / 目录显示 granted 技能；pending/revoked/未配置一律不出。
  // 单机态（active=false）不过滤，全量显示。
  const grantedSkillNames = new Set(
    authResult.active
      ? authResult.entries.filter((e) => e.kind === 'skill' && e.state === 'granted').map((e) => e.name)
      : [],
  )
  // 技能组以 DB（dasep_skill，enabled）为准：市场页「安装 / 卸载 / 停用 / 启用」全部写库并在
  // 成功后 invalidateSlashCatalog，/ 目录随 DB 即时同步（不受 DSH 启动扫描/watch 延迟影响）。
  // DSH `skills/list` 仅在 DB 取不到（降级为空）时兜底——正常路径 DB 永远有数据（内置技能
  // bundled 记录常驻），因此已卸载技能不会再出现在 / 目录。
  const dbEnabledSkills = installedSkills.filter((s) => s.enabled !== false)
  // .agents 技能根（本机技能）的判定：vendor 线格式不带 source，只有文件系统来源才带
  // SKILL.md 绝对路径 —— user-agents = `~/.agents/skills/...`、project-agents = `<项目>/.agents/skills/...`。
  const isLocalAgentsPath = (path: string | undefined): boolean => typeof path === 'string' && path.includes('.agents')
  const mergedSkills: readonly SkillEntry[] =
    dbEnabledSkills.length > 0
      ? dbEnabledSkills.map((s) => ({
          name: s.name,
          description: s.description || s.name,
          // 用户安装技能一律 disable-model-invocation（仅 / 人工引用）；DB 记录为准
          modelInvocable: (s.invocation?.modelInvocable ?? false) === true,
        }))
      : // DB 降级为空时按 skills/list 兜底，但 .agents 条目仍归本机组（口径不随降级漂移）
        skills.value.filter((s) => !isLocalAgentsPath(s.path))
  // 企业态白名单：active=true 时，/ 目录只出 granted 技能；pending/revoked/未配置一律隐藏。
  // 内置 bundled 技能（dasep-quickstart 等）默认不在白名单里也应放行——所以只过滤 user 安装的、
  // 且白名单 active 时不在 granted 集合里的技能。
  const filteredSkills = authResult.active
    ? mergedSkills.filter((s) => grantedSkillNames.has(s.name) || installedSkills.find((r) => r.name === s.name && r.source === 'bundled'))
    : mergedSkills
  // 本机技能（.agents 技能根）：只认 DSH skills/list 的原始条目（带 path）。DB（dasep_skill）
  // 不管这批 —— 它们不是「安装」进来的，是用户手动放在技能根下由 DSH watch 自动发现的；
  // 与技能组/禁用/排除按名字去重，避免同一行出两处。
  const dbEnabledSkillNames = new Set(mergedSkills.map((s) => s.name))
  const rawLocalSkills = skills.value.filter(
    (s) =>
      isLocalAgentsPath(s.path) &&
      !dbEnabledSkillNames.has(s.name) &&
      !disabledSkillNames.includes(s.name) &&
      !config.commandsExcludes.includes(s.name),
  )
  // 企业态白名单：本机（.agents）技能也按白名单过滤——不在 granted 集合里的一律不出。
  // 单机态不过滤。
  const localSkills = authResult.active
    ? rawLocalSkills.filter((s) => grantedSkillNames.has(s.name))
    : rawLocalSkills
  return {
    agentId: id,
    commands,
    dasepCommands,
    skills: filteredSkills,
    disabledSkillNames,
    commandsExcludes: config.commandsExcludes,
    skillsError: skills.error,
    prompts,
    localSkills,
  }
}

function loadCatalog(force: boolean): Promise<SlashCatalog> {
  if (!force && cache !== null && Date.now() - cache.at < FRESH_MS) {
    return Promise.resolve(cache.value)
  }
  if (inflight !== null) return inflight
  const request = fetchCatalog()
    .then((value) => {
      // invalidate 后（inflight 已被置 null）不再写缓存：进行中的旧请求只回调用方，不污染新目录
      if (inflight === request) cache = { value, at: Date.now() }
      return value
    })
    .finally(() => {
      if (inflight === request) inflight = null
    })
  inflight = request
  return request
}

/**
 * 使 `/` 目录缓存失效：市场页「安装 / 卸载 / 编辑覆盖 / 停用 / 启用」任一操作
 * 成功落库后调用，下一次输入 `/` 立即按最新 DB 状态出目录（不再等 FRESH_MS 过期）。
 * 进行中的拉取一并作废（不写缓存）。
 */
export function invalidateSlashCatalog(): void {
  cache = null
  inflight = null
}

/**
 * 「技能」组的行 —— 与 `/` 菜单**逐条同源**：已应用禁用（dasep_skill enabled）
 * 与 dasep.command.yml excludes 过滤（白名单过滤在 fetchCatalog 里已做）。
 *
 * 抽成纯函数是为了让 `/` 菜单与**外部消费面**（数字员工向导的 Skill 下拉）共用同一份
 * 取数 + 过滤逻辑：单一真源，两处不会漂移。
 */
function skillItemsOf(catalog: SlashCatalog): SlashItem[] {
  const commandsExcludes = catalog.commandsExcludes ?? []
  const disabledSkillSet = new Set(catalog.disabledSkillNames ?? [])
  return catalog.skills
    .filter((s) => !commandsExcludes.includes(s.name) && !disabledSkillSet.has(s.name))
    .map((skill) => ({
      kind: 'skill' as const,
      name: skill.name,
      description: skill.description,
      ...(SKILL_LABELS[skill.name] ? { label: SKILL_LABELS[skill.name] } : {}),
      ...(skill.modelInvocable ? {} : { userOnly: true }),
    }))
}

/** 「来自本机」组（.agents 技能根）的行：一律仅人工引用（userOnly）。同样被向导共用。 */
function localSkillItemsOf(catalog: SlashCatalog): SlashItem[] {
  return catalog.localSkills.map((skill) => ({
    kind: 'local' as const,
    name: skill.name,
    description: skill.description,
    local: true,
    userOnly: true,
  }))
}

export interface UseSlashCommands {
  readonly catalog: SlashCatalog | null
  readonly status: SlashStatus
  readonly error: string | null
  /** 强制重新拉取（忽略缓存）。 */
  readonly reload: () => void
  /** 分节后的行（技能 → 提示词 → 命令 → 来自本机；空组不出现）。 */
  readonly groups: readonly SlashGroup[]
  /** 拍平的全部候选（键盘上下键的顺序就是它）。 */
  readonly items: readonly SlashItem[]
}

/**
 * 订阅 DSH slash 命令 + 技能目录。
 * @param active - 是否正在使用（弹层打开时传 true 才触发加载）。
 */
export function useSlashCommands(active = true): UseSlashCommands {
  // 命令/技能排除（dasep.command.yml 的 excludes）随目录一起拉取（catalog.commandsExcludes），
  // 每次重拉目录都重读配置：改 yml 后下一次 `/` 打开即时生效。
  const [catalog, setCatalog] = useState<SlashCatalog | null>(cache?.value ?? null)
  const [status, setStatus] = useState<SlashStatus>(cache === null ? 'idle' : 'ready')
  const [error, setError] = useState<string | null>(null)

  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const refresh = useCallback(async (force: boolean) => {
    const cached = cache
    if (!force && cached !== null && Date.now() - cached.at < FRESH_MS) {
      setCatalog(cached.value)
      setStatus('ready')
      setError(null)
      return
    }
    // 已有旧数据时刷新不打 loading，避免菜单闪一下变空
    if (cached === null) setStatus('loading')
    try {
      const value = await loadCatalog(force)
      if (!alive.current) return
      setCatalog(value)
      setStatus('ready')
      setError(null)
    } catch (e: unknown) {
      if (!alive.current) return
      setError(errorText(e))
      log.warn('加载 slash 命令失败', { op: 'read', where: 'hooks/useSlashCommands.ts#refresh', fields: errorFields(e) })
      // 有旧数据就继续用旧数据，只在从未加载成功时才进入 error 态
      setStatus(cache === null ? 'error' : 'ready')
    }
  }, [])

  useEffect(() => {
    if (!active) return
    void refresh(false)
  }, [active, refresh])

  const reload = useCallback(() => {
    void refresh(true)
  }, [refresh])

  const groups = useMemo<SlashGroup[]>(() => {
    if (catalog === null) return []
    const out: SlashGroup[] = []
    // 技能在前、提示词居中、命令在后、本机技能垫底（用户高频用技能；提示词是自建文本模板）。
    // 内置项（技能 + vendor 命令 + 内置 dasep 命令）可按 dasep.command.yml 的 excludes 排除；
    // dasep-skill-pack 的 9 条技能命令不展示（技能组已是唯一入口）；模块注入的
    // dasepCommands（video-hub 等）不受控。
    const commandsExcludes = catalog.commandsExcludes ?? []
    const visibleSkills = skillItemsOf(catalog)
    if (visibleSkills.length > 0) {
      out.push({ kind: 'skill', title: '技能', items: visibleSkills })
    }
    // 提示词组：dasep_prompt 表（DB），选中后插入正文草稿（见 Composer pickSlash）。
    // 只收 state=approved 且 enabled 的可用模板（与市场页「已安装」口径一致）；name 已是
    // kebab-case，直接作为 `/` 引用名展示。
    const visiblePrompts = catalog.prompts.filter((p) => p.state === 'approved' && p.enabled !== false && p.content !== '')
    if (visiblePrompts.length > 0) {
      out.push({
        kind: 'prompt',
        title: '提示词',
        items: visiblePrompts.map((prompt) => ({
          kind: 'prompt',
          name: prompt.name,
          description: prompt.description,
          content: prompt.content,
        })),
      })
    }
    if (catalog.commands.length > 0 || catalog.dasepCommands.length > 0) {
      // vendor 命令在前、dasep 命令在后，按 name 去重（同名以 vendor 优先）。
      // 分节规则：vendor 命令 + 内置 dasep 命令 → 「命令」组；模块注入命令 → 按装配器
      // 从 plugin.manifest.yml 动态读的 moduleName 分组（如 video-hub → 「内容素材库」）；
      // 模块没回填 moduleName → 合并进「来自自定义模块」兜底组。
      const seen = new Set<string>()
      const builtinItems: SlashItem[] = []
      const moduleGroups = new Map<string, SlashItem[]>()
      for (const command of catalog.commands) {
        if (seen.has(command.name)) continue
        if (commandsExcludes.includes(command.name)) continue // 内置 vendor 命令可排除
        seen.add(command.name)
        builtinItems.push({
          kind: 'command',
          name: command.name,
          description: command.description,
          ...(command.input === undefined ? {} : { hint: command.input.hint }),
        })
      }
      for (const command of catalog.dasepCommands) {
        if (seen.has(command.name)) continue
        // 9 个内置办公技能只以「技能」形态出现，不再挂到命令组（同一批功能两套入口 → 去重：
        // 技能组 doc-summary/docx/pdf-tool… 已是唯一入口；skillCommand 注册保留，直接输入
        // /docx 等仍可执行，但不进 `/` 目录）。
        if (command.pluginId === 'dasep-skill-pack') continue
        // 内置 dasep 命令（如 dasep-preference）可按 dasep.command.yml 的 `<原始名>` 排除；
        // 模块注入的命令（video-hub 等）不受控。
        const cmdKey = CMD_TO_SKILL[command.name] ?? command.name
        if (BUILTIN_CMD_PLUGIN_IDS.has(command.pluginId ?? '') && commandsExcludes.includes(cmdKey)) continue
        seen.add(command.name)
        const item: SlashItem = {
          kind: 'command',
          name: command.name,
          description: command.description,
          ...(command.label ? { label: command.label } : {}),
          ...(command.placeholder ? { hint: command.placeholder } : {}),
        }
        if (command.moduleName) {
          const bucket = moduleGroups.get(command.moduleName)
          if (bucket) bucket.push(item)
          else moduleGroups.set(command.moduleName, [item])
        } else {
          // 模块命令没带展示名（manifest 未设置 name / 装配器未回填）→ 兜底组。
          const fallback = moduleGroups.get('来自自定义模块')
          if (fallback) fallback.push(item)
          else moduleGroups.set('来自自定义模块', [item])
        }
      }
      if (builtinItems.length > 0) out.push({ kind: 'command', title: '命令', items: builtinItems })
      for (const [title, items] of moduleGroups) {
        out.push({ kind: 'command', title, items })
      }
    }
    // 本机组：固定垫底（技能 → 提示词 → 命令 → 来自本机）。这批技能是用户手动放在
    // .agents 技能根下的（DSH watch 自动发现），与「安装」进来的技能区分开；标题带
    // 个数，行尾带「本地」标记（见 SlashMenu）。选中后的派发与普通技能一致（/name）。
    // **仅人工（userOnly）：本机技能只允许用户在 `/` 菜单里主动引用，绝不自动注入
    // 到用户问题 / 也不让模型自主派发**——对齐「只有引用时才用」的口径（无论 DSH
    // skills/list 把 modelInvocable 标成什么，前端这一组一律按引用专用处理）。
    if (catalog.localSkills.length > 0) {
      out.push({
        kind: 'local',
        title: `来自本机 (${catalog.localSkills.length})`,
        items: localSkillItemsOf(catalog),
      })
    }
    return out
  }, [catalog])

  const items = useMemo<SlashItem[]>(() => groups.flatMap((group) => group.items), [groups])

  return { catalog, status, error, reload, groups, items }
}

/** 一条技能（外部消费面用）—— 与聊天 `/` 技能组同源、同过滤。 */
export interface SlashSkillItem {
  /** 技能名（kebab-case，DSH 派发用的英文标识；写进员工配置的就是它）。 */
  readonly name: string
  /** 一句话说明（中文描述）。 */
  readonly description: string
  /** 中文显示名（内置办公技能）；无则 undefined。 */
  readonly label?: string
  /** 仅人工可调（模型不可自主派发）。 */
  readonly userOnly: boolean
  /** 来自本机 .agents 技能根（用户手动放置、DSH watch 自动发现）。 */
  readonly local: boolean
}

export interface UseSlashSkills {
  readonly items: readonly SlashSkillItem[]
  readonly status: SlashStatus
  readonly error: string | null
  /** 强制重新拉取（忽略缓存）。 */
  readonly reload: () => void
}

/**
 * 订阅与聊天 `/` 目录**完全同源、同过滤**的技能清单（数字员工向导等外部消费面用）。
 *
 * 与 `/` 菜单共用 `fetchCatalog` 与模块级缓存，因此数据源（DB `dasep_skill` 已启用技能
 * + DSH `skills/list` 里 `.agents` 技能根的本机技能）与三层过滤（禁用 /
 * dasep.command.yml excludes / 企业态白名单）**逐条一致**，两处不会漂移。
 *
 * ⚠️ 目录挂在会话上（`skills/list` 需要 agent）：无会话时会自动建一个空会话兜底，
 * 与聊天输入框行为一致。
 */
export function useSlashSkills(active = true): UseSlashSkills {
  const { catalog, status, error, reload } = useSlashCommands(active)
  const items = useMemo<SlashSkillItem[]>(() => {
    if (catalog === null) return []
    return [...skillItemsOf(catalog), ...localSkillItemsOf(catalog)].map((item) => ({
      name: item.name,
      description: item.description,
      ...(item.label === undefined ? {} : { label: item.label }),
      userOnly: item.userOnly === true,
      local: item.local === true,
    }))
  }, [catalog])
  return { items, status, error, reload }
}
