/**
 * dasep-skill-pack-index —— 技能包索引的共享读取层（host 内复用）。
 *
 * 与 `dasep-auto-tool-profile` 原私有 `skillPack()` 同源：读 `assets/skill-pack.json`
 * （env `DASEP_SKILL_PACK_DIR` 可覆盖资产根），进程内只读一次。除 id → tools 映射外，
 * 补出 slash 短名 → skillId 映射，供「前端前置写引用 / 后端解析手势」复用。
 *
 * ★ 模块技能不在 skill-pack.json 里（`dasep-modules/<mod>/skills/<id>/SKILL.md`），
 *   故额外扫一份「技能 name / frontmatter triggers → 技能 name」别名表，让 `/openapi`
 *   这类短名也能登记进本轮激活集（否则收紧准入后 openapi-forge 的工具永远上不了 wire）。
 *   两条显示前提与 `dasep-module-skills.ts` 同口径：模块已注入 + 技能未被 excludes。
 *
 * 读不到 / 结构不符 → `undefined`（消费方 fail-open：宁可多给工具，不裁错）。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getSessionSkillRefs } from '@dasep-ai/common'
import { sessionIdOf } from './dasep-capability.ts'

/** 技能包索引：skillId → 声明工具名；all = 全部技能工具名；ids = 技能 id 集；slashToId = 短名映射。 */
export interface SkillPackIndex {
  readonly map: Map<string, readonly string[]>
  readonly all: Set<string>
  readonly ids: Set<string>
  readonly slashToId: Map<string, string>
}

let cache: SkillPackIndex | undefined

/** 读技能包映射（进程内缓存）；json 与模块技能都读不到 → undefined。 */
export function loadSkillPack(): SkillPackIndex | undefined {
  if (cache !== undefined) return cache
  const map = new Map<string, readonly string[]>()
  const all = new Set<string>()
  const ids = new Set<string>()
  const slashToId = new Map<string, string>()
  try {
    const base = typeof process.env.DASEP_SKILL_PACK_DIR === 'string' && process.env.DASEP_SKILL_PACK_DIR !== ''
      ? process.env.DASEP_SKILL_PACK_DIR
      : join(dirname(fileURLToPath(import.meta.url)), '..', 'assets')
    const raw: unknown = JSON.parse(readFileSync(join(base, 'skill-pack.json'), 'utf8'))
    const skills = (raw as { skills?: unknown })?.skills
    if (Array.isArray(skills)) {
      for (const s of skills) {
        if (s === null || typeof s !== 'object') continue
        const id = (s as { id?: unknown }).id
        const tools = (s as { tools?: unknown }).tools
        const slash = (s as { slash?: unknown }).slash
        if (typeof id !== 'string' || id === '' || !Array.isArray(tools)) continue
        const names = tools.filter((t): t is string => typeof t === 'string' && t !== '')
        map.set(id, names)
        ids.add(id)
        for (const n of names) all.add(n)
        if (Array.isArray(slash)) {
          for (const sl of slash) {
            if (typeof sl === 'string' && sl !== '') slashToId.set(sl.replace(/^\//, ''), id)
          }
        }
      }
    }
  } catch {
    /* 资产缺失/损坏 → 只剩模块技能那部分；两者都空则返回 undefined */
  }
  // ★ 模块技能（`dasep-modules/<mod>/skills/<name>/SKILL.md`）也必须进这张表。
  //   它们的 `allow_tools` 是「已激活技能的工具豁免集」唯一来源（dasep-auto-tool-profile
  //   的 skillKeepFor → allowedSkillTools → pack.map），不进表 → light 档会把模块技能工具
  //   当「非核心」整批摘掉，注册侧的 `when` 准入形同虚设，表现为「/openapi-forge 引用了、
  //   技能正文也注入了，但请求底座里一个 openapi_* 都没有」（2026-11-15 实报）。
  for (const [name, tools] of moduleSkillTools()) {
    map.set(name, tools)
    ids.add(name)
    for (const n of tools) all.add(n)
  }
  if (map.size === 0) return undefined
  cache = { map, all, ids, slashToId }
  return cache
}

/* ────────────────────────────────────────────────────────────────────────────
 * 模块技能的 allow_tools（进程内缓存一次）
 * ──────────────────────────────────────────────────────────────────────────── */

let moduleToolCache: Map<string, readonly string[]> | undefined

/**
 * 扫描模块技能 frontmatter 的 `allow_tools`（`name` → 工具名列表）。
 *
 * 显示前提与 `dasep-module-skills.ts` 同口径：模块已注入（`dasep.modules.yml`）+ 技能未被
 * `dasep.command.yml` excludes。没写 `allow_tools` 的技能不进表（不产生任何豁免）。
 */
function moduleSkillTools(): Map<string, readonly string[]> {
  if (moduleToolCache !== undefined) return moduleToolCache
  const out = new Map<string, readonly string[]>()
  try {
    const root = modulesRoot()
    const enabled = enabledModuleDirs()
    const excludes = commandExcludes()
    const mods = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
    for (const mod of mods) {
      if (enabled !== undefined && !enabled.has(mod)) continue
      const skillsDir = join(root, mod, 'skills')
      if (!existsSync(skillsDir)) continue
      const dirs = readdirSync(skillsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
      for (const sd of dirs) {
        const file = join(skillsDir, sd, 'SKILL.md')
        if (!existsSync(file)) continue
        try {
          const raw = readFileSync(file, 'utf8')
          const name = fmScalar(raw, 'name')
          if (name === undefined || name === '' || excludes.has(name)) continue
          const tools = fmList(raw, 'allow_tools').filter((t) => /^[A-Za-z0-9_-]+$/.test(t))
          if (tools.length === 0) continue
          out.set(name, tools)
        } catch {
          /* 单个技能文件读坏跳过 */
        }
      }
    }
  } catch {
    /* 模块根不存在 → 空表，内置技能链路照常 */
  }
  moduleToolCache = out
  return out
}

/* ────────────────────────────────────────────────────────────────────────────
 * 模块技能别名表（进程内缓存一次）
 * ──────────────────────────────────────────────────────────────────────────── */

let moduleAliasCache: Map<string, string> | undefined

/** 模块根（本文件在 dasep-desktop/host/，上两级即仓库根）。 */
function modulesRoot(): string {
  const fromEnv = process.env.DASEP_MODULES_ROOT
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dasep-modules')
}

function repoRoot(): string {
  const fromEnv = process.env.DASEP_REPO_ROOT
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  return join(modulesRoot(), '..')
}

/** dasep.modules.yml 里启用的模块目录名（`dasep.business` → `dasep-business`）；无清单 → undefined。 */
function enabledModuleDirs(): Set<string> | undefined {
  const file = join(repoRoot(), 'dasep.modules.yml')
  if (!existsSync(file)) return undefined
  const ids = new Set<string>()
  try {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const t = line.trim()
      if (t === '' || t.startsWith('#')) continue
      const m = /^-\s*id\s*:\s*([\w.-]+)\s*$/.exec(t)
      if (m !== null) ids.add(m[1].replace(/\./g, '-'))
    }
  } catch {
    return undefined
  }
  return ids
}

/** dasep.command.yml 顶层 excludes（技能原始名）。 */
function commandExcludes(): Set<string> {
  const file = join(repoRoot(), 'dasep.command.yml')
  if (!existsSync(file)) return new Set()
  const out = new Set<string>()
  let inSec = false
  try {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (/^\s*excludes\s*:\s*$/.test(line)) { inSec = true; continue }
      if (!inSec) continue
      const m = /^\s*-\s*([\w.-]+)\s*$/.exec(line)
      if (m !== null) { out.add(m[1]); continue }
      if (/^\s*(#|$)/.test(line)) continue
      inSec = false
    }
  } catch {
    return new Set()
  }
  return out
}

/** frontmatter 标量：`name: openapi-forge`。 */
function fmScalar(raw: string, key: string): string | undefined {
  const m = new RegExp('^' + key + '\\s*:\\s*(.+)$', 'm').exec(raw)
  if (m === null) return undefined
  return m[1].trim().replace(/^["']|["']$/g, '')
}

/** frontmatter 行内数组：`triggers: [/openapi, /foo]` / `slash: [...]`. */
function fmList(raw: string, key: string): string[] {
  const m = new RegExp('^' + key + '\\s*:\\s*\\[([^\\]]*)\\]', 'm').exec(raw)
  if (m === null) return []
  return m[1].split(',').map((s) => s.trim()).filter((s) => s !== '')
}

/**
 * token（技能 name 或 frontmatter 的 triggers / slash 短名）→ 模块技能 name。
 * 扫描失败 / 模块未启用 / 技能被 excludes → 该技能不进表（等价于不认这个手势）。
 */
function moduleSkillAliases(): Map<string, string> {
  if (moduleAliasCache !== undefined) return moduleAliasCache
  const out = new Map<string, string>()
  try {
    const root = modulesRoot()
    const enabled = enabledModuleDirs()
    const excludes = commandExcludes()
    const mods = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
    for (const mod of mods) {
      if (enabled !== undefined && !enabled.has(mod)) continue
      const skillsDir = join(root, mod, 'skills')
      if (!existsSync(skillsDir)) continue
      const dirs = readdirSync(skillsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
      for (const sd of dirs) {
        const file = join(skillsDir, sd, 'SKILL.md')
        if (!existsSync(file)) continue
        try {
          const raw = readFileSync(file, 'utf8')
          const name = fmScalar(raw, 'name')
          if (name === undefined || name === '' || excludes.has(name)) continue
          out.set(name, name)
          for (const token of [...fmList(raw, 'triggers'), ...fmList(raw, 'slash')]) {
            const t = token.replace(/^\//, '').trim()
            if (t !== '') out.set(t, name)
          }
        } catch {
          /* 单个技能文件读坏跳过 */
        }
      }
    }
  } catch {
    /* 模块根不存在 → 空表，内置技能链路照常 */
  }
  moduleAliasCache = out
  return out
}

/** 用户消息首段的 `/<token>` 手势正则（token = kebab / 数字 / 下划线）。 */
const SLASH_RE = /^\s*\/([A-Za-z0-9_-]+)/

/**
 * 从用户消息首段解析命中技能的 skillId：技能 id 直配 → slash 短名 → 模块技能 name/triggers。
 * 未命中（普通文本 / 未知 slash）→ undefined。
 */
export function parseSkillRefFromText(text: string): string | undefined {
  if (typeof text !== 'string' || text.trim() === '') return undefined
  const m = SLASH_RE.exec(text)
  if (!m) return undefined
  const token = m[1]
  const pack = loadSkillPack()
  if (pack !== undefined) {
    if (pack.ids.has(token)) return token
    const mapped = pack.slashToId.get(token)
    if (mapped !== undefined) return mapped
  }
  return moduleSkillAliases().get(token)
}

/**
 * 技能工具的 `when` 准入条件（vendor `tools.register(def, { when })`，resolve 每轮实时调用）。
 *
 * 为什么用 when 而不是 restrict deny：restrict 在挂载时固化 deny 集，且先于 admitted 快照；
 * 当轮 pre-step 才补登引用时，旧 restrict 已把技能工具剔出 visible，豁免也加不回本轮快照。
 * `when` 在 `tools.resolve` 准入阶段逐工具实时读**本轮**激活集——前置写入 store 后，当轮 admitted
 * 即可包含已激活技能的工具。未激活 → false，不 admitted，模型看不到（与 restrict 隐藏等效）。
 * ★ 激活集是「本轮」语义（skill-ref-store.ts）：每轮提交先 reset 再按本轮文本登记，
 *   上一轮用过的技能不会带到下一轮，历史消息里的 `/技能` 也不回灌。
 *
 * @param skillId 该工具所属技能 id
 */
export function skillToolWhen(skillId: string): (context: { agent?: unknown }) => boolean {
  return (context: { agent?: unknown }): boolean => {
    const sid = sessionIdOf(context?.agent)
    return getSessionSkillRefs(sid).includes(skillId)
  }
}
