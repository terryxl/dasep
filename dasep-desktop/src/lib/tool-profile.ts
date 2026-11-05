/**
 * tool-profile —— 任务复杂度 → 工具档 + 思考强度的**自动判定**（桌面侧运行时用，云端不消费）。
 *
 * 纯函数、无副作用、无 DOM/Node 依赖 → 可在 host 桥（DSH 进程）与前端共用，便于单测。
 *
 * 两档（口径见 docs/dasep/token-cost-and-tool-profile.zh.md §七.2 / §七.2.1）：
 *  - light（轻量档）：保留 5 个核心工具 + `low` effort。**默认档**。
 *  - strong（强力档）：完整工具集 + `high` effort。命中「外部能力」信号时升级。
 *
 * ⚠️ 本模块只做「单条消息 → 档位」的**分类**。会话级「只升不降 / 锁定」是调用方的策略
 * （§七.1 的 S 会话固定 / D 单调升级 / P 每轮重算），由 host 在 `agent/request` 套用，
 * 不在纯函数里——这样 `selectToolProfile` 才能保持纯、可单测、不依赖任何运行时状态。
 *
 * ✅ 负向否定规则：命中否定短语，即使匹配到升级关键词，也不升级到 strong。
 */
import { DATA_TOOL_IDS } from './dasep-table-tools.ts'

/** 工具档 id。 */
export type ToolProfileId = 'light' | 'strong'
/** auto 路径只会下发这两个具体 effort；手动路径可下任何模型支持的档（见 §七.2.1 映射表）。 */
export type ToolEffort = 'low' | 'high'
/** 一个档位的判定结果：档 id + 该档默认 effort。
 *  ⚠️ 当前 auto 路径**不消费** effort 字段：host 已不再往 `agent/request` 写 reasoningEffort
 *  （原 light=low / strong=high 下发已删除，见 host/dasep-auto-tool-profile.ts 装配处说明）。
 *  字段作为档位语义保留（测试锁定其值），供手动路径 / 未来恢复下发使用 —— 文档口径以本注释为准。 */
export interface ToolProfile {
    readonly id: ToolProfileId
    readonly effort: ToolEffort
}
/**
 * 轻量档保留的核心工具（DSH 稳定工具 id）。其余工具皆为强力档专属，
 * 在 light 下经 `toolsToHide` 从模型可见清单摘除。
 *
 * 2026-10-16 办公场景调整（原只读五件套 → 办公高频十一件套）：在文件操作
 * read/write/edit/glob/grep 之上，纳入办公高频的 web 检索类与交互规划类：
 *  - read_image（看图/读截图）：权限矩阵三档全 allow，安全；
 *  - web_search（2026-11-04 P0 下线）：DSH 侧未注册（需 DeepSeek 官方 key），权限矩阵对应格子
 *    保留 allow 作为 P1 恢复时的预留——工具不存在时矩阵根本不参与判定，故不改决策值；
 *  - web_fetch（抓网页，用户「访问网站拿标题/关键词/描述」的原始场景）：可见性由本表给、
 *    可调性由权限档管——只读档 deny（有明确 reason「只读模式禁止抓取」，不会进 not-found
 *    循环）、可写档 ask（弹授权条）、完全访问 allow；
 *  - todo_write / ask_user_question / present（任务规划/提问/结果展示）：interactive 组
 *    三档全 allow，安全。
 * 未纳入（delegate 委派 / workflow 编排 / jobs 任务 / goal 目标 / shell / codeExec /
 * pluginAdmin）仍归 strong —— 这些是「外部能力」信号才升级的强力档专属。
 * 本文件是 light 核心集的真源（原 docs/dasep/token-cost-and-tool-profile.zh.md §七.2
 * 映射表已不存在，勿再引用）。
 */
export const LIGHT_TOOL_IDS = [
    'read', 'write', 'edit', 'glob', 'grep', // 文件操作五件套
    'read_image', // 看图 / 读截图（办公高频）
    'web_fetch', // web 检索类（web_search 未注册，见 2026-11-04 P0）
    // ⚠️ 2026-10-16 从保留集移除 todo_write：模型看到它就会自作主张「写待办/保存结果」，
    // 而办公任务（检索/整理）不需要它；移除后模型从源头看不到该工具，不再出现
    // 「为什么又调用 todo_write」。not-found 兜底仍在（幻觉调用会被拦 + 按轮计数）。
    'ask_user_question', 'present', // 交互类（提问 / 展示）
    // 技能激活入口（2026-10-19）：slash 命令（/summary 等）intercept 后的消息就是
    // 「请调用技能 xxx」，模型必须看得见 `skill` 才能激活技能 —— 技能工具（officeRead/
    // officeWrite 组）的可见性由「本会话已激活技能」轴管（skill-ref-store + assemble 裁），
    // 激活入口本身必须常驻所有任务档，否则默认档下技能永远激活不了。
    'skill',
    // 业务表两级工具（2026-10-17）：`#表单名` 引用之后的**唯一**取数 / 落盘出口。
    // 必须留在 light：引用提问是最高频路径，模型看不到工具就等于引用无效
    // （症状：收到 <mcp> 块却只能回「我无法访问这张表」）。见 `lib/dasep-table-tools.ts`。
    ...DATA_TOOL_IDS,
] as const
export type LightToolId = (typeof LIGHT_TOOL_IDS)[number]
/** 轻量档（默认）：5 核心工具 + low。 */
export const LIGHT_PROFILE: ToolProfile = { id: 'light', effort: 'low' }
/** 强力档：完整工具集 + high。 */
export const STRONG_PROFILE: ToolProfile = { id: 'strong', effort: 'high' }

/**
 * 「外部能力」信号族——命中任一 ⇒ 强力档。三类：命令行 / 并行 / 编排。
 * - ⚠️ 2026-10-16 修正：**「联网 / 外部数据」信号已从本族移除**。web 检索类 web_fetch
 *   已纳入 light 保留集（见 LIGHT_TOOL_IDS，办公高频；web_search 已下线），「访问网站 / 爬取网页 /
 *   调接口拿数据」这类任务 light 档即可完成（web_fetch 的可调性由权限矩阵管：只读 deny /
 *   可写 ask / 完全访问 allow），再触发升级只会把工具集撑到 24 个全量、白烧 token
 *   （实测：『帮我访问网站…』首轮 light 9 工具、pre-step 判 strong 后第二轮变 24 工具）。
 *   真正需要完整工具集的升级信号只有：命令行/shell（shell/pwsh 等工具仅 strong 可见）、
 *   并行/批量（full 集才够）、编排/多 agent（delegate/workflow 等仅 strong 可见）。
 * - ASCII 英文关键词：使用单词边界 \b，防止子串误匹配（api 不会误匹配 capability、git 不会误匹配 github）。
 * - 中文关键词：**按「原样包含」匹配（用户口径），不做词边界**。自然语言里关键词左右必为中文，
 *   若强行加边界断言会把「用命令行跑」里的「命令行」整个拒掉（实测所有中文信号因此落空）。
 *   中文子串偶发误命中（如「接口」命中「接口图」）在动态工具档场景可接受——只影响 effort/工具档，
 *   不改写模型结果，且会话级策略会再夹紧。
 */
const SIGNAL_RAW_KEYWORDS: readonly string[] = [
    // 命令行 / shell（对应 shell / pwsh / codeExec 等仅 strong 可见的工具）
    '命令行', '终端', '运行命令', '执行命令',
    'terminal', 'shell', 'bash', 'powershell', 'pwsh', 'cmd',
    'npm', 'pnpm', 'yarn', 'git', 'docker', 'kubectl', '脚本执行',
    // 并行 / 批量（需要完整工具集配合）
    '并行', '并发', '同时', '批量', '循环处理', '逐一处理', '遍历',
    'parallel', 'concurrent',
    // 编排 / 多 agent / 调度（delegate / workflow / cron 等仅 strong 可见）
    '编排', '子代理', '多智能体', '多agent', '工作流', '定时', '调度', '部署', '发布',
    'subagent', 'workflow', 'cron', 'pipeline',
]

/**
 * 【否定词列表】命中这些短语 → 不升级，即使有上面的信号关键词
 * 典型场景：用户明确说不要执行外部能力，仅做本地文件操作
 */
const NEGATE_RAW_KEYWORDS: readonly string[] = [
    '不要执行', '不用执行', '不要运行', '不要调用',
    '不用调用', '不要联网', '不用联网',
    '仅读取', '只读取', '仅查看', '只看',
    '仅本地', '只本地',
]

/**
 * 预编译全部关键词正则，一次性构建，运行时单轮扫描。
 * ASCII 英文：单词边界 \b，忽略大小写；中文：原样包含（见上方信号族注释）。
 */
const buildRegexList = (keywords: readonly string[]): readonly RegExp[] => {
    return keywords.map((kw) => {
        const isAscii = /^[\x00-\x7F]+$/.test(kw)
        const escapedKw = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        if (isAscii) {
            return new RegExp(`\\b${escapedKw}\\b`, 'i')
        }
        // 中文关键词：原样包含（用户口径）。
        return new RegExp(`${escapedKw}`, 'i')
    })
}

const SIGNAL_REGEXES: readonly RegExp[] = buildRegexList(SIGNAL_RAW_KEYWORDS)
const NEGATE_REGEXES: readonly RegExp[] = buildRegexList(NEGATE_RAW_KEYWORDS)

/**
 * 「删文件」意图的**动词面**（2026-10-19）。
 *
 * 为什么必须单独一族：harness 的 fs 工具集（`dasep-tool-fs`）只有 read / read_image /
 * write / edit —— **没有 delete 工具**，`ctx.fs` 契约里也没有 unlink/remove（见
 * vendor/deepseek-harness/packages/fs/fs/src/index.ts）。删文件的**唯一**手段是 shell
 * （win32 = `pwsh` 的 Remove-Item / POSIX = `bash` 的 rm），而 shell 仅 strong 档可见。
 * 于是「帮我删除这个文件」在 light 档 = **模型看不见任何删除手段**，只能回「没有删除工具」，
 * 而用户侧的表现就是「切到完全控制也删不掉」（档位是权限轴，档位再高也不改变 light 摘掉了
 * shell 这件事）。
 *
 * 判定要求**动词 + 文件类宾语同时命中**：业务表语境的「删除这条数据」由 `dasep_table_delete`
 * 在 light 档就能完成，不该为此把工具集撑到 24 个白烧 token。
 */
const DELETE_VERB_KEYWORDS: readonly string[] = [
    '删除', '删掉', '删了', '删去', '移除', '清掉', '干掉',
    'delete', 'remove', 'unlink', 'rm',
]

/**
 * 「删文件」意图的**宾语面**：命中任一即认为用户说的是「文件 / 路径」而不是「数据 / 记录」。
 *
 * 不用 `buildRegexList`：ASCII 词边界会把 `E:\`、`.txt`、`a/b` 这类路径片段全部拒掉
 * （`\b` 要求两侧是单词字符，而路径分隔符与点号都不是）——路径必须单独写正则。
 */
const FILE_TARGET_REGEXES: readonly RegExp[] = [
    /文件/, /路径/, /目录/, /文件夹/, /桌面/, /文档/, /磁盘/, /盘符/,
    // 英文宾语（"remove this file" / "delete the folder"）
    /\bfiles?\b/i, /\bfolders?\b/i, /\bdirector(?:y|ies)\b/i, /\bpaths?\b/i,
    // 常见扩展名（用户说「把这个 .log 删了」这类）
    /\.(?:txt|md|json|csv|ya?ml|log|xlsx?|docx?|pdf|pptx?|zip|rar|7z|bak|tmp|js|ts|html?|png|jpe?g|gif)\b/i,
    // Windows 绝对路径（E:\… / E:/…）与 POSIX 绝对路径（/home/…、/tmp/…）
    /[A-Za-z]:[\\/]/,
    /(?:^|[\s"'（(【])[\\/](?:[\w.-]+[\\/])*[\w.-]+/,
]

const DELETE_VERB_REGEXES: readonly RegExp[] = buildRegexList(DELETE_VERB_KEYWORDS)

/** 是否命中「删文件」意图：删除类动词 + 文件/路径类宾语（两者缺一不算）。 */
function hasFileDeleteIntent(text: string): boolean {
    if (!DELETE_VERB_REGEXES.some((re) => re.test(text))) return false
    return FILE_TARGET_REGEXES.some((re) => re.test(text))
}

/** 单条用户文本 → 档位（纯分类，不查会话历史、不读任何外部状态）。 */
export function selectToolProfile(text: string): ToolProfile {
    if (!text || !text.trim()) return LIGHT_PROFILE

    // ⭐ 删文件意图与「外部能力」信号族等价：都需要 strong 才拿得到 shell。
    const hasSignal = SIGNAL_REGEXES.some((re) => re.test(text)) || hasFileDeleteIntent(text)
    const hasNegate = NEGATE_REGEXES.some((re) => re.test(text))

    // ✅ 核心规则：必须命中信号，**并且没有命中否定词**，才升级为 strong
    return (hasSignal && !hasNegate) ? STRONG_PROFILE : LIGHT_PROFILE
}

/**
 * 把某档解析成「需从模型可见清单摘除的工具名」。与真实注册名求交集——
 * 未注册名不摘，避免 `ctx.tools.restrict` 对未知名抛异常（口径同 sandbox-policy 的 hiddenToolNames）。
 *
 * @param allToolNames 当前 agent 实际注册的工具名（`ctx.tools.schemas(agent).map(s => s.name)`）
 * @param profile     目标档；`strong` 返回空（不摘任何工具）
 * @param extraKeep   档外豁免名（见下方注释）；缺省空集 = 历史行为
 * @returns 待摘除名列表（light = 全部 − 核心集 − extraKeep）。顺序无业务意义（不排序以减少开销）。
 *
 * ⚠️ **extraKeep 是「能力面轴」给任务档开的口子**（2026-10-19）：技能工具（officeRead/officeWrite
 * 组）不在 {@link LIGHT_TOOL_IDS} 里，light 档会把它们当成「非核心」批量摘掉 —— 于是
 * 「引用了技能 → 激活成功 → 但工具仍上不了 wire」，引用等于白引用。已激活技能的 allow_tools
 * 必须同时从 light 的摘除集里豁免，否则「技能轴」与「任务档轴」互相打架（后者把前者裁没）。
 */
export function toolsToHide(
    allToolNames: readonly string[],
    profile: ToolProfileId,
    extraKeep: ReadonlySet<string> = new Set(),
): string[] {
    if (profile === 'strong') return []
    const keep = new Set<string>(LIGHT_TOOL_IDS)
    for (const n of extraKeep) keep.add(n)
    // 摘除顺序无业务意义，不排序以减少开销
    return allToolNames.filter((n) => !keep.has(n))
}
