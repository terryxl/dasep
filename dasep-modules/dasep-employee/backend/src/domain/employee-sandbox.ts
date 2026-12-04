/**
 * 只读沙箱判据（唯一真源，2026-12-01）。
 *
 * 背景：`read-only` 员工的 tool 白名单里 `edit / write / pwsh` 会被摘掉 —— 派给他写代码/
 * 产文件的任务注定只能回一句「接不了」，然后任务永久 in_progress（H5 实现任务实证）。
 * 这条判据原本在两个地方各写一遍字面量（`index.ts` 普通分支、`employee-collab-tools.ts`
 * 成员选项标注），改一处漏一处就会漂移：一处拦住了、另一处照样把任务派过去。
 *
 * 所以收敛到这里：任何「这人能不能承接写活」的判定都走它。
 */
export function isReadonlySandbox(
    emp: { sandboxMode?: string | null } | null | undefined,
): boolean {
    return emp?.sandboxMode === 'read-only'
}

/**
 * 这条任务是不是「必须写代码 / 产出文件」的活（2026-12-04）。
 *
 * 此前判据是「岗位只读 ⇒ 派给它的活一律挡下」，但只读核查岗本来就是为审查/核查
 * 这类**不写代码、不产文件**的活建的（实证：H5 前端代码合入风险审查派给
 * 「代码合入核查员」是合理分工）。整批 task_assign 里只要有一条派给只读员工，
 * 就弹「请改选可写成员」，把合法审查分工一并否掉，还把该员工列进候选写
 * 「可承接本次任务」——自相矛盾，用户会问「为什么是只读？」。
 *
 * 判据顺序很重要：标题里同时出现「H5 / 前端」和「审查」时以「审查」为准
 * （safe 优先，否则「H5 代码合入风险审查」会被实现关键词误判）。
 * 先看 title，判不出再看 description 前 300 字（描述常引用别的任务/交付物，
 * 直接混进主判据会误伤）。两侧都判不出 → 保守按「需要写」拦：read-only 接到
 * 实现类任务是确定性挂死（工具白名单没有 edit/write），宁可多问一次也不要死信。
 */
const READONLY_SAFE_TASK_RE =
    /审查|核查|复核|评审|检查|审计|稽核|验收|核对|确认|风险报告|风险点|上报|问答|咨询|答疑|分析|建议|评估|盘点|巡检|排查|解读|会审|只读|不改动?代码|不动代码/i
const WRITABLE_TASK_RE =
    /开发|实现|编写|落地|产出|构建|编译|生成|修复|重构|补齐|新建|创建|交付|写代码|写文件|落盘|页面|网页|组件|dist|部署|改造|迁移|补全|撰写|起草|静态页/i

export function taskNeedsWritableOutput(title: string, description?: string | null): boolean {
    if (READONLY_SAFE_TASK_RE.test(title)) return false
    if (WRITABLE_TASK_RE.test(title)) return true
    const extra = (description ?? '').slice(0, 300)
    if (READONLY_SAFE_TASK_RE.test(extra)) return false
    if (WRITABLE_TASK_RE.test(extra)) return true
    return true
}

/** 一批 task_assign 里，哪些**具体任务**属于「派给只读岗位干写活」。 */
export interface ReadonlyAssigneeHit {
    index: number
    name: string
}

/**
 * 逐条判定，取代原来的「整批出现只读员工就一刀切」。
 * 返回命中任务的**下标**：改派时只改这几条，不会把同一批里的审查任务
 * 也一并塞给真人选中的那一个人（原实现按名字 includes 会毁掉整批分工）。
 */
export function readonlyAssigneeHits(
    tasks: readonly { assignee: string; title: string; description?: string | null }[],
    opts: {
        selfName: string
        missingNames: readonly string[]
        lookup: (name: string) => { sandboxMode?: string | null } | undefined
    },
): ReadonlyAssigneeHit[] {
    const hits: ReadonlyAssigneeHit[] = []
    for (const [index, t] of tasks.entries()) {
        const name = t.assignee.trim()
        if (name === opts.selfName.trim() || opts.missingNames.includes(name)) continue
        const emp = opts.lookup(name)
        if (emp === undefined || !isReadonlySandbox(emp)) continue
        if (!taskNeedsWritableOutput(t.title, t.description)) continue
        hits.push({ index, name })
    }
    return hits
}
