/**
 * dasep-skill-pack —— 基础办公技能包（9 技能）的 DSH 侧 skill provider。
 *
 * 为什么挂在这（必须与 agent/skill 注册表同进程）：
 *  - `ctx.skills`（DSH skill 注册表）只存在于 DSH 进程；`dasep.patch.yml` 的插件跑在 dasep-host
 *    （MiniContext，无 skills 服务），摸不到它。凡要注册 skill / 拦工具 / 挂瀑布的，一律走
 *    `dasep-desktop/host/` + `DASEP_HOST_PLUGINS`（见 scripts/dev-all.js），本插件同此路径。
 *
 * 职责（阶段 0）：
 *  读取 `dasep-desktop/assets/<skill-id>/SKILL.md`（基础办公技能包），注册 9 个内置办公技能到
 *  `ctx.skills`，统一 `invocation: { modelInvocable: false, userInvocable: true }`：
 *    - 模型侧目录/工具**排除**（不注入上下文，模型不可自动调用）；
 *    - 用户侧 `/` 命令**包含**（仅用户显式 /xxx 或 @ 引用才加载正文）。
 *  读取失败/服务缺失一律降级（记录日志，不崩、不阻断 DSH 启动）。
 *
 * 不 import DSH 类型（对齐 dasep-models 约定：声明最小接口 + ctx.get），避免类型面/运行时错位。
 */
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'

const NAME = 'dasep-skill-pack'
/** cordis 插件 id，须与 scripts/dev-all.js 的 DASEP_HOST_PLUGINS 中该项 id 一致。 */
export const name = NAME
const WHERE = { file: 'dasep-desktop/host/dasep-skill-pack.ts', fn: 'apply' }
const log = () => getDefaultLogger(NAME)

/** 内置技能统一 rank（越高优先级越前；此处用低值确保胜出用户/自定义同名技能）。 */
const BUNDLED_RANK = 50

/** 资产目录：默认 = 与宿主插件同包（dasep-desktop/assets，随桌面包进安装资源）；可用环境变量覆盖。 */
function resolveAssetRoot(): string {
  const fromEnv = process.env.DASEP_SKILL_PACK_DIR
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  const here = import.meta.url
  if (typeof here === 'string' && here.startsWith('file:')) {
    // 本文件在 dasep-desktop/host/，上一级 assets = dasep-desktop/assets
    return join(dirname(fileURLToPath(here)), '..', 'assets')
  }
  // 兜底：进程 cwd（dev 下即仓库根）
  return join(process.cwd(), 'dasep-desktop', 'assets')
}

/** 极简 YAML frontmatter 解析（本包 frontmatter 只含标量 / 字符串数组，够用）。 */
function parseFrontmatter(raw: string): { data: Record<string, unknown>; body: string } | undefined {
  const firstLineEnd = raw.indexOf('\n')
  if (firstLineEnd < 0 || raw.slice(0, firstLineEnd).replace(/\r$/, '') !== '---') return undefined
  const contentStart = firstLineEnd + 1
  let lineStart = contentStart
  while (lineStart <= raw.length) {
    const next = raw.indexOf('\n', lineStart)
    const line = raw.slice(lineStart, next < 0 ? raw.length : next).replace(/\r$/, '')
    if (line === '---') {
      return {
        data: parseYamlBlock(raw.slice(contentStart, lineStart)),
        body: raw.slice(next < 0 ? raw.length : next + 1).trim(),
      }
    }
    if (next < 0) return undefined
    lineStart = next + 1
  }
  return undefined
}

function parseYamlBlock(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const key = line.slice(0, colon).trim()
    let value: unknown = line.slice(colon + 1).trim()
    if (typeof value === 'string' && value.startsWith('[') && value.endsWith(']')) {
      value = value.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
    } else if (typeof value === 'string') {
      value = value.replace(/^["']|["']$/g, '')
      if (value === 'true') value = true
      else if (value === 'false') value = false
    }
    out[key] = value
  }
  return out
}

/* ────────────────────────────────────────────────────────────────────────────
 * DSH skill 注册表的最小接口面（不 import DSH 类型，避免类型/运行时错位）。
 * 契约对齐 vendor skill/skill 注册表：registerProvider(factory) → provider。
 * ──────────────────────────────────────────────────────────────────────────── */

/** `ctx.skills` 注册表。 */
interface SkillsLike {
  registerProvider?: (factory: (control: unknown) => unknown) => unknown
}

/** skill 候选项摘要（registry 校验 name/description/invocation/provider/rank 等字段）。 */
interface SkillCandidate {
  name: string
  description: string
  invocation: { modelInvocable: boolean; userInvocable: boolean }
  source: string
  rank: number
  provider: string
  resourceBase: { kind: 'directory'; path: string }
  locator: string
  path: string
}

/** skill 完整定义 = 注册表 `get()` 返回（候选项去掉 provider 内部 locator，加 content）。 */
interface SkillDefinition {
  name: string
  description: string
  invocation: { modelInvocable: boolean; userInvocable: boolean }
  source: string
  provider: string
  resourceBase: { kind: 'directory'; path: string }
  path: string
  content: string
}

/** skill provider：list 返回候选项，get 返回完整正文。 */
interface SkillProviderLike {
  name: string
  list(): Promise<SkillCandidate[]>
  get(candidate: SkillCandidate): Promise<SkillDefinition | undefined>
}

/** 插件 apply 收到的 cordis 上下文（只声明用到的面）。 */
interface PluginContext {
  get?: (name: string, strict?: boolean) => unknown
  inject?: (deps: string[], cb: (scoped: PluginContext) => void) => void
}

/** 取 `skills` 服务；未挂载返回 undefined（不抛、不告警）。 */
function skillsService(ctx: PluginContext): SkillsLike | undefined {
  const get = ctx.get
  if (typeof get !== 'function') return undefined
  try {
    return get.call(ctx, 'skills') as SkillsLike | undefined
  } catch {
    return undefined
  }
}

/** 从资产目录发现 9 个技能，构造候选列表；读取失败跳过该技能并记日志。 */
function buildCandidates(assetRoot: string): SkillCandidate[] {
  if (!existsSync(assetRoot)) {
    log().warn(`${NAME}: 资产目录不存在，跳过内置技能注册`, { where: `${WHERE.file}#buildCandidates`, assetRoot })
    return []
  }
  const candidates: SkillCandidate[] = []
  for (const entry of readdirSync(assetRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue
    const skillDir = join(assetRoot, entry.name)
    const skillFile = join(skillDir, 'SKILL.md')
    if (!existsSync(skillFile) || !statSync(skillFile).isFile()) {
      log().warn(`${NAME}: ${entry.name} 缺少 SKILL.md，跳过`, { where: `${WHERE.file}#buildCandidates` })
      continue
    }
    const raw = readFileSync(skillFile, 'utf8')
    const parsed = parseFrontmatter(raw)
    const name = parsed?.data.name
    const description = parsed?.data.description
    if (typeof name !== 'string' || typeof description !== 'string' || name === '' || description === '') {
      log().warn(`${NAME}: ${entry.name} frontmatter 缺 name/description，跳过`, { where: `${WHERE.file}#buildCandidates` })
      continue
    }
    candidates.push({
      name,
      description,
      invocation: { modelInvocable: false, userInvocable: true },
      source: 'bundled',
      rank: BUNDLED_RANK,
      provider: NAME,
      resourceBase: { kind: 'directory', path: skillDir },
      locator: skillFile,
      path: skillFile,
    })
    log().debug(`${NAME}: 已登记内置技能 ${name}`)
  }
  return candidates
}

/**
 * 在给定作用域上注册内置技能 provider。
 * @returns true = 已完成注册（或确认资产为空，无需再等）；false = skills 服务尚未就绪，可挂懒注入重试。
 */
function registerPack(scope: PluginContext): boolean {
  const skills = skillsService(scope)
  if (skills === undefined || typeof skills.registerProvider !== 'function') return false
  const assetRoot = resolveAssetRoot()
  const candidates = buildCandidates(assetRoot)
  if (candidates.length === 0) {
    log().warn(`${NAME}: 未发现任何内置技能（assetRoot=${assetRoot}）`, { where: `${WHERE.file}#registerPack` })
    return true
  }
  const provider: SkillProviderLike = {
    name: NAME,
    list: async () => candidates,
    get: async (candidate) => {
      try {
        const raw = readFileSync(candidate.locator, 'utf8')
        const parsed = parseFrontmatter(raw)
        const { locator: _locator, ...summary } = candidate
        return { ...summary, content: parsed?.body ?? '' }
      } catch (error) {
        logCatch(log(), { ...WHERE, fn: 'get' }, error, { skill: candidate.name })
        return undefined
      }
    },
  }
  try {
    skills.registerProvider(() => provider)
    log().info(`${NAME}: 已注册 ${candidates.length} 个内置办公技能（modelInvocable=false / userInvocable=true，仅用户 / 引用才加载）`)
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'registerProvider' }, error, { count: candidates.length })
  }
  return true
}

/**
 * apply：读取 asset 并注册 9 个技能到 `ctx.skills`（user-only）。
 * 失败容忍：skills 服务缺失 / 资产缺失 → 记日志，不阻断 DSH 启动。
 * 时序：apply 时 skills 服务常常尚未 provide（与 office-tools 的 llm/tools 同口径），
 * 先即时尝试一次；未就绪则按 cordis 懒注入等 skills 就绪后补注册，避免内置技能一直漏挂。
 */
export function apply(ctx?: PluginContext): void {
  if (ctx === undefined) return
  if (registerPack(ctx)) return
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['skills'], (scoped) => { registerPack(scoped) })
      log().warn(`${NAME}: apply 时 skills 服务未就绪，已挂懒注入等待就绪后注册内置技能`, {
        where: `${WHERE.file}#apply`,
      })
    } catch (error) {
      log().warn(`${NAME}: skills 服务不可用，内置办公技能未注册（不影响 DSH 其他能力）`, {
        where: `${WHERE.file}#apply`,
        error: String(error),
      })
    }
  } else {
    log().warn(`${NAME}: skills 服务不可用，内置办公技能未注册（不影响 DSH 其他能力）`, {
      where: `${WHERE.file}#apply`,
    })
  }
}
