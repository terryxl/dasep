/**
 * dasep-module-skills —— 模块技能通用注册（DSH 侧 skill provider，平台通用能力）。
 *
 * 真源约定：`dasep-modules/<module-id>/skills/<skill-id>/SKILL.md`（技能随模块自治，
 * 是「所有内容全部放模块内」的落点；接云端后随模块整包发布，desktop 不持有业务技能）。
 * 作用：把各模块技能注册进 DSH `ctx.skills`，供用户显式 `/技能` 引用时加载正文。
 * ★ modelInvocable=false（与内置办公技能同口径）：技能名/描述不进 `<available_skills>`
 *   目录、模型不可自动调用 —— 用户没手动使用技能时，技能本身及其工具严禁进上下文
 *   （2026-11-14 用户口径）。userInvocable=true 保留 `/` 手势这条唯一入口。
 * 注册 id 统一为 `<module-id>.<skill-id>`，跨模块同名天然隔离。
 *
 * 为什么挂在这（必须与 agent/skill 注册表同进程）：`ctx.skills` 只存在于 DSH 进程；
 * dasep.patch.yml 的插件跑在 dasep-host（MiniContext，无 skills 服务），摸不到它。
 * 失败容忍：skills 服务缺失 / 模块目录缺失 → 记日志降级，不阻断 DSH 启动。
 * 不 import DSH 类型（对齐 dasep-models 约定：声明最小接口 + ctx.get）。
 */
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'

const NAME = 'dasep-module-skills'
/** cordis 插件 id，须与 scripts/dev-all.js 的 DASEP_HOST_PLUGINS 中该项 id 一致。 */
export const name = NAME
const FILE = 'dasep-desktop/host/dasep-module-skills.ts'
const WHERE = { file: FILE, fn: 'apply' }
const log = () => getDefaultLogger(NAME)

/** 模块技能统一 rank（内置办公技能 50 且仅 userInvocable；模块技能给 60 靠后，不挤压内置）。 */
const MODULE_SKILL_RANK = 60

/** 模块根：默认 = 仓库 dasep-modules（本文件在 dasep-desktop/host/，上两级即仓库根）；可用环境变量覆盖。 */
function resolveModulesRoot(): string {
  const fromEnv = process.env.DASEP_MODULES_ROOT
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  const here = import.meta.url
  if (typeof here === 'string' && here.startsWith('file:')) {
    return join(dirname(fileURLToPath(here)), '..', '..', 'dasep-modules')
  }
  return join(process.cwd(), 'dasep-modules')
}

/** 仓库根（= 模块根的上一级，dasep.modules.yml / dasep.command.yml 所在处）；可用环境变量覆盖。 */
function resolveRepoRoot(modulesRoot: string): string {
  const fromEnv = process.env.DASEP_REPO_ROOT
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  return join(modulesRoot, '..')
}

/**
 * 读取 dasep.modules.yml 里**已启用**的模块 id（`- id: xxx`，注释行忽略）。
 *
 * ★ 为什么技能注册要看这份清单：模块技能的显示前提是「模块被注入」——
 *   dasep.modules.yml 里把 `- id: dasep.business` 注释掉，等价于该模块不存在，
 *   其 skills/ 目录下的技能不该再被注册（否则会出现「模块没加载、技能却还在菜单里」
 *   的半死状态：技能能进上下文，但它依赖的工具/页面全没装配）。
 *
 * @returns `undefined` = 没有清单文件（不限制，兼容旧环境）；`Set`（含空集）= 严格按清单。
 */
function readEnabledModuleIds(repoRoot: string): Set<string> | undefined {
  const file = join(repoRoot, 'dasep.modules.yml')
  if (!existsSync(file)) return undefined
  const ids = new Set<string>()
  try {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const t = line.trim()
      if (t === '' || t.startsWith('#')) continue
      const m = /^-\s*id\s*:\s*([\w.-]+)\s*$/.exec(t)
      if (m !== null) ids.add(m[1])
    }
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'readEnabledModuleIds' }, error, { file })
    return undefined
  }
  return ids
}

/**
 * 读取 dasep.command.yml 顶层 excludes（斜杠命令/技能**原始名**）。
 *
 * ★ 技能的第二道开关：出现在 excludes 里的技能不显示、不注册。逐行解析
 *   （`- 项` 收集；注释 / 空行跳过不中断段，与 vite.config 的 resolveCommandExcludes 同规则）。
 *   openapi-forge 这类「技能 + 工具」组合还有连带效果：技能不被 session 引用时，
 *   模块侧按 `skillToolWhen` 注册的那批工具也不会进 wire。
 */
function readCommandExcludes(repoRoot: string): Set<string> {
  const file = join(repoRoot, 'dasep.command.yml')
  if (!existsSync(file)) return new Set()
  const out = new Set<string>()
  let inSec = false
  try {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (/^\s*excludes\s*:\s*$/.test(line)) {
        inSec = true
        continue
      }
      if (!inSec) continue
      const m = /^\s*-\s*([\w.-]+)\s*$/.exec(line)
      if (m !== null) {
        out.add(m[1])
        continue
      }
      if (/^\s*(#|$)/.test(line)) continue // 注释 / 空行：跳过不中断
      inSec = false // 其他内容 → 段结束
    }
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'readCommandExcludes' }, error, { file })
  }
  return out
}

/** 极简 YAML frontmatter 解析（本扫描只需 name/description 标量；与 dasep-skill-pack 同款）。 */
function parseFrontmatter(raw: string): { data: Record<string, unknown>; body: string } | undefined {
  const firstLineEnd = raw.indexOf('\n')
  if (firstLineEnd < 0 || raw.slice(0, firstLineEnd).replace(/\r$/, '') !== '---') return undefined
  const contentStart = firstLineEnd + 1
  let lineStart = contentStart
  while (lineStart <= raw.length) {
    const next = raw.indexOf('\n', lineStart)
    const line = raw.slice(lineStart, next < 0 ? raw.length : next).replace(/\r$/, '')
    if (line === '---') {
      const data: Record<string, unknown> = {}
      for (const rawLine of raw.slice(contentStart, lineStart).split('\n')) {
        const t = rawLine.trim()
        if (!t || t.startsWith('#')) continue
        const c = t.indexOf(':')
        if (c < 0) continue
        const key = t.slice(0, c).trim()
        let v: unknown = t.slice(c + 1).trim()
        if (typeof v === 'string') {
          v = v.replace(/^["']|["']$/g, '')
          if (v === 'true') v = true
          else if (v === 'false') v = false
        }
        data[key] = v
      }
      return { data, body: raw.slice(next < 0 ? raw.length : next + 1).trim() }
    }
    if (next < 0) return undefined
    lineStart = next + 1
  }
  return undefined
}

/* ────────────────────────────────────────────────────────────────────────────
 * DSH skill 注册表的最小接口面（不 import DSH 类型，契约对齐 dasep-skill-pack）。
 * ──────────────────────────────────────────────────────────────────────────── */

interface SkillsLike {
  registerProvider?: (factory: (control: unknown) => unknown) => unknown
}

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

interface SkillProviderLike {
  name: string
  list(): Promise<SkillCandidate[]>
  /** 返回**完整技能定义**（name/description/invocation/source/provider/path/content，见 vendor
   *  `validateDefinition`）；只回 `{ content }` 会被判成「name 不是字符串」而整轮报错。 */
  get(candidate: SkillCandidate): Promise<Record<string, unknown> | undefined>
}

interface PluginContext {
  get?: (name: string, strict?: boolean) => unknown
  inject?: (deps: string[], cb: (scoped: PluginContext) => void) => void
}

function skillsService(ctx: PluginContext): SkillsLike | undefined {
  const get = ctx.get
  if (typeof get !== 'function') return undefined
  try {
    return get.call(ctx, 'skills') as SkillsLike | undefined
  } catch {
    return undefined
  }
}

/** 扫描 dasep-modules/<module>/skills/<skill>/SKILL.md，构造候选；读取失败跳过并记日志。 */
function buildCandidates(root: string): SkillCandidate[] {
  if (!existsSync(root)) {
    log().warn(NAME + ': 模块根不存在，跳过模块技能注册', { where: FILE + '#buildCandidates', root })
    return []
  }
  const repoRoot = resolveRepoRoot(root)
  // 前提一：模块必须被注入（dasep.modules.yml）。undefined = 无清单 → 不限制。
  const enabledIds = readEnabledModuleIds(repoRoot)
  const enabledDirs =
    enabledIds === undefined ? undefined : new Set([...enabledIds].map((id) => id.replace(/\./g, '-')))
  // 前提二：技能名不在 dasep.command.yml 的 excludes 里。
  const cmdExcludes = readCommandExcludes(repoRoot)
  const candidates: SkillCandidate[] = []
  let modules: string[]
  try {
    modules = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort()
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'buildCandidates#modules' }, error, { root })
    return candidates
  }
  for (const mod of modules) {
    // 前提一：模块没在 dasep.modules.yml 里启用 → 它的技能一律不注册（模块不存在）。
    if (enabledDirs !== undefined && !enabledDirs.has(mod)) {
      log().debug(NAME + ': ' + mod + ' 未在 dasep.modules.yml 启用，跳过其技能')
      continue
    }
    const skillsDir = join(root, mod, 'skills')
    if (!existsSync(skillsDir)) continue
    let skillDirs: string[]
    try {
      skillDirs = readdirSync(skillsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort()
    } catch (error) {
      logCatch(log(), { ...WHERE, fn: 'buildCandidates#skills' }, error, { module: mod, skillsDir })
      continue
    }
    for (const skillId of skillDirs) {
      const skillDir = join(skillsDir, skillId)
      const skillFile = join(skillDir, 'SKILL.md')
      if (!existsSync(skillFile) || !statSync(skillFile).isFile()) {
        log().warn(NAME + ': ' + mod + '/' + skillId + ' 缺 SKILL.md，跳过', { where: FILE + '#buildCandidates' })
        continue
      }
      try {
        const parsed = parseFrontmatter(readFileSync(skillFile, 'utf8'))
        const nm = parsed?.data.name
        const desc = parsed?.data.description
        if (typeof nm !== 'string' || typeof desc !== 'string' || nm === '' || desc === '') {
          log().warn(NAME + ': ' + mod + '/' + skillId + ' frontmatter 缺 name/description，跳过', {
            where: FILE + '#buildCandidates',
          })
          continue
        }
        // 前提二：技能被 dasep.command.yml 排除 → 不注册（`/` 菜单不显示，模块工具随之不上 wire）。
        if (cmdExcludes.has(nm)) {
          log().info(NAME + ': ' + nm + ' 在 dasep.command.yml excludes 中，跳过', { where: FILE + '#buildCandidates' })
          continue
        }
        candidates.push({
          name: nm,
          description: desc,
          // ★ 与内置办公技能（dasep-skill-pack.ts）同口径：模型侧目录/工具一律排除，
          //   只在用户显式 `/技能` 引用时由 vendor tool-skill 的 pre-step 注入正文。
          //   modelInvocable=true 会让技能名+描述进 <available_skills> 目录（上下文），
          //   并教模型「任务匹配就自动调 skill 工具」——违反「没手动用就不进上下文」口径。
          invocation: { modelInvocable: false, userInvocable: true },
          source: 'module:' + mod,
          rank: MODULE_SKILL_RANK,
          provider: NAME,
          resourceBase: { kind: 'directory', path: skillDir },
          locator: skillFile,
          path: skillFile,
        })
        log().debug(NAME + ': 已登记模块技能 ' + nm + '（' + mod + '/' + skillId + '）')
      } catch (error) {
        logCatch(log(), { ...WHERE, fn: 'buildCandidates#read' }, error, { module: mod, skillId })
      }
    }
  }
  return candidates
}

/**
 * 在给定作用域上注册模块技能 provider。
 * @returns true = 已完成注册（或确认无模块技能，无需再等）；false = skills 服务尚未就绪，可挂懒注入重试。
 */
function registerModulePack(scope: PluginContext): boolean {
  const skills = skillsService(scope)
  if (skills === undefined || typeof skills.registerProvider !== 'function') return false
  const candidates = buildCandidates(resolveModulesRoot())
  if (candidates.length === 0) {
    log().info(NAME + ': dasep-modules/*/skills 下未发现模块技能')
    return true
  }
  const provider: SkillProviderLike = {
    name: NAME,
    list: async () => candidates,
    get: async (candidate) => {
      try {
        const parsed = parseFrontmatter(readFileSync(candidate.locator, 'utf8'))
        // ⚠️ 必须返回**完整定义**而不是 `{ content }`：vendor 的 `skills.get()` 拿到后
        // 会跑 validateDefinition()（skill/src/index.ts:748-767），第一件事就是
        // `typeof skill.name !== 'string'` → 抛 `loaded skill name must be a string`。
        // 症状：任何 `/模块技能` 调用**立刻**失败，turn/end reason=error、0s、无任何回复
        // （2026-11-15 实报：/openapi-forge 连续 3 轮都是这个错误）。
        // 口径与 dasep-skill-pack.ts 一致：candidate 去掉内部字段 locator，其余原样带上。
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
    log().info(NAME + ': 已注册 ' + candidates.length + ' 个模块技能（modelInvocable=false = 不进上下文 / userInvocable=true = 仅 / 引用）')
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'registerProvider' }, error, { count: candidates.length })
  }
  return true
}

/**
 * apply：扫描模块技能目录并注册到 `ctx.skills`（modelInvocable=true / userInvocable=true）。
 * 失败容忍：skills 服务缺失 / 无模块技能 → 记日志，不阻断 DSH 启动。
 * 时序：apply 时 skills 服务常常尚未 provide（与 dasep-skill-pack / office-tools 同口径），
 * 先即时尝试一次；未就绪则按 cordis 懒注入等 skills 就绪后补注册。
 */
export function apply(ctx?: PluginContext): void {
  if (ctx === undefined) return
  if (registerModulePack(ctx)) return
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['skills'], (scoped) => { registerModulePack(scoped) })
      log().warn(NAME + ': apply 时 skills 服务未就绪，已挂懒注入等待就绪后注册模块技能', { where: FILE + '#apply' })
    } catch (error) {
      log().warn(NAME + ': skills 服务不可用，模块技能未注册（不影响 DSH 其他能力）', { where: FILE + '#apply', error: String(error) })
    }
  } else {
    log().warn(NAME + ': skills 服务不可用，模块技能未注册（不影响 DSH 其他能力）', { where: FILE + '#apply' })
  }
}
