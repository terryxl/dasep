/**
 * dasep-module-skills —— 模块技能通用注册（DSH 侧 skill provider，平台通用能力）。
 *
 * 真源约定：`dasep-modules/<module-id>/skills/<skill-id>/SKILL.md`（技能随模块自治，
 * 是「所有内容全部放模块内」的落点；接云端后随模块整包发布，desktop 不持有业务技能）。
 * 作用：把各模块技能注册进 DSH `ctx.skills`，供模型在创作 / 摘要 / 业务流程中调用
 * （modelInvocable=true：模型可自动调用；userInvocable=true：用户 / 命令可显式引用）。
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
  get(candidate: SkillCandidate): Promise<{ content: string } | undefined>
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
        candidates.push({
          name: nm,
          description: desc,
          invocation: { modelInvocable: true, userInvocable: true },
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
        return { content: parsed?.body ?? '' }
      } catch (error) {
        logCatch(log(), { ...WHERE, fn: 'get' }, error, { skill: candidate.name })
        return undefined
      }
    },
  }
  try {
    skills.registerProvider(() => provider)
    log().info(NAME + ': 已注册 ' + candidates.length + ' 个模块技能（modelInvocable=true / userInvocable=true）')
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
