/**
 * build-skill-pack.js —— 校验 9 个基础办公技能 SKILL.md 并生成 skill-pack.json 清单。
 *
 * 职责（阶段 0）：
 *  1. 扫描 `dasep-desktop/assets/<skill-id>/SKILL.md`（基础办公技能包，随桌面包分发）；
 *  2. 校验 YAML frontmatter 完整（name / description / triggers / allow_tools / permission /
 *     risk / write_ops / output_format）；
 *  3. 静态扫描（语法层面，对齐 MVP「仅语法、不做深度 AST 安全扫描」口径）：
 *     硬编码密钥 / shell 高危命令 / 高危外联域名 —— 命中即拒绝；
 *  4. 生成 `dasep-desktop/assets/skill-pack.json`（id / version / risk / slash / tools / permission）。
 *
 * 运行（仓库根）：
 *   node scripts/build-skill-pack.js
 *
 * 退出码：0 = 全部通过并生成清单；非 0 = 存在非法技能（逐条打印原因，不写清单）。
 */
import { readdirSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const ASSETS_DIR = join(ROOT, 'dasep-desktop', 'assets')
const OUT_FILE = join(ASSETS_DIR, 'skill-pack.json')

const PACK_VERSION = '0.1.0'
const PERMISSIONS = new Set(['read-only', 'workspace-write', 'danger-full-access'])
const RISKS = new Set(['low', 'medium', 'high'])
const SLASH_RE = /^\/[a-z][a-z0-9-]*$/ // 斜杠命令：/summary 之类
const NAME_RE = /^[a-z][a-z0-9-]*$/ // 技能名 kebab-case
const FLAG_KEYS = ['write_ops']

/** 硬编码密钥启发式（语法层面，非穷尽）。 */
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/, // OpenAI 风格
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key
  /(?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?[A-Za-z0-9_\-]{12,}/i,
  /ghp_[A-Za-z0-9]{20,}/, // GitHub PAT
]
/** shell 高危命令启发式（禁止 skill 正文直接诱导执行任意 shell）。 */
const SHELL_PATTERNS = [
  /\b(?:sh|bash|zsh|cmd|powershell)\s*-c\b/,
  /\bInvoke-Expression\b|\biex\s*\(/,
  /\brm\s+(-[a-z]*r|-[a-z]*f|--recursive|--force)\b/i,
  /\bFormat\s+-Force\b|\bRemove-Item\b.*\b(Recurse|Force)\b/i,
  /\bdanger-full-access\b/, // 内置技能不得自我声明最高权限
]
/** 高危外联域名（演示级短名单；接入 guardrail 后以出网白名单为准）。 */
const HIGH_RISK_DOMAINS = [
  /\.onion\b/i,
  /\b(?:1337x|thepiratebay|rarbg|darkweb|hackforums)\./i,
]

function parseFrontmatter(raw) {
  const firstLineEnd = raw.indexOf('\n')
  if (firstLineEnd < 0 || raw.slice(0, firstLineEnd).replace(/\r$/, '') !== '---') return undefined
  const start = firstLineEnd + 1
  let lineStart = start
  while (lineStart <= raw.length) {
    const next = raw.indexOf('\n', lineStart)
    const line = raw.slice(lineStart, next < 0 ? raw.length : next).replace(/\r$/, '')
    if (line === '---') {
      return {
        data: parseYamlBlock(raw.slice(start, lineStart)),
        body: raw.slice(next < 0 ? raw.length : next + 1).trim(),
      }
    }
    if (next < 0) return undefined
    lineStart = next + 1
  }
  return undefined
}

/** 极简 YAML 标量解析（frontmatter 只含标量 / 字符串数组，够用）。返回对象或 undefined。 */
function parseYamlBlock(text) {
  const out = {}
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const colon = line.indexOf(':')
    if (colon < 0) return undefined
    const key = line.slice(0, colon).trim()
    let value = line.slice(colon + 1).trim()
    if (value.startsWith('[') && value.endsWith(']')) {
      value = value.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
    } else {
      value = value.replace(/^["']|["']$/g, '')
      if (value === 'true') value = true
      else if (value === 'false') value = false
    }
    out[key] = value
  }
  return out
}

function isString(v) { return typeof v === 'string' && v.length > 0 }
function isStrArray(v) { return Array.isArray(v) && v.every(isString) }

/** 校验单个技能，返回 { ok, errors }。 */
function validateSkill(id, raw) {
  const errors = []
  const parsed = parseFrontmatter(raw)
  if (parsed === undefined) return { ok: false, errors: ['缺少合法 YAML frontmatter（--- ... ---）'] }
  const d = parsed.data

  if (!isString(d.name) || !NAME_RE.test(d.name)) errors.push(`name 非法（需 kebab-case）：${JSON.stringify(d.name)}`)
  if (!isString(d.description)) errors.push('description 缺失')
  if (d.name !== undefined && d.name !== id) errors.push(`目录名 ${id} 与 frontmatter name ${d.name} 不一致`)
  if (!isStrArray(d.triggers) || d.triggers.length === 0 || !d.triggers.every((t) => SLASH_RE.test(t))) {
    errors.push('triggers 缺失或非法（需非空 /xxx 数组）')
  }
  if (!isStrArray(d.allow_tools) || d.allow_tools.length === 0) errors.push('allow_tools 缺失或为空')
  if (!PERMISSIONS.has(d.permission)) errors.push(`permission 非法：${JSON.stringify(d.permission)}`)
  if (!RISKS.has(d.risk)) errors.push(`risk 非法：${JSON.stringify(d.risk)}`)
  for (const k of FLAG_KEYS) if (typeof d[k] !== 'boolean') errors.push(`${k} 需为布尔`)
  if (!isString(d.output_format)) errors.push('output_format 缺失')

  // 静态扫描（正文 + frontmatter 拼接文本）
  const hay = raw
  for (const re of SECRET_PATTERNS) if (re.test(hay)) { errors.push(`静态扫描：疑似硬编码密钥（${re}）`); break }
  for (const re of SHELL_PATTERNS) if (re.test(hay)) { errors.push(`静态扫描：疑似 shell 高危命令（${re}）`); break }
  for (const re of HIGH_RISK_DOMAINS) if (re.test(hay)) { errors.push(`静态扫描：疑似高危外联域名（${re}）`); break }

  return { ok: errors.length === 0, errors }
}

function main() {
  if (!existsSync(ASSETS_DIR)) {
    console.error(`[build-skill-pack] 未找到资产目录：${ASSETS_DIR}`)
    process.exit(2)
  }
  const entries = readdirSync(ASSETS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))

  const manifest = []
  let failed = 0
  for (const entry of entries) {
    const skillDir = join(ASSETS_DIR, entry.name)
    const skillFile = join(skillDir, 'SKILL.md')
    if (!existsSync(skillFile) || !statSync(skillFile).isFile()) {
      console.error(`[${entry.name}] ✗ 缺少 SKILL.md`)
      failed++
      continue
    }
    const raw = readFileSync(skillFile, 'utf8')
    const { ok, errors } = validateSkill(entry.name, raw)
    if (!ok) {
      console.error(`[${entry.name}] ✗ 校验失败：`)
      for (const e of errors) console.error(`    - ${e}`)
      failed++
      continue
    }
    const d = parseFrontmatter(raw).data
    manifest.push({
      id: d.name,
      version: PACK_VERSION,
      risk: d.risk,
      permission: d.permission,
      write_ops: d.write_ops,
      slash: d.triggers,
      tools: d.allow_tools,
      source: 'bundled',
      modelInvocable: false,
      userInvocable: true,
    })
    console.log(`[${entry.name}] ✓ 通过（risk=${d.risk} / permission=${d.permission} / slash=${d.triggers.join(',')}）`)
  }

  if (failed > 0 || manifest.length === 0) {
    console.error(`\n[build-skill-pack] 共 ${entries.length} 个技能，${failed} 个失败，终止（不写清单）。`)
    process.exit(1)
  }

  const out = {
    pack: 'basic-office',
    version: PACK_VERSION,
    invocation: { modelInvocable: false, userInvocable: true },
    skills: manifest,
  }
  writeFileSync(OUT_FILE, `${JSON.stringify(out, null, 2)}\n`, 'utf8')
  console.log(`\n[build-skill-pack] ✓ 全部 ${manifest.length} 个技能通过，已生成 ${OUT_FILE}`)
}

main()
