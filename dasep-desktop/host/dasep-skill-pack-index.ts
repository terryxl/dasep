/**
 * dasep-skill-pack-index —— 技能包索引的共享读取层（host 内复用）。
 *
 * 与 `dasep-auto-tool-profile` 原私有 `skillPack()` 同源：读 `assets/skill-pack.json`
 * （env `DASEP_SKILL_PACK_DIR` 可覆盖资产根），进程内只读一次。除 id → tools 映射外，
 * 补出 slash 短名 → skillId 映射，供「前端前置写引用 / 后端解析手势」复用。
 *
 * 读不到 / 结构不符 → `undefined`（消费方 fail-open：宁可多给工具，不裁错）。
 */
import { readFileSync } from 'node:fs'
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

/** 读技能包映射（进程内缓存）；读不到 → undefined。 */
export function loadSkillPack(): SkillPackIndex | undefined {
  if (cache !== undefined) return cache
  try {
    const base = typeof process.env.DASEP_SKILL_PACK_DIR === 'string' && process.env.DASEP_SKILL_PACK_DIR !== ''
      ? process.env.DASEP_SKILL_PACK_DIR
      : join(dirname(fileURLToPath(import.meta.url)), '..', 'assets')
    const raw: unknown = JSON.parse(readFileSync(join(base, 'skill-pack.json'), 'utf8'))
    const skills = (raw as { skills?: unknown })?.skills
    if (!Array.isArray(skills)) return undefined
    const map = new Map<string, readonly string[]>()
    const all = new Set<string>()
    const ids = new Set<string>()
    const slashToId = new Map<string, string>()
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
    if (map.size === 0) return undefined
    cache = { map, all, ids, slashToId }
    return cache
  } catch {
    return undefined
  }
}

/** 用户消息首段的 `/<token>` 手势正则（token = kebab / 数字 / 下划线）。 */
const SLASH_RE = /^\s*\/([A-Za-z0-9_-]+)/

/**
 * 从用户消息首段解析命中技能包的 skillId：先按技能 id 直配，再按 slash 短名映射。
 * 未命中（普通文本 / 未知 slash）→ undefined。
 */
export function parseSkillRefFromText(text: string): string | undefined {
  if (typeof text !== 'string' || text.trim() === '') return undefined
  const m = SLASH_RE.exec(text)
  if (!m) return undefined
  const token = m[1]
  const pack = loadSkillPack()
  if (pack === undefined) return undefined
  if (pack.ids.has(token)) return token
  return pack.slashToId.get(token)
}

/**
 * 技能工具的 `when` 准入条件（vendor `tools.register(def, { when })`，resolve 每轮实时调用）。
 *
 * 为什么用 when 而不是 restrict deny：restrict 在挂载时固化 deny 集，且先于 admitted 快照；
 * 当轮 pre-step 才补登引用时，旧 restrict 已把技能工具剔出 visible，豁免也加不回本轮快照。
 * `when` 在 `tools.resolve` 准入阶段逐工具实时读会话激活集——前置写入 store 后，当轮 admitted
 * 即可包含已激活技能的工具。未激活 → false，不 admitted，模型看不到（与 restrict 隐藏等效）。
 *
 * @param skillId 该工具所属技能 id
 */
export function skillToolWhen(skillId: string): (context: { agent?: unknown }) => boolean {
  return (context: { agent?: unknown }): boolean => {
    const sid = sessionIdOf(context?.agent)
    return getSessionSkillRefs(sid).includes(skillId)
  }
}
