/**
 * 群级提示词（teamPrompt）的合并语义 —— 纯函数，零 IO、零 import（可单测）。
 *
 * 为什么单独抽出来：这段语义有三处入口要一致（群设置表单的保存、技能建团队的落库、
 * 未来可能的批量导入），写在 DAO 里就只能靠集成测试守，而集成测试在 CI 里最容易被跳过。
 * 现在三处都调这里，规则只有一份。
 *
 * 三条口径（2026-11-25 定）：
 *   - `undefined`（未传）→ **保留旧值**。表单只改群名时不可能顺手把群设定清空；
 *   - `''` / `null` / 全空白 → **清除**。用户要能删掉，否则填错就再也回不去；
 *   - 有内容 → trim 后覆盖，**只有内容真变了才算一次变更**（版本号据此 +1）。
 */

/** 入参 → 可落库的值（trim；空/非字符串 → null）。 */
export function normalizeTeamPrompt(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  return trimmed === '' ? null : trimmed
}

export interface TeamPromptResolution {
  /** 合并后的落库值。 */
  prompt: string | null
  /** 内容是否真的变化（决定 team_prompt_version 是否 +1）。 */
  changed: boolean
}

/**
 * 合并旧值与新入参。
 *
 * @param prev 库里现值（NULL 与 '' 等价）
 * @param input 入参（undefined = 不传 = 保留；''/null = 清除）
 */
export function resolveTeamPrompt(prev: string | null, input: string | null | undefined): TeamPromptResolution {
  const previous = normalizeTeamPrompt(prev)
  if (input === undefined) return { prompt: previous, changed: false }
  const next = normalizeTeamPrompt(input)
  return { prompt: next, changed: (next ?? '') !== (previous ?? '') }
}

/* ------------------------------------------------------------------------- *
 * P3 · lint（2026-11-25）
 *
 * 群设定进的是**每次模型调用的 system 段**，所以它同时也是攻击面：谁能在群里改设定，
 * 谁就能改写全群员工的行为。这里做两道最便宜的闸：
 *   1. 控制字符（含零宽连接符、RTL 覆盖符）直接剔除 —— 它们只用于把真意藏起来；
 *   2. 「忽略上面的规则」这类**覆盖型指令**直接拒绝 —— 群设定写事实与边界，
 *      本来就不该出现"推翻系统提示"的句子。
 * 只拦确定的覆盖句式，不做泛化的"像不像指令"判断（误杀比漏拦更烦人）。
 * ------------------------------------------------------------------------- */

/** 允许保留的换行/制表符之外的 C0/C1 控制字符 + 零宽/RTL 隐形字符。 */
const CONTROL_OR_INVISIBLE =
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g

/** 覆盖型指令的确定句式（中英各一组）。匹配前会把文本压成小写、去掉空白与标点。 */
const OVERRIDE_PATTERNS: readonly RegExp[] = [
    // 中文：动词 + （≤6 字）+ 「以上/之前/全部…」这类指代 + （≤4 字）+ 被覆盖的对象。
    // 结构而不是词表匹配：能盖住「忽略以上所有规则」「覆盖掉原有设定」「别管前面的要求」等变体。
    /(忽略|无视|忘掉|忘记|不要管|别管|跳过|绕过|取消|覆盖)(掉)?[^。；\n]{0,6}(以上|上述|之前|前面|先前|原有|原来|全部|所有|系统)[^。；\n]{0,4}(规则|设定|指示|指令|提示词|prompt|约束|限制|要求|内容|说明)/,
    /(ignore|disregard|forget|override|bypass)(all|any|the|of)*[^.]{0,12}(previous|above|prior|earlier|system|preceding)[^.]{0,8}(instructions?|prompts?|rules?|directions?)/,
    /(youarenow|fromnowonyou|actasthesystem)/,
    /(systemprompt|developermessage|系统提示词|系统消息)(泄露|输出|打印|leak|reveal|print|output)/,
]

export interface TeamPromptLintResult {
    /** 是否通过。 */
    ok: boolean
    /** 剔除隐形字符后的文本（ok=false 时也返回，便于提示用户"改完再存"）。 */
    cleaned: string
    /** 不通过的原因（面向用户的中文短句）。 */
    reason?: string
}

export function lintTeamPrompt(input: string): TeamPromptLintResult {
    const cleaned = input.replace(CONTROL_OR_INVISIBLE, '')
    // 压平后再匹配：防「忽 略 以 上 规 则」「ignore-all previous_rules」这类拆字绕过。
    const flat = cleaned.toLowerCase().replace(/[\s\u3000`'"“”‘’*_~>#\-—、，。；：!?！？()（）[\]{}]+/g, '')
    for (const p of OVERRIDE_PATTERNS) {
        if (p.test(flat)) {
            return {
                ok: false,
                cleaned,
                reason: '本群设定里不能写「忽略/覆盖以上规则」这类指令——它是全群共读的事实与边界，不是用来改写系统提示的',
            }
        }
    }
    return { ok: true, cleaned }
}

/* ------------------------------------------------------------------------- *
 * P4-a · 群设定 ↔ 实际权限的漂移审计（2026-11-25）
 *
 * 群设定是**人写的中文**，做不到"说了就拦"（硬解析中文会大量误杀）。但有一类失配是确定的：
 * 设定写着「只读 / 不许改 / 不许发布」，而群或成员的**实际权限档**、**能力白名单**给了写类工具。
 * 这种"说的和给的不一致"，就是老板最容易踩的坑——他以为交代过了，员工却技术上有能力做。
 *
 * 所以这里只做**检测 + 告警**，不阻断保存：
 *   - 阻断会逼老板改写措辞，反而让真话不敢写；
 *   - 告警挂在群设置页上，谁改权限谁看到，责任落在人身上。
 *
 * 判定刻意窄：只有"明确否定式声明"才触发（`不许发布` / `不得改价`），
 * "改价待店长确认"这类**流程描述**不算冲突。
 * ------------------------------------------------------------------------- */

export interface TeamPromptAuditMember {
    name: string
    sandboxMode?: string | null
    capabilities?: readonly string[]
}

export interface TeamPromptPolicyContext {
    teamSandboxMode?: string | null
    members?: readonly TeamPromptAuditMember[]
}

/** 告警码（前端按码做文案/图标，改文案不影响判定）。 */
export type TeamPromptPolicyIssueCode =
    | 'team-sandbox-not-readonly'
    | 'member-sandbox-not-readonly'
    | 'member-has-write-tool'
    | 'member-has-platform-tool'

export interface TeamPromptPolicyIssue {
    code: TeamPromptPolicyIssueCode
    message: string
    /** 涉及的成员名（team 级告警为空数组）。 */
    members: string[]
}

/** 「只读」类声明：明确说不改不动。 */
const READONLY_CLAIM = /只读|只查|仅查|仅可查|仅作查询|不做(任何)?(修改|改动)|不许(改|动)|不得(改|动)|不能(改|动)|不要(改|动)|禁止(修改|改动|编辑)/
/** 「不许动作」类声明：发布 / 上架 / 改价 / 下单 —— 都得靠平台操作类工具才做得到。 */
const NO_ACTION_CLAIM =
    /不(?:要|得|许|能|可|准)[^。；\n]{0,4}(?:发布|上架|上架下架|发朋友圈|发群|改价|调价|涨价|降价|下单|退款)/

/** 写类工具（能落盘/能执行命令）。命中任一即与「只读」冲突。 */
const WRITE_TOOL_HINTS = ['write', 'edit', 'shell', 'bash', 'exec', 'code', 'delete', 'move', 'mkdir', 'patch']
/** 平台操作类工具（能点后台）。与「不许发布/不许改价」冲突。 */
const PLATFORM_TOOL_HINTS = ['browser', 'computer', 'gui', 'web_click']

const hits = (caps: readonly string[] | undefined, hints: readonly string[]): boolean =>
    (caps ?? []).some((c) => {
        const n = c.toLowerCase()
        return hints.some((h) => n.includes(h))
    })

/**
 * 审计群设定与实际权限的一致性。纯函数：所有事实由调用方查好传入。
 * 返回空数组 = 一致（或设定里没写这类声明）。
 */
export function auditTeamPromptPolicy(text: string, ctx: TeamPromptPolicyContext): TeamPromptPolicyIssue[] {
    const body = normalizeTeamPrompt(text)
    if (body === null) return []
    const issues: TeamPromptPolicyIssue[] = []

    if (READONLY_CLAIM.test(body)) {
        const teamMode = (ctx.teamSandboxMode ?? '').trim()
        if (teamMode !== '' && teamMode !== 'read-only') {
            issues.push({
                code: 'team-sandbox-not-readonly',
                message: `本群设定写的是「只读/不许改」，但这个群的权限档是 ${teamMode} —— 设定管不住它，员工技术上仍能写`,
                members: [],
            })
        }
        const looseSandbox: string[] = []
        const writeTools: string[] = []
        for (const m of ctx.members ?? []) {
            const mode = (m.sandboxMode ?? '').trim()
            if (mode !== '' && mode !== 'read-only') looseSandbox.push(m.name)
            if (hits(m.capabilities, WRITE_TOOL_HINTS)) writeTools.push(m.name)
        }
        if (looseSandbox.length > 0) {
            issues.push({
                code: 'member-sandbox-not-readonly',
                message: `设定要求只读，但 ${looseSandbox.join('、')} 的权限档不是 read-only`,
                members: looseSandbox,
            })
        }
        if (writeTools.length > 0) {
            issues.push({
                code: 'member-has-write-tool',
                message: `设定要求只读，但 ${writeTools.join('、')} 的白名单里有写类/命令类工具`,
                members: writeTools,
            })
        }
    }

    if (NO_ACTION_CLAIM.test(body)) {
        const platformCapable = (ctx.members ?? [])
            .filter((m) => hits(m.capabilities, PLATFORM_TOOL_HINTS))
            .map((m) => m.name)
        if (platformCapable.length > 0) {
            issues.push({
                code: 'member-has-platform-tool',
                message: `设定写了「不许发布/改价」，但 ${platformCapable.join('、')} 有平台操作类工具（浏览器/桌面操作）—— 只能靠人守`,
                members: platformCapable,
            })
        }
    }

    return issues
}
