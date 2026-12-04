/**
 * 能力域词表（2026-12-01）—— 「这条活要什么能力」「这个员工有什么能力」的**同一把尺子**。
 *
 * ## 为什么不能直接用 matching.ts 的关键词打分做「行不行」的是非题
 *
 * 实测（用户团队真实数据）：`scoreEmployee` 的 role/persona 关键词命中率在
 * 「官网首页 H5 静态页面实现」上，给**代码合入核查员 / 回归用例整理员 / 需求与周报专员**
 * 全部判成「对口」—— 因为这些人设都有同一句样板：「服务于制造企业客户的内部系统、
 * 小程序及 **H5 项目**」。相对排序里这不是问题（挑最像的那个），但绝对是非题里它把
 * 闸门彻底打穿：谁都被判成能干，闸门永远不响。
 *
 * 反向也不成立：真前端工程师的 role 是「前端开发工程师（可读写代码）」，
 * 里面没有「页面 / 静态 / 实现」任何一个任务词 → 按词元命中反而是 0（被判成不擅长）。
 *
 * ## 所以改成「能力域」两侧归类
 *
 * 把任务文本、员工的能力描述，各自映射到同一组**能力域**（前端 / 后端 / 测试 / 文档 …）：
 *   · 任务归到 `{前端开发}`，员工归到 `{代码核查, 风险控制}` → 无交集 = 不擅长；
 *   · 任务无法归类（没有领域名词，比如「重试一下」）→ 不拦，交给人自己判断。
 *
 * 好处：判据可解释（播报能直接写「这活需要前端开发；他的能力是代码核查」），
 * 也不依赖哪个人设恰好写了什么话。词表是唯一真源，两个消费方（判据 / 播报）共用。
 *
 * ## 刻意保守
 *
 * 只在「任务能归类」且「员工也能归类」时才可能判不擅长；任一侧归不出来就放行。
 * 误拦的代价是真人多点一次「仍派给他」，漏拦的代价是任务挂死 —— 但漏拦还有
 * 「员工说接不了 → 拒接回收」兜底，所以这里偏向不打扰。
 */

/** 能力域（对内稳定键；对外展示用 {@link DOMAIN_LABEL}）。 */
export type CapabilityDomain =
    | 'frontend'
    | 'backend'
    | 'design'
    | 'test'
    | 'data'
    | 'doc'
    | 'review'
    | 'ops'
    | 'coord'
    | 'research'

/** 能力域的中文名（播报 / 审计文案用；别写成英文，真人看不懂）。 */
export const DOMAIN_LABEL: Record<CapabilityDomain, string> = {
    frontend: '前端开发',
    backend: '后端开发',
    design: '设计',
    test: '测试',
    data: '数据',
    doc: '文档/需求',
    review: '代码核查/审计',
    ops: '运维/发布',
    coord: '协调管理',
    research: '调研分析',
}

/**
 * 域 → 关键词（全部小写，`includes` 命中即算）。
 *
 * 收词原则：只收**能确定领域**的名词/技术词，不收泛动词（做/搞/处理/实现）。
 * 「实现」这类词在「H5 页面实现」里没有区分度，收了只会让所有任务都命中。
 */
const DOMAIN_KEYWORDS: Record<CapabilityDomain, readonly string[]> = {
    frontend: ['前端', 'h5', 'html', 'css', 'scss', 'vue', 'react', '页面', '网页', '静态页', '组件', '样式', '布局', '响应式', '小程序', 'frontend', 'ui 稿', '切图'],
    backend: ['后端', '服务端', '接口', 'api', '数据库', 'sql', '微服务', 'backend', '脚本', '爬虫'],
    design: ['设计', '视觉', '交互', '原型', 'figma', '海报', '配色', 'logo', '图标'],
    test: ['测试', '用例', '回归', '质量保障', 'qa', '冒烟'],
    data: ['数据', '报表', '统计', '指标', '看板', '埋点', 'analytics', 'excel 表'],
    doc: ['文档', '需求说明', '需求整理', '周报', '纪要', '手册', '方案', 'prd', '说明书', '变更记录'],
    review: ['核查', '审计', '审查', '代码评审', 'code review', '把关', '风险点', '合入', '合并前'],
    ops: ['运维', '部署', '发布', '上线', '服务器', 'docker', 'k8s', 'ci/cd', '监控'],
    coord: ['协调', '分派', '排期', '进度', '项目管理', '统筹', '跟进'],
    research: ['调研', '竞品', '分析报告', '市场', '用户研究', '访谈'],
}

/** 归一化：小写 + 全角空格收拢（只做比较用，不改原文）。 */
function norm(text: string): string {
    return text.toLowerCase()
}

/** 一段文本命中的能力域（去重，保持 {@link DOMAIN_KEYWORDS} 的键序）。 */
export function domainsOfText(text: string | null | undefined): CapabilityDomain[] {
    if (text === null || text === undefined || text.trim() === '') return []
    const hay = norm(text)
    const hit: CapabilityDomain[] = []
    for (const domain of Object.keys(DOMAIN_KEYWORDS) as CapabilityDomain[]) {
        if (DOMAIN_KEYWORDS[domain].some((kw) => hay.includes(kw))) hit.push(domain)
    }
    return hit
}

/**
 * 任务侧归类：**只看任务本身**（标题/说明）。
 *
 * @returns 空数组 = 归不出来（比如「重试一下」「帮我看看」）—— 调用方应当放行。
 */
export function classifyGoal(goal: string): CapabilityDomain[] {
    return domainsOfText(goal)
}

/**
 * 员工侧归类：只取**能力描述**（语义标签 + 职责）。
 *
 * ⚠️ **故意不含 persona**：人设里普遍带团队/客户/项目样板句（「服务于…及 H5 项目」），
 * 一进来人人都命中前端，闸门就废了。职责（role）是写给「他干什么」的，才是干净信号。
 */
export function classifyEmployee(candidate: {
    capabilityTags: readonly string[]
    role: string | null
}): CapabilityDomain[] {
    const parts: string[] = [...candidate.capabilityTags.filter((t) => t !== '')]
    if (candidate.role !== null && candidate.role.trim() !== '') parts.push(candidate.role)
    return domainsOfText(parts.join(' '))
}

/** 把能力域列表渲染成中文（播报用）。 */
export function labelDomains(domains: readonly CapabilityDomain[]): string {
    return domains.map((d) => DOMAIN_LABEL[d]).join('/')
}

/** 能力适配结果（见 {@link capabilityFit}）。 */
export interface CapabilityFit {
    /** 是否对口：两侧能力域有交集即 true。任一侧归不出来 → 一律 true（不打扰）。 */
    fit: boolean
    /** 任务被识别出的能力域（空 = 任务没法归类）。 */
    required: CapabilityDomain[]
    /** 该员工能力描述体现出的能力域（空 = 员工没写职责/标签）。 */
    owned: CapabilityDomain[]
    /** 可读理由（审计 / 群播报直接用它）。 */
    reasons: string[]
}

/**
 * 能力适配判定（2026-12-01）—— 「指定了某个人，他擅不擅长这件事」。
 *
 * 与 `matching.ts#scoreEmployee` 的分工：那个是**挑人排序**（相对比较，附带负载/成功率，
 * 用来在候选池里排先后）；这个是**是非题**（一个人行不行，用来决定要不要弹确认）。
 *
 * 判据 = 能力域交集：任务文本与员工的能力描述（语义标签 + 职责）各自归类，无交集即不擅长。
 *
 * 为什么不用词元命中率：实测真实数据里，人设的样板句「服务于…及 H5 项目」让**全部成员**
 * 在 H5 任务上都命中（闸门永不响，等于没做）；而真前端工程师的职责里没有「页面/静态/
 * 实现」这些任务词，反而算成 0（把能干活的人拦下）。名词任务 vs 职责描述，本来就比不了
 * 词面重叠。
 *
 * 保守口径：任务归不出来（「重试一下」）或员工没写职责/标签 → 放行。误拦只是多点一次
 * 「仍派给他」；漏拦还有「员工说接不了 → 拒接回收」兜底。
 */
/**
 * 2026-12-04：Lead 意图派活的「找错人」判据（比 capabilityFit 更严）。
 *
 * 任务要的是实现类交付（前端 / 后端 / 设计 / 数据），而被点名的人只有文档 / 测试 /
 * 核查 / 协调等支撑能力 → 判为可能找错人。任一侧归不出来就放行（保守）。
 * capabilityFit 在「根据文档开发 H5」这类句子上会被「文档」误导成对口，故单独收口。
 */
const IMPLEMENTER_DOMAINS: readonly CapabilityDomain[] = ['frontend', 'backend', 'design', 'data']

export function isImplementationMismatch(
    goal: string,
    candidate: { capabilityTags: readonly string[]; role: string | null },
): boolean {
    const required = classifyGoal(goal)
    const owned = classifyEmployee(candidate)
    if (required.length === 0 || owned.length === 0) return false
    if (!required.some((d) => IMPLEMENTER_DOMAINS.includes(d))) return false
    if (owned.some((d) => IMPLEMENTER_DOMAINS.includes(d))) return false
    return true
}

export function capabilityFit(
    goal: string,
    candidate: { capabilityTags: readonly string[]; role: string | null },
): CapabilityFit {
    const required = classifyGoal(goal)
    const owned = classifyEmployee({ capabilityTags: candidate.capabilityTags, role: candidate.role })
    if (required.length === 0) {
        return { fit: true, required, owned, reasons: ['任务未归入任何能力域，跳过能力判定'] }
    }
    if (owned.length === 0) {
        return { fit: true, required, owned, reasons: ['该员工没有职责/标签描述，无法判断，按对口放行'] }
    }
    const fit = required.some((d) => owned.includes(d))
    return {
        fit,
        required,
        owned,
        reasons: fit
            ? [`任务需要 ${labelDomains(required)}；该员工能力：${labelDomains(owned)}`]
            : [`任务需要 ${labelDomains(required)}；该员工能力是 ${labelDomains(owned)}，不对口`],
    }
}
