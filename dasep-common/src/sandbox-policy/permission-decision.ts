/**
 * 权限判定**纯函数引擎**：拿矩阵 + 一次工具调用的 (工具名, 参数, 当前档) → 一个决策。
 *
 * 设计口径（`docs/dasep/permission-model.zh.md` §1.3 / §7.2）：
 *
 * 1. **只判三层**：`tools.<分组>`、`commands.<命令类>`、`paths.protected`。
 *    `paths.writeInsideWorkspace` / `writeOutsideWorkspace` 由**沙箱围栏**负责
 *    （矩阵 `enforcement.paths = sandbox`）⇒ 这里**不再重复判定路径边界**，否则会与围栏的
 *    提权审批叠成二次审批。
 * 2. **合并 = meet（最严者胜）**，决策格 `hide > deny > ask > allow`（`sandbox` 单列一格）。
 * 3. **纯函数、不吃 IO**：矩阵由调用方（`loadPermissionMatrix`）传入，便于单测与复用。
 *
 * ⚠️ 命令白名单**不是安全边界**：shell 图灵完备（`pwsh -EncodedCommand`、`bash -c`、变量拼接、
 * 写脚本再跑……），静态分类只能定位**降噪 / 审计**。真边界是沙箱围栏（矩阵 `commandMatching.disclaimer`）。
 */

import { homedir } from 'node:os'
import type {
    PermissionDecisionKind,
    PermissionMatrix,
    PermissionModePolicy,
} from './permission-matrix.types.ts'
import type { SandboxMode } from '../types/sandbox-mode-store.ts'

/** 一次工具调用的判定输入。 */
export interface ToolCallInput {
    /** 工具名（vendor 注册名，如 `write` / `pwsh` / `web_fetch`）。 */
    readonly name: string
    /** 已解析的参数（`exec.arguments`）；缺省视为 `{}`。 */
    readonly args?: unknown
    /** 当前会话档位（来自 `sandbox-mode.store` 的内存镜像）。 */
    readonly mode: SandboxMode
}

/** 判定结果。`decision` 与矩阵决策词表一一对应（含 `sandbox`）。 */
export interface PermissionVerdict {
    readonly decision: PermissionDecisionKind
    /** 命中来源，如 `tools.fsWrite` / `commands.dangerous` / `paths.protected` / `tools.default`。 */
    readonly source: string
    /** 命中的工具分组（未登记的工具为 undefined → 走 `tools.default`）。 */
    readonly toolGroup?: string
    /** 命中的命令类（未命中任何类时为 undefined → 走 `commands.default`）。 */
    readonly commandClass?: string
    /** 命中的保护路径 pattern。 */
    readonly protectedPath?: string
    /** 判定用的命令串摘要（命令类判定时）。 */
    readonly command?: string
}

/** 决策严重度：越左越严（`sandbox` 单列一格，只表示「交给围栏」）。 */
const SEVERITY: Readonly<Record<PermissionDecisionKind, number>> = {
    hide: 5,
    deny: 4,
    ask: 3,
    sandbox: 2,
    allow: 1,
}

/** 取更严者（meet 合并算子，单调：`deny` 不会被 `allow` 推翻）。 */
export function meetDecision(a: PermissionDecisionKind, b: PermissionDecisionKind): PermissionDecisionKind {
    return SEVERITY[a] >= SEVERITY[b] ? a : b
}

/** 默认命令类优先级（矩阵 `commandMatching.precedence` 缺省时用）。 */
const DEFAULT_PRECEDENCE: readonly string[] = ['dangerous', 'network', 'mutate', 'readOnly']

/** 参数里可能带目标路径的字段名（vendor：`write`/`edit` 用 `file_path`，`str_replace_editor` 用 `path`）。 */
const PATH_ARG_KEYS: readonly string[] = ['file_path', 'path', 'notebook_path']

/* ── 缓存（按矩阵对象实例；矩阵换对象即失效，无需手动清） ─────────────────────── */

const groupIndexCache = new WeakMap<PermissionMatrix, Map<string, string>>()
const globCache = new WeakMap<PermissionMatrix, Map<string, RegExp>>()
const regexCache = new WeakMap<PermissionMatrix, Map<string, readonly RegExp[]>>()

/** 工具名 → 分组名的反查索引（`toolGroups` 是「组 → 名称清单」，判定要反着查）。 */
function toolGroupIndex(matrix: PermissionMatrix): Map<string, string> {
    const cached = groupIndexCache.get(matrix)
    if (cached !== undefined) return cached
    const index = new Map<string, string>()
    for (const [group, names] of Object.entries(matrix.toolGroups)) {
        for (const name of names) if (!index.has(name)) index.set(name, group)
    }
    groupIndexCache.set(matrix, index)
    return index
}

/** 取该档策略；矩阵缺该档时回落 `defaultMode`（防守：坏配置不至于让判定空转）。 */
export function policyFor(matrix: PermissionMatrix, mode: SandboxMode): PermissionModePolicy {
    return matrix.policy[mode] ?? matrix.policy[matrix.defaultMode]
}

/**
 * 该档下**应当对模型隐藏**的工具名（决策 = `hide`），按需与「实际已注册的工具名」求交集。
 *
 * `hide` 的语义是「不只拒绝，而是根本不出现在模型可见清单里」——由 `ctx.tools.restrict({deny})`
 * 执行（见 `dasep-skill-guard` 的 tool-hiding 段）。本函数只算**目标集合**，不碰 IO，便于单测。
 *
 * ⚠️ 必须传 `available`：`tools.restrict()` 对**未注册的名字会直接抛异常**，因此调用方要先用
 * `ctx.tools.schemas(agent)` 拿到该 agent 真实的工具名，再由本函数求交集过滤。
 * 不传 `available` 时按矩阵口径返回全部候选（仅供测试 / 审计 / 文档使用）。
 *
 * 只能枚举 `toolGroups` 里**登记过的**名字：`tools.default === 'hide'` 无法反推出未知工具名
 * （构造上不存在这种配置——只读档的隐藏集是显式列出的组）。
 */
export function hiddenToolNames(
    matrix: PermissionMatrix,
    mode: SandboxMode,
    available?: readonly string[],
): string[] {
    const policy = policyFor(matrix, mode)
    const out: string[] = []
    for (const [name, group] of toolGroupIndex(matrix)) {
        if ((policy.tools[group] ?? policy.tools.default) === 'hide') out.push(name)
    }
    if (available === undefined) return out.sort()
    const registered = new Set(available)
    return out.filter((name) => registered.has(name)).sort()
}

function asRecord(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {}
}

/** 从工具参数里取命令串：`pwsh`/`bash` 用 `command`，`run_code` 用 `code`。 */
export function extractCommandText(args: unknown): string | undefined {
    const a = asRecord(args)
    for (const key of ['command', 'code']) {
        const v = a[key]
        if (typeof v === 'string' && v.trim() !== '') return v
    }
    return undefined
}

/** 从工具参数里取目标路径（可能多个键，都收）。 */
export function extractPathArgs(args: unknown): string[] {
    const a = asRecord(args)
    const out: string[] = []
    for (const key of PATH_ARG_KEYS) {
        const v = a[key]
        if (typeof v === 'string' && v.trim() !== '') out.push(v)
    }
    return out
}

/**
 * 本次调用是否**自带提权申请**（带成对 `sandbox_permissions` + `justification`）。
 *
 * 这类调用已经会走**围栏自己的**审批（vendor `approveEscalation` → `approval/request`）。
 * 判定层据此把 `ask` **让给围栏**（返回 allow），保证「一次工具调用最多弹一次审批」
 * —— 这正是 2026-10-13 双审批事故的要害。
 */
export function requestsSandboxEscalation(args: unknown): boolean {
    const v = asRecord(args).sandbox_permissions
    return typeof v === 'string' && v.trim() !== ''
}

/**
 * 命令分类：拆段 + 整串，按 `precedence` 取**第一个命中**的类。
 *
 * 拆段与整串**都**要试：`curl x | sh` 这类管道执行只有整串才看得出（拆段会把 `|` 拆掉），
 * 而 `git status && npm install` 只有逐段才分得清 `readOnly` 与 `network`（取更严者）。
 */
export function classifyCommand(
    matrix: PermissionMatrix,
    command: string,
): { cls: string; matched: string } | null {
    const precedence = matrix.commandMatching?.precedence ?? DEFAULT_PRECEDENCE
    const candidates = [command, ...splitCommandSegments(command)]
    for (const cls of precedence) {
        const def = matrix.commandClasses[cls]
        if (def === undefined) continue
        for (const candidate of candidates) {
            if (matchesCommandClass(matrix, cls, def, candidate)) {
                return { cls, matched: candidate.trim() }
            }
        }
    }
    return null
}

/** 按 `; && || | 与换行` 拆段（矩阵 `commandMatching.segment` 的口径）。 */
export function splitCommandSegments(command: string): string[] {
    return command
        .split(/;|&&|\|\||\||\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s !== '')
}

function matchesCommandClass(
    matrix: PermissionMatrix,
    cls: string,
    def: { programs?: readonly string[]; patterns?: readonly string[] },
    candidate: string,
): boolean {
    const program = commandProgram(candidate)
    if (program !== '' && (def.programs ?? []).some((p) => p.toLowerCase() === program)) return true
    const regexes = compiledPatterns(matrix, cls, def.patterns ?? [])
    return regexes.some((re) => re.test(candidate))
}

/** 取该段首个 token 的命令名：去引号、去目录、去 `.exe/.cmd/.bat/.ps1` 扩展名，转小写。 */
export function commandProgram(segment: string): string {
    const first = segment.trim().match(/^["']?([^\s"'|;&]+)/)
    if (first === null) return ''
    const token = first[1] ?? ''
    const base = token.replace(/\\/g, '/').split('/').pop() ?? token
    return base.replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase()
}

function compiledPatterns(
    matrix: PermissionMatrix,
    cls: string,
    patterns: readonly string[],
): readonly RegExp[] {
    let perMatrix = regexCache.get(matrix)
    if (perMatrix === undefined) {
        perMatrix = new Map()
        regexCache.set(matrix, perMatrix)
    }
    const key = `${cls}\u0000${patterns.join('\u0000')}`
    const cached = perMatrix.get(key)
    if (cached !== undefined) return cached
    const compiled = patterns.flatMap((p) => {
        try {
            return [new RegExp(p, 'i')]
        } catch {
            // 用户手写的正则可能不合法：跳过该条，不因一条坏正则让整套判定失效。
            return []
        }
    })
    perMatrix.set(key, compiled)
    return compiled
}

/**
 * 保护路径判定：任一入参路径命中 `protectedPaths` 里的 pattern 即返回该 pattern。
 *
 * 匹配口径：
 *   - `~` 展开成 `homedir()`；反斜杠统一成正斜杠；**大小写不敏感**（Windows 文件系统如此）；
 *   - `${workspace}` 前缀视作「任意位置」（工作区根路径本层拿不到，v1 用保守口径；
 *     精确化要等档位/工作区单源 P6）；
 *   - `**` 后跟 `/` 时允许零级目录（`.git/config` 与 `proj/.git/config` 都算命中）。
 */
export function matchProtectedPath(matrix: PermissionMatrix, candidates: readonly string[]): string | null {
    if (candidates.length === 0) return null
    for (const pattern of matrix.protectedPaths) {
        const re = compiledGlob(matrix, pattern)
        for (const candidate of candidates) {
            if (re.test(normalizePath(candidate))) return pattern
        }
    }
    return null
}

function compiledGlob(matrix: PermissionMatrix, pattern: string): RegExp {
    let perMatrix = globCache.get(matrix)
    if (perMatrix === undefined) {
        perMatrix = new Map()
        globCache.set(matrix, perMatrix)
    }
    const cached = perMatrix.get(pattern)
    if (cached !== undefined) return cached
    const re = globToRegExp(pattern)
    perMatrix.set(pattern, re)
    return re
}

/** glob → 正则。「`**` 紧跟斜杠」与 `${workspace}` 前缀 → 零级或多级目录；`**` → 任意字符；`*` → 单段。 */
export function globToRegExp(pattern: string): RegExp {
    const src = normalizePath(pattern).replace(/\$\{workspace\}\//g, '**/')
    let out = ''
    for (let i = 0; i < src.length; i++) {
        const ch = src[i] as string
        if (ch === '*') {
            if (src[i + 1] === '*') {
                i++
                if (src[i + 1] === '/') {
                    i++
                    out += '(?:.*/)?'
                } else {
                    out += '.*'
                }
            } else {
                out += '[^/]*'
            }
        } else if (ch === '?') {
            out += '[^/]'
        } else if ('.+^${}()|[]\\'.includes(ch)) {
            out += `\\${ch}`
        } else {
            out += ch
        }
    }
    return new RegExp(`^${out}$`, 'i')
}

/** 统一路径写法：`~` 展开、`\\`→`/`、折叠重复斜杠、大小写归一（Windows 口径）。 */
export function normalizePath(value: string): string {
    let p = value.trim()
    if (p === '~') p = homedir()
    else if (p.startsWith('~/') || p.startsWith('~\\')) p = `${homedir()}/${p.slice(2)}`
    return p.replace(/\\/g, '/').replace(/\/{2,}/g, '/').toLowerCase()
}

/**
 * **主入口**：判定一次工具调用。
 *
 * 合并顺序（每步 meet，最严者胜）：
 *   ① `tools.<分组>`（未登记工具 → `tools.default`）
 *   ② `commands.<命令类>`（仅 `shell` / `codeExec` 组，且有命令串）
 *   ③ `paths.protected`（仅 `fsWrite` 组，且参数里带目标路径）
 */
export function decideToolCall(matrix: PermissionMatrix, input: ToolCallInput): PermissionVerdict {
    const policy = policyFor(matrix, input.mode)
    const group = toolGroupIndex(matrix).get(input.name)
    const toolDecision = (group !== undefined ? policy.tools[group] : undefined) ?? policy.tools.default
    let verdict: PermissionVerdict = {
        decision: toolDecision,
        source: group !== undefined && policy.tools[group] !== undefined ? `tools.${group}` : 'tools.default',
        ...group !== undefined ? { toolGroup: group } : {},
    }

    if (group === 'shell' || group === 'codeExec') {
        const command = extractCommandText(input.args)
        if (command !== undefined) {
            const hit = classifyCommand(matrix, command)
            const decision = (hit !== null ? policy.commands[hit.cls] : undefined) ?? policy.commands.default
            verdict = {
                ...verdict,
                decision: meetDecision(verdict.decision, decision),
                source: hit !== null && policy.commands[hit.cls] !== undefined ? `commands.${hit.cls}` : 'commands.default',
                command: summarizeCommand(command),
                ...hit !== null ? { commandClass: hit.cls } : {},
            }
        }
    }

    if (group === 'fsWrite') {
        const hit = matchProtectedPath(matrix, extractPathArgs(input.args))
        if (hit !== null) {
            const decision = policy.paths.protected ?? 'ask'
            verdict = {
                ...verdict,
                decision: meetDecision(verdict.decision, decision),
                source: 'paths.protected',
                protectedPath: hit,
            }
        }
    }

    return verdict
}

/** 命令串摘要（日志 / 文案用；过长截断，避免 prompt 里塞整段脚本）。 */
export function summarizeCommand(command: string, limit = 120): string {
    const flat = command.replace(/\s+/g, ' ').trim()
    return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`
}

/** 判定结果对应的模型侧文案 + 授权条展示文案（zh/en）。 */
export interface VerdictText {
    /** 审计用原因（deny 的模型可见理由 / ask 的审批原因）。 */
    readonly reason: string
    /** 授权条展示文案（仅 `ask` 需要；前端优先取 `zh`）。 */
    readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
}

/** 只读档的通用拒绝尾句（切档引导；模型不应自行重试）。 */
const READONLY_TAIL = '请在输入框下方的权限按钮切换到「工作空间写入」或「完全访问」档后重试；请勿重试本次被拒的操作。'

/** 把判定结果翻成文案（纯函数，便于单测）。 */
export function describeVerdict(input: ToolCallInput, verdict: PermissionVerdict): VerdictText {
    if (verdict.decision === 'deny' || verdict.decision === 'hide') {
        return { reason: describeDenial(input, verdict) }
    }
    if (verdict.decision === 'ask') {
        return describeAsk(verdict)
    }
    return { reason: '' }
}

function describeDenial(input: ToolCallInput, verdict: PermissionVerdict): string {
    if (input.mode === 'read-only') {
        const group = verdict.toolGroup
        if (group === 'fsWrite') return `当前会话为只读模式，禁止写入 / 修改文件。${READONLY_TAIL}`
        if (group === 'shell') return `当前会话为只读模式，禁止执行命令。${READONLY_TAIL}`
        if (group === 'codeExec') return `当前会话为只读模式，禁止执行代码。${READONLY_TAIL}`
        if (group === 'webFetch') return `当前会话为只读模式，禁止联网抓取网页（web_fetch）。${READONLY_TAIL}`
        if (group === 'pluginAdmin') return `当前会话为只读模式，禁止安装 / 管理插件。${READONLY_TAIL}`
        if (group === 'delegate') return `当前会话为只读模式，禁止委派子智能体。${READONLY_TAIL}`
        if (group === 'workflow') return `当前会话为只读模式，禁止运行工作流。${READONLY_TAIL}`
        return `当前会话为只读模式，工具「${input.name}」不在只读允许范围内。${READONLY_TAIL}`
    }
    if (verdict.source === 'paths.protected') {
        return `目标路径命中受保护配置（${verdict.protectedPath ?? ''}），该档禁止写入。请不要改写 dasep 自身的配置 / 凭据 / 补丁文件。`
    }
    return `工具「${input.name}」在当前权限档（${input.mode}）下被拒绝（${verdict.source}）。请勿重试；如确需，请让用户调整权限档或配置。`
}

function describeAsk(verdict: PermissionVerdict): VerdictText {
    const cmd = verdict.command ?? ''
    if (verdict.source === 'commands.dangerous') {
        return {
            reason: `命令「${cmd}」属于危险 / 不可逆操作，已向用户申请授权（仅本次生效）。用户批准前不要继续该操作。`,
            displayReason: { en: `Allow this dangerous command: ${cmd}`, zh: `允许执行危险命令：${cmd}` },
        }
    }
    if (verdict.source === 'commands.network') {
        return {
            reason: `命令「${cmd}」会访问网络，已向用户申请授权（仅本次生效）。`,
            displayReason: { en: `Allow this networked command: ${cmd}`, zh: `允许联网命令：${cmd}` },
        }
    }
    if (verdict.source === 'paths.protected') {
        const p = verdict.protectedPath ?? ''
        return {
            reason: `目标路径命中受保护配置（${p}），已向用户申请授权（仅本次生效）。`,
            displayReason: { en: `Allow writing the protected path ${p}`, zh: `允许写入受保护路径（${p}）` },
        }
    }
    if (verdict.toolGroup === 'webFetch') {
        return {
            reason: '联网抓取网页（web_fetch）已向用户申请授权（仅本次生效）。',
            displayReason: { en: 'Allow fetching this web page', zh: '允许联网抓取网页' },
        }
    }
    if (verdict.toolGroup === 'pluginAdmin') {
        return {
            reason: '安装 / 管理插件已向用户申请授权（仅本次生效）。',
            displayReason: { en: 'Allow installing or managing plugins', zh: '允许安装 / 管理插件' },
        }
    }
    return {
        reason: `本次工具调用（${verdict.source}）已向用户申请授权（仅本次生效）。`,
        displayReason: { en: 'Allow this tool call once', zh: '允许本次操作' },
    }
}
