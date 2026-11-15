/**
 * 员工 / 团队状态 md 存储（P1）—— 会话「全局状态」的**摘要层**。
 *
 * ## 定位（重要：别和对话历史混了）
 * DSH 会话本身已持久化完整对话流水（同一 sessionId 续聊即可）。本文件管的 md **不是
 * 对话流水**，而是**已收敛的状态摘要**：
 *  - 团队级 TEAM.md：目标 / 决策 / 约定 / 任务板摘要（给全队看）；
 *  - 团队内成员 md：该员工在这个团队里的职责与手头要点；
 *  - 员工级 SELF.md：跨团队的个人长期状态（单聊带）。
 * 真源仍是任务板 / roster 的 DB；md 是「给人（和模型）读的摘要层」，对话历史归 DSH
 * session。**三层不要混**——md 里抄对话流水只会重复且爆 token。
 *
 * ## 目录布局（`<资源根>/employee/`，默认 `~/.dasep/employee/`）
 * ```
 * employees/<employeeId>/SELF.md            个人长期状态（跨团队）
 * teams/<teamId>/TEAM.md                    团队级摘要
 * teams/<teamId>/<employeeId>.md            该员工在此团队的上下文
 * ```
 * 单聊带 SELF.md；群聊带 TEAM.md + 自己的 <employeeId>.md。
 *
 * ## 为什么是「零 import 纯文件」
 * 与 collab-contract.ts 同款约定：host/*.ts 由 DSH 以 file:// 直载 TS 源，
 * `dasep-employee-assembly.ts` 以**跨包相对路径直读本文件**注入 system prompt 段——
 * 员工的东西全部归 dasep-employee 模块，desktop 零逻辑只 import（架构约束 2026-10-29）。
 * 故本文件只依赖 node 内置模块，不 import 任何 dasep 包。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { employeeStateRoot } from './resource-root.ts'
import { getDefaultLogger, logCatch, memoryDomainsForContext, type InjectContext } from '@dasep-ai/common'

/** 日志器（惰性取，避免顶层缓存 console 兜底导致不落盘）。 */
const log = () => getDefaultLogger('dasep-employee.state')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-state-store.ts' }

/**
 * 状态根目录：`<资源根>/employee`（默认 `~/.dasep/employee`）。
 *
 * 「资源根」= 设置页「资源目录」那一项，默认 `~/.dasep`；改成 `D:\dasep-res` 后这里就是
 * `D:\dasep-res/employee`，**下一级目录结构不变**。解析与缓存见 `resource-root.ts`。
 */
export function stateRootDir(): string {
    return employeeStateRoot()
}

/**
 * id 安全校验：只允许 `[A-Za-z0-9_-]`。
 * md 路径由 employeeId / teamId 直接拼接，**拒绝路径穿越**（`..`、斜杠、盘符等一律判非法）。
 * 非法返回 ''，调用方按「无状态」处理（fail-open，绝不抛到装配链路上）。
 */
export function safeId(id: string): string {
    if (typeof id !== 'string' || id === '' || id.length > 128) return ''
    return /^[A-Za-z0-9_-]+$/.test(id) ? id : ''
}

/** 员工个人目录：`employees/<employeeId>`。 */
function employeeDir(employeeId: string): string {
    return join(stateRootDir(), 'employees', employeeId)
}

/** 团队目录：`teams/<teamId>`。 */
function teamDir(teamId: string): string {
    return join(stateRootDir(), 'teams', teamId)
}

/** 建目录（幂等；失败不影响调用方——读时按空处理）。 */
function ensureDir(dir: string): void {
    try {
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    } catch (err) {
        // 磁盘只读 / 权限不足：状态 md 是增强项，缺席不得影响会话装配。
        log().warn('状态目录创建失败（增强项，不影响会话）', {
            where: `${WHERE.file}#ensureDir()`,
            dir,
            error: String(err),
        })
    }
}

/** 读一个 md（不存在 / 不可读 → 空串）。 */
function readMd(path: string): string {
    try {
        if (!existsSync(path)) return ''
        return readFileSync(path, 'utf8')
    } catch (err) {
        log().warn('状态文件读取失败（按空处理）', {
            where: `${WHERE.file}#readMd()`,
            path,
            error: String(err),
        })
        return ''
    }
}

/** 写一个 md（自动建目录；失败静默——同上，增强项）。 */
function writeMd(path: string, text: string): void {
    try {
        ensureDir(join(path, '..'))
        writeFileSync(path, text, 'utf8')
    } catch (err) {
        // 写失败不阻断：模型侧看到的仍是旧状态，下一轮会重试。
        log().warn('状态文件写入失败（增强项，不阻断）', {
            where: `${WHERE.file}#writeMd()`,
            path,
            error: String(err),
        })
    }
}

// ── 路径导出（供工具 / 前端「打开状态文件」用） ──────────────────────────────

export function employeeSelfPath(employeeId: string): string {
    const id = safeId(employeeId)
    return id === '' ? '' : join(employeeDir(id), 'SELF.md')
}

export function teamStatePath(teamId: string): string {
    const id = safeId(teamId)
    return id === '' ? '' : join(teamDir(id), 'TEAM.md')
}

export function teamMemberStatePath(teamId: string, employeeId: string): string {
    const t = safeId(teamId)
    const e = safeId(employeeId)
    return t === '' || e === '' ? '' : join(teamDir(t), `${e}.md`)
}

/**
 * 删除整个团队状态目录：`teams/<teamId>/` 下的 `TEAM.md` + 各成员的 `<employeeId>.md`。
 *
 * **只在「删除群聊」时调用**（2026-11-01 用户口径）：
 *  - 员工被移出群聊 → **什么都不删**。他在这个群里的记忆是历史事实，重新拉回来要能接上；
 *  - 群聊被删除 → 群的长期记忆（TEAM.md）与群内每人在该群的记忆（`<employeeId>.md`）
 *    一起作废（这些 md 只在「该群仍存在」时有意义，留下就是永久孤儿文件）。
 *
 * 员工个人的 `employees/<employeeId>/SELF.md` **不在删除范围**：那是跨团队的，
 * 删一个群不该抹掉他的个人长期状态。
 */
export function removeTeamStateDir(teamId: string): boolean {
    const id = safeId(teamId)
    if (id === '') return false
    const dir = teamDir(id)
    try {
        if (!existsSync(dir)) return false
        rmSync(dir, { recursive: true, force: true })
        return true
    } catch (err) {
        // 删不掉（文件被占用 / 权限）不阻断删群：库里已经删了，孤儿 md 最多占点磁盘。
        log().warn('团队状态目录删除失败（不阻断删群）', {
            where: `${WHERE.file}#removeTeamStateDir()`,
            teamId: id,
            error: String(err),
        })
        return false
    }
}

/**
 * P2-4：删员工时清掉其个人状态目录 `employees/<employeeId>/`（含 SELF.md）。
 *
 * 员工删除是物理删（employeeStore.remove 走 DELETE），其跨团队个人长期状态（SELF.md）
 * 只在该员工存在时有意义；留下就是永久孤儿文件。与 removeTeamStateDir 同 fail-open 口径：
 * 删不掉不阻断删除主流程（库里已删，孤儿 md 最多占点磁盘）。
 * 群内成员记忆 `teams/<teamId>/<employeeId>.md` 由 {@link removeEmployeeTeamMemories} 单独清
 * ——删员工时它在每个群里都留一份，见该函数注释。
 */
export function removeEmployeeStateDir(employeeId: string): boolean {
    const id = safeId(employeeId)
    if (id === '') return false
    const dir = employeeDir(id)
    try {
        if (!existsSync(dir)) return false
        rmSync(dir, { recursive: true, force: true })
        return true
    } catch (err) {
        log().warn('员工状态目录删除失败（不阻断删员工）', {
            where: `${WHERE.file}#removeEmployeeStateDir()`,
            employeeId: id,
            error: String(err),
        })
        return false
    }
}

/**
 * 2026-11-14：删员工时清掉他在**每个群**里的成员记忆 `teams/<teamId>/<employeeId>.md`。
 *
 * 为什么必须单独扫：这些 md 挂在**群的**目录下（`removeEmployeeStateDir` 只动
 * `employees/<id>/`），员工删了之后它们仍留在每个待过的群里 —— 群里既没有这个人，也没有
 * 任何入口能删掉这些文件（用户口径：删员工 = 落盘数据全部删掉）。
 *
 * 只删该员工的 md，不动 TEAM.md 与其它成员的 md；不删空的群目录（群还在，目录本就属于群）。
 * fail-open：单个文件删不掉只 warn，返回已删路径供审计。
 */
export function listEmployeeTeamMemories(employeeId: string): string[] {
    const id = safeId(employeeId)
    if (id === '') return []
    const teamsRoot = join(stateRootDir(), 'teams')
    const found: string[] = []
    let dirs: import('node:fs').Dirent[]
    try {
        dirs = readdirSync(teamsRoot, { withFileTypes: true })
    } catch {
        // teams/ 不存在（从没建过群记忆）。
        return found
    }
    for (const entry of dirs) {
        if (!entry.isDirectory()) continue
        const file = join(teamsRoot, entry.name, `${id}.md`)
        if (existsSync(file)) found.push(file)
    }
    return found
}

export function removeEmployeeTeamMemories(employeeId: string): string[] {
    const id = safeId(employeeId)
    if (id === '') return []
    const teamsRoot = join(stateRootDir(), 'teams')
    const removed: string[] = []
    let dirs: import('node:fs').Dirent[]
    try {
        dirs = readdirSync(teamsRoot, { withFileTypes: true })
    } catch {
        // teams/ 不存在（从没建过群记忆）—— 幂等成功。
        return removed
    }
    for (const entry of dirs) {
        if (!entry.isDirectory()) continue
        const file = join(teamsRoot, entry.name, `${id}.md`)
        try {
            if (!existsSync(file)) continue
            rmSync(file, { force: true })
            removed.push(file)
        } catch (err) {
            log().warn('群内成员记忆删除失败（不阻断删员工）', {
                where: `${WHERE.file}#removeEmployeeTeamMemories()`,
                employeeId: id,
                file,
                error: String(err),
            })
        }
    }
    if (removed.length > 0) {
        log().info('已清理该员工在群内的成员记忆', {
            where: `${WHERE.file}#removeEmployeeTeamMemories()`,
            employeeId: id,
            removed: removed.length,
        })
    }
    return removed
}

// ── 读写 API ──────────────────────────────────────────────────────────────

export function readEmployeeSelf(employeeId: string): string {
    const p = employeeSelfPath(employeeId)
    return p === '' ? '' : readMd(p)
}

export function writeEmployeeSelf(employeeId: string, text: string): void {
    const p = employeeSelfPath(employeeId)
    if (p !== '') writeMd(p, text)
}

/** 追加一条员工笔记（state_write 工具用；带时间戳分隔，幂等追加不覆盖）。 */
export function appendEmployeeNote(employeeId: string, note: string): void {
    const prev = readEmployeeSelf(employeeId)
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ')
    const next = prev.trim() === '' ? `- ${stamp} ${note}` : `${prev.trimEnd()}\n- ${stamp} ${note}`
    writeEmployeeSelf(employeeId, `${next}\n`)
}

export function readTeamState(teamId: string): string {
    const p = teamStatePath(teamId)
    return p === '' ? '' : readMd(p)
}

export function writeTeamState(teamId: string, text: string): void {
    const p = teamStatePath(teamId)
    if (p !== '') writeMd(p, text)
}

export function readTeamMemberState(teamId: string, employeeId: string): string {
    const p = teamMemberStatePath(teamId, employeeId)
    return p === '' ? '' : readMd(p)
}

export function writeTeamMemberState(teamId: string, employeeId: string, text: string): void {
    const p = teamMemberStatePath(teamId, employeeId)
    if (p !== '') writeMd(p, text)
}

// ── 注入段构造（assembly 消费） ────────────────────────────────────────────

/** 单个注入段（与 DSH system-prompt section 同形：title + text）。 */
export interface EmployeeStateSection {
    title: string
    text: string
}

/**
 * 单段 md 的字符预算（超出截断并标注）。
 * 状态 md 是「每次请求都要带上」的常驻段，团队 md 又可能很长——不设上限会挤占
 * 对话预算。团队段默认压到 4000 字符（约 1.5k token 量级），够写目标/决策/约定。
 */
export const STATE_SECTION_CHAR_BUDGET = 4000

/** 截断到预算（超长加省略标注，全文仍留在磁盘上，只是不进 prompt）。 */
export function clampForPrompt(text: string, budget: number = STATE_SECTION_CHAR_BUDGET): string {
    if (text.length <= budget) return text
    const note = '\n\n…（状态文件较长，已截断；完整内容见磁盘 md）'
    // `## 自动蒸馏` 段必须保住（2026-11-03）：它由模型写在文件**末尾**，而截断是从头砍 ——
    // 于是文件一长，最先被砍掉的就是模型自己的长期记忆，员工看起来「越用越不记事」，
    // 蒸馏白跑。这里给蒸馏段预留预算，头部按剩余空间截。
    const distillAt = text.indexOf(DISTILL_HEADING)
    if (distillAt > 0) {
        const distill = text.slice(distillAt)
        if (distill.length + note.length < budget) {
            const headRoom = budget - distill.length - note.length
            return `${text.slice(0, headRoom)}${note}\n\n${distill}`
        }
        // 蒸馏段自己就超预算：只留蒸馏段（严格截在预算内）。
        return `${distill.slice(0, budget)}${note}`
    }
    return `${text.slice(0, budget)}${note}`
}

/**
 * 给注入段加「文件在你哪」的头行。
 *
 * ## 为什么必须给绝对路径（2026-11-01 事故）
 *
 * 注入段只带 md 正文、没有路径，而 prompt 里另有「团队工作空间 = `<资源根>/workspaces/team-市场团队`」。
 * 模型要确认某个成员的状态时，就按这两条线索**猜**出一个不存在的文件
 * （`…/workspaces/team-市场团队/团队状态.md`），read 失败后直接对用户说「团队状态文件不存在，
 * 无法确认」—— 明明状态段就在上下文里。
 *
 * 头行放在**正文之前**：clamp 是「从头截」，放末尾会被截掉，等于白写。
 */
function withStatePathNote(path: string, text: string): string {
    if (path === '') return text
    return (
        `> 状态文件：${path}\n` +
        '> 以上路径是唯一真路径（上面这段就是它的全文，**已注入，不需要再读一次**）。' +
        '要用/要改就用这个路径，不要按标题或团队工作空间猜文件名。\n\n' +
        text
    )
}

/**
 * 构造要注入 system prompt 的状态段（按装配上下文决定注入哪些记忆域）。
 *
 * ## 域边界以 common 纯函数为唯一真源（P1-4）
 * 注入哪些域**不再由本函数自行推导**，一律消费 `@dasep-ai/common` 的
 * `memoryDomainsForContext(ctx)`（规则表见 memory-scope.ts）：
 *   - `employee-chat`（单聊）→ 只注入 self；
 *   - `employee-task`（任务会话）→ self + team + team-member；
 *   - `employee-team`（群聊）→ team + team-member（**不注入 self**——群里不该带员工跨群的个人画像）。
 * 判定方向不反转：本函数只负责「域被允许后，把对应文件读出来拼成段」。
 *
 * @param employeeId 当前会话的员工
 * @param teamIds    该会话所在群（单聊传空数组；群聊/任务会话只传「当前那一个群」的 teamId）
 * @param budget     单段字符预算：由调用方传 `employeeModule.longConversation.memory.sectionCharBudget`
 * @param ctx        装配上下文（P1-4 新增；缺省回落 employee-chat = 只注入 self，等价旧单聊行为）
 * @returns 段数组（无内容时返回空数组，调用方无需判空再 push）
 */
export function buildEmployeeStateSections(
    employeeId: string,
    teamIds: readonly string[],
    budget: number = STATE_SECTION_CHAR_BUDGET,
    ctx: InjectContext = 'employee-chat',
    ): EmployeeStateSection[] {
    const sections: EmployeeStateSection[] = []
    // P1-4：域白名单来自 common 规则表（单一真源），消费方不得再叠加自己的推导。
    const domains = new Set(memoryDomainsForContext(ctx))
    if (domains.has('self')) {
      const self = readEmployeeSelf(employeeId)
      if (self.trim() !== '') {
          sections.push({
              title: '我的长期状态（SELF.md）',
              text: clampForPrompt(withStatePathNote(employeeSelfPath(employeeId), self), budget),
          })
      }
    }
    for (const teamId of teamIds) {
        if (domains.has('team')) {
          const team = readTeamState(teamId)
          if (team.trim() !== '') {
              sections.push({
                  title: `团队状态（TEAM.md · ${teamId}）`,
                  text: clampForPrompt(withStatePathNote(teamStatePath(teamId), team), budget),
              })
          }
        }
        if (domains.has('team-member')) {
          const mine = readTeamMemberState(teamId, employeeId)
          if (mine.trim() !== '') {
              sections.push({
                  title: `我在本团队的状态（${teamId}）`,
                  text: clampForPrompt(withStatePathNote(teamMemberStatePath(teamId, employeeId), mine), budget),
              })
          }
        }
    }
    return sections
}

// ── 团队摘要渲染（task_complete / 会议结束自动重写 TEAM.md 用） ──────────────

/** 渲染团队摘要的输入（调用方从任务板 / roster 取真源数据后喂进来）。 */
export interface TeamSummaryInput {
    teamName: string
    goal?: string
    /** 进行中的任务：`- [ ] 标题（负责人）` */
    doing: readonly string[]
    /** 已完成任务（只留最近若干条，避免无限增长） */
    done: readonly string[]
    /** 决策 / 约定（人写或会议沉淀） */
    decisions?: readonly string[]
}

/** 本地时间戳 `YYYY-MM-DD HH:mm`（**别用 toISOString**：那是 UTC，本地看着会「早 8 小时没更新」）。 */
function localStamp(at: Date = new Date()): string {
    const p = (n: number): string => String(n).padStart(2, '0')
    return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())} ${p(at.getHours())}:${p(at.getMinutes())}`
}

/**
 * 渲染 TEAM.md 文本模板。
 *
 * 为什么是「模板拼装」而不是「LLM 蒸馏」：蒸馏要额外一次模型调用（慢、且失败时摘要就丢了），
 * 而团队摘要的信息本来就在任务板里——直接投影更稳、可重现、零成本。需要定性判断的部分
 * （决策原因等）由 `decisions` 字段承载，那部分由人 / 会议写入。
 */
export function renderTeamSummary(input: TeamSummaryInput): string {
    const lines: string[] = []
    lines.push(`# 团队状态：${input.teamName}`)
    lines.push('')
    lines.push(`> 本文件由系统自动重写（真源 = 任务板）。最后更新：${localStamp()}`)
    lines.push('')
    if (input.goal !== undefined && input.goal.trim() !== '') {
        lines.push(`## 目标`)
        lines.push('')
        lines.push(input.goal.trim())
        lines.push('')
    }
    lines.push('## 进行中')
    lines.push('')
    if (input.doing.length === 0) lines.push('（无）')
    else for (const t of input.doing) lines.push(`- [ ] ${t}`)
    lines.push('')
    lines.push('## 已完成')
    lines.push('')
    if (input.done.length === 0) lines.push('（无）')
    else for (const t of input.done) lines.push(`- [x] ${t}`)
    lines.push('')
    if (input.decisions !== undefined && input.decisions.length > 0) {
        lines.push('## 决策与约定')
        lines.push('')
        for (const d of input.decisions) lines.push(`- ${d}`)
        lines.push('')
    }
    lines.push('<!-- 人可直接编辑本文件；系统重写时保留「决策与约定」段落 -->')
    return lines.join('\n')
}

/**
 * 重写团队 TEAM.md，但**保留人手写的内容**。
 *
 * 保留规则：系统生成的段（目标/进行中/已完成）整段替换；`## 决策与约定` 段如果人在文件里
 * 写过，则以**磁盘上的为准**（系统的 `decisions` 只在该段不存在时兜底）。这样人改 md 不会被
 * 系统覆盖——这是「允许人直接手改 md」的前提。
 */
export function rewriteTeamState(teamId: string, input: TeamSummaryInput): void {
    const existing = readTeamState(teamId)
    const kept = existing === '' ? undefined : extractDecisions(existing)
    // 保留「自动蒸馏」段（模型生成的长期记忆笔记）：投影只管结构化事实，蒸馏归模型，互不覆盖。
    const distill = existing === '' ? undefined : extractSection(existing, DISTILL_HEADING)
    let md = renderTeamSummary({
        ...input,
        decisions: kept !== undefined && kept.length > 0 ? kept : input.decisions,
    })
    if (distill !== undefined && distill.length > 0) {
        md = `${md}\n\n${DISTILL_HEADING}\n\n${distill.join('\n')}\n`
    }
    writeTeamState(teamId, md)
}

/* ── 员工级 SELF.md 零成本投影（2026-11-01） ───────────────────────────────── */

/**
 * SELF.md 的投影输入（真源 = 任务板 owner_id + 团队花名册）。
 *
 * 与 TEAM.md 同一套哲学：**能查到的结构化事实不交给模型总结**。员工「最近在做什么、
 * 做完了什么、归属哪些团队」全在库里，直接拼模板 —— 零 token、可重现、不会越总结越走样。
 */
export interface SelfSummaryInput {
    employeeName: string
    role?: string
    /** 所属团队名（可空）。 */
    teams: readonly string[]
    /** 我手上在办：`标题（团队）`。 */
    doing: readonly string[]
    /** 我最近完成：`标题（团队）`（叫停的带标注）。 */
    done: readonly string[]
    /** 人写的备注（系统重写时保留）。 */
    notes?: readonly string[]
}

/** 提取 SELF.md 里「## 备注」段落（人手写内容，重写时必须原样保留）。 */
function extractSelfNotes(md: string): string[] | undefined {
    let inSection = false
    const out: string[] = []
    for (const line of md.split('\n')) {
        if (/^##\s+\S/.test(line)) {
            if (inSection) break
            if (/^##\s*备注\s*$/.test(line)) {
                inSection = true
                continue
            }
        }
        if (!inSection) continue
        const m = /^\s*-\s+(.*)$/.exec(line)
        if (m !== null && m[1].trim() !== '') out.push(m[1].trim())
    }
    return out.length > 0 ? out : undefined
}

/** 渲染 SELF.md 文本模板（与 TEAM.md 同款结构：可读、可编辑、重写保留备注）。 */
export function renderSelfSummary(input: SelfSummaryInput): string {
    const lines: string[] = []
    const role = input.role !== undefined && input.role.trim() !== '' ? `（${input.role.trim()}）` : ''
    lines.push(`# 我的长期状态：${input.employeeName}${role}`)
    lines.push('')
    lines.push(`> 本文件由系统自动重写（真源 = 任务板与团队花名册）。最后更新：${new Date().toISOString().slice(0, 16).replace('T', ' ')}`)
    lines.push('')
    lines.push('## 我所在的团队')
    lines.push('')
    if (input.teams.length === 0) lines.push('（暂未加入团队）')
    else for (const t of input.teams) lines.push(`- ${t}`)
    lines.push('')
    lines.push('## 我手上在办')
    lines.push('')
    if (input.doing.length === 0) lines.push('（无）')
    else for (const t of input.doing) lines.push(`- [ ] ${t}`)
    lines.push('')
    lines.push('## 我最近完成')
    lines.push('')
    if (input.done.length === 0) lines.push('（无）')
    else for (const t of input.done) lines.push(`- [x] ${t}`)
    lines.push('')
    if (input.notes !== undefined && input.notes.length > 0) {
        lines.push('## 备注')
        lines.push('')
        for (const n of input.notes) lines.push(`- ${n}`)
        lines.push('')
    }
    lines.push('<!-- 人可直接编辑本文件；系统重写时保留「备注」段落 -->')
    return lines.join('\n')
}

/** 重写员工 SELF.md，**保留人手写的「备注」段**与**模型蒸馏的「自动蒸馏」段**（与 rewriteTeamState 同语义）。 */
export function rewriteSelfState(employeeId: string, input: SelfSummaryInput): void {
    const existing = readEmployeeSelf(employeeId)
    const kept = existing === '' ? undefined : extractSelfNotes(existing)
    // 保留「自动蒸馏」段：投影重写结构化事实时，不抹掉模型蒸馏出来的长期记忆笔记。
    const distill = existing === '' ? undefined : extractSection(existing, DISTILL_HEADING)
    let md = renderSelfSummary({
        ...input,
        notes: kept !== undefined && kept.length > 0 ? kept : input.notes,
    })
    if (distill !== undefined && distill.length > 0) {
        md = `${md}\n\n${DISTILL_HEADING}\n\n${distill.join('\n')}\n`
    }
    writeEmployeeSelf(employeeId, md)
}

/* ── 长期记忆·自动蒸馏（2026-11-01） ─────────────────────────────────
 * 蒸馏 = 用模型把「一轮对话里值得跨会话记住的东西」抽出来，写进状态 md 的
 * `## 自动蒸馏` 段（与「零成本投影」的结构化事实段并存、互不覆盖）。
 * 三个作用域：
 *  - 员工（SELF.md / employees/<id>/SELF.md）
 *  - 群（TEAM.md / teams/<id>/TEAM.md）
 *  - 群员工（teams/<id>/<employeeId>.md，该员工在此团队的上下文）
 * 投影（rewriteSelfState/rewriteTeamState）重写时会**保留**本段，故蒸馏笔记
 * 不会被任务板重投影冲掉；本段由模型独占写，人直接手改会被覆盖（与投影段同口径）。
 */
/** 模型独占的蒸馏段标题（投影重写时按标题保留）。 */
export const DISTILL_HEADING = '## 自动蒸馏'

/** 通用段抽取（按 `## 标题` 行定位，取到下一个二级标题为止）。 */
function extractSection(md: string, heading: string): string[] | undefined {
    let inSection = false
    const out: string[] = []
    for (const line of md.split('\n')) {
        if (/^##\s+\S/.test(line)) {
            if (inSection) break
            if (line.trim() === heading.trim()) {
                inSection = true
                continue
            }
        }
        if (!inSection) continue
        out.push(line)
    }
    while (out.length > 0 && out[0].trim() === '') out.shift()
    while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()
    return out.length > 0 ? out : undefined
}

/**
 * 把模型产出的蒸馏笔记（无序列表文本）合并进指定 md 文件的 `## 自动蒸馏` 段。
 * 文件无此段 → 新建；已有 → 整段替换（模型每次给的都是「合并后全量」）。
 * 失败静默（增强项，不得影响主流程）。
 *
 * ## P1-4 人工锁定（tombstones）：锁存在时**整段替换跳过**
 * 记忆管理面对某文件做过人工「编辑 / 删除 / 清空蒸馏段」后，会在该 md 旁落一个
 * `<文件名>.manual-lock.json`。此后模型蒸馏再来写这个段时，**整段替换直接跳过**
 * （蒸馏结果丢弃、记日志）——人删/改的条目不会被模型下一轮「复活」。
 * 人在管理面点「解锁」后锁文件删除，蒸馏恢复可整段替换。
 * （host 复用的 MAIN.md 写段路径不在本函数内，不受影响。）
 */
function writeDistilledSection(filePath: string, notes: string): void {
    if (filePath === '') return
    const norm = notes.trim()
    if (norm === '') return
    // P1-4：人工锁定 → 跳过整段替换（人改的优先于蒸馏重写）。
    const lock = readManualLock(filePath)
    if (lock.locked) {
        log().info('蒸馏写入跳过：该记忆文件已被人工锁定', {
            where: `${WHERE.file}#writeDistilledSection()`,
            fields: { filePath, lockedAt: lock.lockedAt, reason: lock.reason },
        })
        return
    }
    const prev = readMd(filePath)
    let next: string
    if (prev.trim() === '') {
        next = `${DISTILL_HEADING}\n\n${norm}\n`
    } else {
        const lines = prev.split('\n')
        const idx = lines.findIndex((l) => l.trim() === DISTILL_HEADING.trim())
        if (idx === -1) {
            next = `${prev.replace(/\s*$/, '')}\n\n${DISTILL_HEADING}\n\n${norm}\n`
        } else {
            const before = lines.slice(0, idx)
            let afterIdx = lines.length
            for (let i = idx + 1; i < lines.length; i++) {
                if (/^##\s+\S/.test(lines[i])) {
                    afterIdx = i
                    break
                }
            }
            const after = lines.slice(afterIdx)
            next = [...before, DISTILL_HEADING, '', ...norm.split('\n'), '', ...after]
                .join('\n')
                .replace(/\n{3,}/g, '\n\n')
                .replace(/\s*$/, '') + '\n'
        }
    }
    writeMd(filePath, next)
}

/** 员工（SELF.md）蒸馏写入。 */
export function distillEmployeeSelf(employeeId: string, notes: string): void {
    writeDistilledSection(employeeSelfPath(employeeId), notes)
}

/** 群（TEAM.md）蒸馏写入。 */
export function distillTeamState(teamId: string, notes: string): void {
    writeDistilledSection(teamStatePath(teamId), notes)
}

/** 群员工（teams/<teamId>/<employeeId>.md）蒸馏写入。 */
export function distillTeamMemberState(teamId: string, employeeId: string, notes: string): void {
    writeDistilledSection(teamMemberStatePath(teamId, employeeId), notes)
}

/**
 * 抽出 md 里「## 决策与约定」段的条目（人手写内容以磁盘为准）。
 *
 * ⚠️ 按**行**解析，不用「前瞻到下一个 `##`」的正则——`(?=^##\s|\s*$)` 里的 `\s*$` 在
 * 段标题后的第一个换行处就立刻成立，捕获组会是空串（人写的决策被静默丢掉，实测踩过）。
 * 逐行扫描语义明确：进段收 `- ` 条目，遇到下一个二级标题出段。
 */
function extractDecisions(md: string): string[] | undefined {
    let inSection = false
    const out: string[] = []
    for (const line of md.split('\n')) {
        if (/^##\s+\S/.test(line)) {
            if (inSection) break
            if (/^##\s*决策与约定\s*$/.test(line)) {
                inSection = true
                continue
            }
        }
        if (!inSection) continue
        const m = /^\s*-\s+(.*)$/.exec(line)
        if (m !== null && m[1].trim() !== '') out.push(m[1].trim())
    }
    return out.length > 0 ? out : undefined
}

/* ── P1-4 记忆治理：人工锁定（tombstones）+ 条目只读/编辑/删除/清空 ───────
 *
 * ## 为什么锁落在「独立 sidecar json」而不是 md 内注释
 * 蒸馏段由模型**整段替换**：把 `## 自动蒸馏` 标题到下一个二级标题之间的内容整块重写。
 * 若把锁标记写成 md 内注释，落在蒸馏段里会被整段替换抹掉，落在段外又容易被投影重写
 * （rewriteSelfState/rewriteTeamState 重拼全文）冲掉。独立小文件 `<文件名>.manual-lock.json`
 * 与 md 相邻、任何写段路径都不会碰它，是最不易被破坏的落点。
 *
 * ## 语义
 * - 治理操作（人工编辑条目 / 删除条目 / 清空蒸馏段）成功后 → 落锁；
 * - `writeDistilledSection` 见锁 → 跳过整段替换（人改的不被模型复活）；
 * - 管理面「解锁」→ 删锁文件，蒸馏恢复可整段替换；
 * - 锁文件不存在时行为与旧版逐字节一致（蒸馏照常整段替换）。
 */

/** 记忆治理域（与 common MemoryDomain 的员工侧三域对应；main 域归 host，不在此治理）。 */
export type MemoryGovernDomain = 'self' | 'team' | 'team-member'

/** 某文件的人工锁定状态。 */
export interface ManualLockState {
    locked: boolean
    /** ISO 时间串（落锁时刻）；未锁为 null。 */
    lockedAt: string | null
    /** 落锁原因（哪类治理操作触发的）；未锁为 null。 */
    reason: string | null
}

/** sidecar 锁文件路径：`employees/<id>/SELF.md` → `employees/<id>/SELF.manual-lock.json`。 */
function manualLockPath(mdPath: string): string {
    if (mdPath === '') return ''
    return mdPath.replace(/\.md$/i, '.manual-lock.json')
}

/** 读人工锁定状态（文件不存在 / 不可读 → 未锁，fail-open）。 */
function readManualLock(mdPath: string): ManualLockState {
    const p = manualLockPath(mdPath)
    if (p === '') return { locked: false, lockedAt: null, reason: null }
    try {
        if (!existsSync(p)) return { locked: false, lockedAt: null, reason: null }
        const raw = readFileSync(p, 'utf8')
        const obj = JSON.parse(raw) as Record<string, unknown>
        return {
            locked: obj.locked === true,
            lockedAt: typeof obj.lockedAt === 'string' ? obj.lockedAt : null,
            reason: typeof obj.reason === 'string' ? obj.reason : null,
        }
    } catch (err) {
        // 锁文件损坏 → 按未锁处理（不能因 sidecar 坏了就把蒸馏永久停掉）。
        log().warn('人工锁文件读取失败（按未锁放行蒸馏）', {
            where: `${WHERE.file}#readManualLock()`,
            fields: { path: p, error: String(err) },
        })
        return { locked: false, lockedAt: null, reason: null }
    }
}

/** 落人工锁（治理操作成功后调用）。 */
function setManualLock(mdPath: string, reason: string): void {
    const p = manualLockPath(mdPath)
    if (p === '') return
    try {
        ensureDir(join(p, '..'))
        const payload = JSON.stringify({ locked: true, lockedAt: new Date().toISOString(), reason }, null, 2)
        writeFileSync(p, payload, 'utf8')
    } catch (err) {
        // 落锁失败不阻断治理操作本身（人改的 md 已写），只是这次蒸馏可能仍会覆盖 —— 记日志。
        log().warn('人工锁文件写入失败（本次治理仍生效，但蒸馏可能覆盖）', {
            where: `${WHERE.file}#setManualLock()`,
            fields: { path: p, error: String(err) },
        })
    }
}

/** 解除人工锁（管理面「解锁」调用；文件不存在视为已解锁）。 */
function clearManualLock(mdPath: string): void {
    const p = manualLockPath(mdPath)
    if (p === '') return
    try {
        if (existsSync(p)) rmSync(p, { force: true })
    } catch (err) {
        log().warn('人工锁文件删除失败', {
            where: `${WHERE.file}#clearManualLock()`,
            fields: { path: p, error: String(err) },
        })
    }
}

/** 治理域 → md 文件路径（非法 id 返回 ''，调用方按「无记忆」处理）。 */
function governPath(kind: MemoryGovernDomain, employeeId: string, teamId: string): string {
    if (kind === 'self') return employeeSelfPath(employeeId)
    if (kind === 'team') return teamStatePath(teamId)
    return teamMemberStatePath(teamId, employeeId)
}

/** 条目来源标注：蒸馏=模型自动蒸馏段 / 投影=任务板零成本投影段 / 手动=人手写段。 */
export type MemoryEntrySource = 'distill' | 'projection' | 'manual'

/** 一条记忆条目（管理面列表项）。 */
export interface MemoryEntryView {
    /** 条目序号（跨段连续，0 起；编辑/删除按此定位——前端拿到列表后回传）。 */
    index: number
    text: string
    source: MemoryEntrySource
    /** 所属二级标题（如 `## 自动蒸馏`）。 */
    section: string
}

/** 某治理域的记忆视图（列表 RPC 返回）。 */
export interface MemoryDomainView {
    /** 该域 md 的绝对路径（管理面「查看原文」用）。 */
    filePath: string
    locked: boolean
    lockedAt: string | null
    lockReason: string | null
    entries: MemoryEntryView[]
}

/** 判定条目来源：按所属二级标题归类。 */
function sourceForHeading(heading: string): MemoryEntrySource {
    if (heading.trim() === DISTILL_HEADING.trim()) return 'distill'
    if (/^##\s*(决策与约定|备注)\s*$/.test(heading.trim())) return 'manual'
    return 'projection'
}

/**
 * 扫描 md，收集所有 `- ` 条目（带行号定位、来源、所属段）。
 * 返回 descriptors：第 i 项对应 entries[i]，lineIndex 指向 md.split('\n') 的下标。
 */
function collectEntryLines(md: string): { descriptors: Array<MemoryEntryView & { lineIndex: number }> } {
    const lines = md.split('\n')
    let heading = ''
    const descriptors: Array<MemoryEntryView & { lineIndex: number }> = []
    let idx = 0
    lines.forEach((line, i) => {
        if (/^##\s+\S/.test(line)) {
            heading = line.trim()
            return
        }
        const m = /^(\s*)-\s+(.*)$/.exec(line)
        if (m !== null && m[2].trim() !== '') {
            descriptors.push({
                index: idx++,
                text: m[2].trim(),
                source: sourceForHeading(heading),
                section: heading === '' ? '(文件头)' : heading,
                lineIndex: i,
            })
        }
    })
    return { descriptors }
}

/** 读某治理域的记忆视图（条目列表 + 锁状态 + 文件路径）。 */
export function readDomainMemory(
    kind: MemoryGovernDomain,
    employeeId: string,
    teamId: string,
): MemoryDomainView {
    const filePath = governPath(kind, employeeId, teamId)
    const lock = readManualLock(filePath)
    if (filePath === '') {
        return { filePath: '', locked: false, lockedAt: null, lockReason: null, entries: [] }
    }
    const md = readMd(filePath)
    const { descriptors } = collectEntryLines(md)
    return {
        filePath,
        locked: lock.locked,
        lockedAt: lock.lockedAt,
        lockReason: lock.reason,
        entries: descriptors.map(({ index, text, source, section }) => ({ index, text, source, section })),
    }
}

/** 查某治理域锁状态（管理面「锁定状态展示」用）。 */
export function readDomainLock(
    kind: MemoryGovernDomain,
    employeeId: string,
    teamId: string,
): ManualLockState {
    return readManualLock(governPath(kind, employeeId, teamId))
}

/**
 * 人手段标题（系统重写时**保留磁盘内容**）：记忆管理「新增」写这里。
 *
 * 为什么不是写 `## 自动蒸馏`：那一段归模型独占写，人写进去会在下一轮蒸馏被整段替换。
 * 人手段与蒸馏段并存、互不覆盖，所以人工新增**不需要落锁**（蒸馏照常跑）。
 */
const MANUAL_HEADING = '## 决策与约定'

/**
 * 人工新增一条记忆条目到人手段（`## 决策与约定`；没有该段则新建在文末）。
 *
 * 与 {@link editDomainEntry} / {@link deleteDomainEntry} 的差别：本操作**不落人工锁**——
 * 人手段本来就不被系统重写覆盖（见 rewriteTeamState 的保留规则），锁住蒸馏反而是副作用。
 *
 * @param text - 条目正文（内部换行 / 连续空白折叠成单空格，保证一行一条）。
 * @returns 是否写入成功（域路径非法 / 正文为空 → false）。
 */
export function appendDomainEntry(
    kind: MemoryGovernDomain,
    employeeId: string,
    teamId: string,
    text: string,
): boolean {
    const filePath = governPath(kind, employeeId, teamId)
    if (filePath === '') return false
    const norm = text.replace(/\s+/g, ' ').trim()
    if (norm === '') return false
    const md = readMd(filePath)
    const lines = md.trim() === '' ? [] : md.split('\n')
    const start = lines.findIndex((l) => l.trim() === MANUAL_HEADING)
    if (start === -1) {
        const base = md.replace(/\s*$/, '')
        const next = `${base === '' ? '' : `${base}\n\n`}${MANUAL_HEADING}\n\n- ${norm}\n`
        writeMd(filePath, next)
        return true
    }
    // 段内最后一个非空行之后插入（保持段内条目连续，不污染下一个二级标题）。
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
        if (/^##\s+\S/.test(lines[i]!)) {
            end = i
            break
        }
    }
    let insertAt = start + 1
    for (let i = start + 1; i < end; i++) {
        if (lines[i]!.trim() !== '') insertAt = i + 1
    }
    const next = [...lines.slice(0, insertAt), `- ${norm}`, ...lines.slice(insertAt)].join('\n')
    writeMd(filePath, next.endsWith('\n') ? next : `${next}\n`)
    return true
}

/** 人工编辑某条目文本（改完落锁）。返回是否成功（序号越界 → false）。 */
export function editDomainEntry(
    kind: MemoryGovernDomain,
    employeeId: string,
    teamId: string,
    index: number,
    newText: string,
): boolean {
    const filePath = governPath(kind, employeeId, teamId)
    if (filePath === '') return false
    const md = readMd(filePath)
    const lines = md.split('\n')
    const { descriptors } = collectEntryLines(md)
    const target = descriptors[index]
    if (target === undefined) return false
    const trimmed = newText.replace(/\s+/g, ' ').trim()
    if (trimmed === '') return false
    // 保留该行 `- ` 前的缩进，只替换正文。
    const indent = /^(\s*)-\s+/.exec(lines[target.lineIndex]!)?.[1] ?? '- '
    lines[target.lineIndex] = `${indent}- ${trimmed}`
    writeMd(filePath, lines.join('\n'))
    setManualLock(filePath, `人工编辑条目（#${index}）`)
    return true
}

/** 人工删除单条（删完落锁；被删条目因锁生效不再被蒸馏复活）。返回是否成功。 */
export function deleteDomainEntry(
    kind: MemoryGovernDomain,
    employeeId: string,
    teamId: string,
    index: number,
): boolean {
    const filePath = governPath(kind, employeeId, teamId)
    if (filePath === '') return false
    const md = readMd(filePath)
    const { descriptors } = collectEntryLines(md)
    const target = descriptors[index]
    if (target === undefined) return false
    const lines = md.split('\n')
    lines.splice(target.lineIndex, 1)
    writeMd(filePath, lines.join('\n'))
    setManualLock(filePath, `人工删除条目（#${index}）`)
    return true
}

/** 清空某域 `## 自动蒸馏` 整段（删完落锁；蒸馏段自此冻结直到解锁）。返回是否成功。 */
export function clearDomainDistill(
    kind: MemoryGovernDomain,
    employeeId: string,
    teamId: string,
): boolean {
    const filePath = governPath(kind, employeeId, teamId)
    if (filePath === '') return false
    const md = readMd(filePath)
    const lines = md.split('\n')
    const start = lines.findIndex((l) => l.trim() === DISTILL_HEADING.trim())
    if (start === -1) {
        // 没有蒸馏段也算「清空成功」（幂等），但仍落锁——人明确要求这段别再被模型写。
        setManualLock(filePath, '人工清空蒸馏段（原无蒸馏段）')
        return true
    }
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
        if (/^##\s+\S/.test(lines[i]!)) {
            end = i
            break
        }
    }
    // 连同标题前后的空行一并清掉，避免留一串空行。
    let from = start
    while (from > 0 && lines[from - 1]!.trim() === '') from--
    lines.splice(from, end - from)
    const joined = lines.join('\n').replace(/\n{3,}$/, '\n\n')
    writeMd(filePath, joined.endsWith('\n') ? joined : `${joined}\n`)
    setManualLock(filePath, '人工清空蒸馏段')
    return true
}

/** 解锁某治理域（删除 sidecar 锁文件；此后蒸馏恢复可整段替换）。 */
export function unlockDomain(kind: MemoryGovernDomain, employeeId: string, teamId: string): void {
    clearManualLock(governPath(kind, employeeId, teamId))
}
