/**
 * 技能安装包解析（纯函数，Node 侧）—— zip 安全解压 + SKILL.md frontmatter 校验 + 名称规则。
 *
 * 定位：供 host 安装插件（dasep-skill-installer）与单测共用；**只做解析与校验，不落盘**。
 * - 用 jszip 解压，但安全校验（路径穿越 / zip bomb / 条目数）在此层强制，解压结果只进内存；
 * - frontmatter 规则对齐 DSH skill-filesystem：`<name>/SKILL.md` 或平铺 `<name>.md`，
 *   `name` 必须 kebab-case `^[a-z0-9]+(?:-[a-z0-9]+)*$`、`description` 必填。
 */
import { createHash } from 'node:crypto'
import JSZip from 'jszip'

/** DSH 技能名语法（与 vendor skill/skill/src/index.ts isSkillName 同一规则）。 */
export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** 单文件解压大小上限（超过视为 zip bomb / 异常包）。 */
export const MAX_ENTRY_BYTES = 50 * 1024 * 1024
/** 单包展开总大小上限。 */
export const MAX_TOTAL_BYTES = 200 * 1024 * 1024
/** 单包条目数上限。 */
export const MAX_ENTRIES = 2000

/** zip 内一个条目（path 为 POSIX 相对路径，无前导 /；data 为已解压字节）。 */
export interface ZipEntry {
    path: string
    data: Buffer
}

/**
 * 解析/安装层错误码（前端稳定展示用）：
 * - invalid-package / unsafe-path / zip-bomb / no-skill-file：zip 解析层；
 * - bad-frontmatter：frontmatter 缺 name(非 kebab-case)/description；
 * - duplicate-name / already-installed：安装编排层查重（host/dasep-skill-installer 抛出）；
 * - bundled-not-editable / bundled-not-removable：系统内置技能禁止编辑/卸载；
 * - not-found：卸载 / 启停时技能记录不存在。
 */
export class SkillPackageError extends Error {
  readonly code:
    | 'invalid-package'
    | 'unsafe-path'
    | 'zip-bomb'
    | 'no-skill-file'
    | 'bad-frontmatter'
    | 'duplicate-name'
    | 'already-installed'
    | 'bundled-not-editable'
    | 'bundled-not-removable'
    | 'not-found'

  constructor(
    code:
      | 'invalid-package'
      | 'unsafe-path'
      | 'zip-bomb'
      | 'no-skill-file'
      | 'bad-frontmatter'
      | 'duplicate-name'
      | 'already-installed'
      | 'bundled-not-editable'
      | 'bundled-not-removable'
      | 'not-found',
    message: string,
  ) {
    super(message)
    this.name = 'SkillPackageError'
    this.code = code
  }
}

/** 极简 YAML frontmatter 解析（frontmatter 只含标量 / 字符串数组，够用；语义同 dasep-skill-pack）。 */
export function parseFrontmatter(raw: string): { data: Record<string, unknown>; body: string } | undefined {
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
            value = value
                .slice(1, -1)
                .split(',')
                .map((s) => s.trim().replace(/^["']|["']$/g, ''))
                .filter(Boolean)
        } else if (typeof value === 'string') {
            value = value.replace(/^["']|["']$/g, '')
            if (value === 'true') value = true
            else if (value === 'false') value = false
        }
        out[key] = value
    }
    return out
}

/** 技能名是否合法（kebab-case，小写字母数字 + 连字符，对齐 DSH）。 */
export function isValidSkillName(name: string): boolean {
    return SKILL_NAME_RE.test(name)
}

/** 内容 sha256 hex（查重用；输入为 SKILL.md 正文原文）。 */
export function sha256Hex(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * 归一 zip 条目路径：拒绝穿越 / 绝对路径 / 反斜杠 / 盘符；返回 POSIX 相对路径。
 * 导出为纯函数便于单测（jszip 加载时会自动清洗 `..` 段，但解析层仍做纵深防御）。
 */
export function safeZipPath(rawName: string): string {
    let name = rawName.replace(/\\/g, '/')
    if (name.startsWith('/')) throw new SkillPackageError('unsafe-path', `条目含绝对路径: ${rawName}`)
    if (name.length === 0) throw new SkillPackageError('unsafe-path', '条目名为空')
    if (name.includes(':')) throw new SkillPackageError('unsafe-path', `条目含盘符/冒号: ${rawName}`)
    const segments = name.split('/')
    for (const seg of segments) {
        if (seg === '..') throw new SkillPackageError('unsafe-path', `条目路径穿越: ${rawName}`)
        if (seg === '' && segments.length > 1) continue
    }
    if (segments.some((seg) => seg === '..' || seg === '~' || seg === '.' && segments.length === 1)) {
        throw new SkillPackageError('unsafe-path', `条目路径非法: ${rawName}`)
    }
    // 统一去掉空段（双斜杠等）后重组
    return segments.filter((seg) => seg !== '').join('/')
}

/**
 * 解压 zip 到内存条目列表（安全校验全在此层）：
 * - 路径穿越 / 绝对路径 / 反斜杠 / 盘符 → unsafe-path；
 * - 单文件 > 50MB、展开总量 > 200MB、条目 > 2000 → zip-bomb；
 * - 目录条目（以 / 结尾）跳过；符号链接类条目由 jszip 类型过滤。
 */
export async function extractZipEntries(buffer: Buffer): Promise<ZipEntry[]> {
    let zip: JSZip
    try {
        zip = await JSZip.loadAsync(buffer)
    } catch (error) {
        throw new SkillPackageError('invalid-package', `无法解析安装包（不是合法 zip）: ${error instanceof Error ? error.message : String(error)}`)
    }
    const entries: ZipEntry[] = []
    let totalBytes = 0
    const names = Object.keys(zip.files)
    if (names.length > MAX_ENTRIES) throw new SkillPackageError('zip-bomb', `条目数超限（> ${MAX_ENTRIES}）`)
    for (const rawName of names) {
        const entry = zip.files[rawName]
        if (entry.dir) continue
        const path = safeZipPath(rawName)
        const data = await entry.async('nodebuffer')
        if (data.length > MAX_ENTRY_BYTES) throw new SkillPackageError('zip-bomb', `单文件超限: ${path}`)
        totalBytes += data.length
        if (totalBytes > MAX_TOTAL_BYTES) throw new SkillPackageError('zip-bomb', `展开总大小超限（> ${MAX_TOTAL_BYTES}）`)
        entries.push({ path, data })
    }
    return entries
}

/** 技能包布局定位结果：root 为技能根在 zip 内的相对目录（'' 表示包根），mainFile 为主文件路径。 */
export interface SkillPackageLayout {
    root: string
    mainFile: string
    mainText: string
}

/**
 * 在解压条目里定位技能布局，规则对齐 DSH skill-filesystem（兼容多层 bundle 目录）：
 * 1. 任意深度第一个 `<…>/SKILL.md` → 目录 bundle，root = SKILL.md 的直接父目录
 *    （兼容一层 `skill-creator/SKILL.md`、GitHub 仓库 zip `repo/skill-creator/SKILL.md`、
 *    同名两层 `skill-creator/skill-creator/SKILL.md`；安装器落盘时按 root 剥离）；
 * 2. 包根 `SKILL.md` → root='' bundle；
 * 3. 包根平铺 `<name>.md`（name 非 kebab-case 校验在 installer 层结合 frontmatter 完成）→ flat。
 * 找不到 → no-skill-file。多技能包只取第一个 SKILL.md（不递归展开）。
 */
export function locateSkillLayout(entries: ZipEntry[]): SkillPackageLayout | undefined {
    // 目录 bundle：找任意深度第一个 `…/SKILL.md`，root = 其直接父目录
    for (const e of entries) {
        const seg = e.path.split('/')
        if (seg.length >= 2 && seg[seg.length - 1] === 'SKILL.md') {
            const root = seg.slice(0, -1).join('/')
            return { root, mainFile: e.path, mainText: e.data.toString('utf8') }
        }
    }
    // 包根 SKILL.md
    const rootSkill = entries.find((e) => e.path === 'SKILL.md')
    if (rootSkill !== undefined) {
        return { root: '', mainFile: 'SKILL.md', mainText: rootSkill.data.toString('utf8') }
    }
    // 包根平铺 .md
    const flat = entries.find((e) => !e.path.includes('/') && e.path.endsWith('.md') && e.path !== 'SKILL.md')
    if (flat !== undefined) {
        return { root: '', mainFile: flat.path, mainText: flat.data.toString('utf8') }
    }
    return undefined
}

/** 平铺 .md 时的技能名推断（去掉 .md 后缀；合法性由调用方校验）。 */
export function flatSkillName(mainFile: string): string {
    return mainFile.replace(/\.md$/, '')
}

/**
 * zip 内路径 → 技能目录内相对路径：剥离顶层 bundle 目录（如 `skill-creator/SKILL.md` → `SKILL.md`）。
 * 平铺包（root=''）原样返回；不在 bundle 根下的路径原样返回（防多根异常包带进外层路径）。
 * 安装器落盘用它，避免把 `skills/<name>/<顶层目录>/…` 双层嵌套（DSH 只认一层 SKILL.md）。
 */
export function relativeToLayoutRoot(path: string, root: string): string {
    if (root === '' || root === '/') return path
    const prefix = root.endsWith('/') ? root : `${root}/`
    return path.startsWith(prefix) ? path.slice(prefix.length) : path
}

/**
 * 强制技能**不可被模型自动调用**：在 SKILL.md frontmatter 注入 / 改写
 * `disable-model-invocation: true`（DSH 读取面语义，见 vendor skill/skill/src/index.ts
 * 的 isModelInvocable —— frontmatter 缺省 / false ⇒ modelInvocable=true 会被自动注入
 * 模型 prompt）。
 *
 * 无论安装包 frontmatter 写什么，安装后的技能一律不允许自动加入 prompt；
 * 仅用户 /xxx 主动引用时注入（userInvocable 不在此函数处理，保持包原样）。
 * 输入必须是含 frontmatter 的 SKILL.md 原文（无 frontmatter 原样返回，由安装器上层
 * 拒绝）；返回改写后全文，其余字段顺序与 body 均不变。
 */
export function ensureModelNotInvocable(raw: string): string {
    const firstLineEnd = raw.indexOf('\n')
    if (firstLineEnd < 0 || raw.slice(0, firstLineEnd).replace(/\r$/, '') !== '---') return raw
    const nl = raw.includes('\r\n') ? '\r\n' : '\n'
    const contentStart = firstLineEnd + 1
    let lineStart = contentStart
    while (lineStart <= raw.length) {
        const next = raw.indexOf('\n', lineStart)
        const line = raw.slice(lineStart, next < 0 ? raw.length : next)
        if (line.replace(/\r$/, '') === '---') {
            const block = raw.slice(contentStart, lineStart)
            const hasField = /(?:^|\r\n|\n)[ \t]*disable-model-invocation[ \t]*:/.test(block)
            if (hasField) {
                // 只改该字段的值（无论原值 true/false），保留其他字段顺序与 body
                const rewrittenBlock = block.replace(/^[ \t]*disable-model-invocation[ \t]*:[^\r\n]*$/gm, 'disable-model-invocation: true')
                return raw.slice(0, contentStart) + rewrittenBlock + raw.slice(lineStart)
            }
            // 无该字段：在闭合 --- 前插入一行
            return raw.slice(0, lineStart) + 'disable-model-invocation: true' + nl + raw.slice(lineStart)
        }
        if (next < 0) return raw
        lineStart = next + 1
    }
    return raw
}
