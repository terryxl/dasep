/**
 * 自动化「几句话 → AutomationInput」翻译 Prompt 模板 + few-shot（dasep-common，零依赖）。
 *
 * 用途：前端"几句话新建自动化"对话框 → 后端 translator 调 LLM → 输出严格符合
 * `AUTOMATION_INPUT_SCHEMA` 的 JSON。参考 DSH `schedule_create`（模型把自然语言转成
 * 结构化任务）的思路，但字段口径对齐 dasep 的 Frequency/Validity。
 */

import { AUTOMATION_INPUT_SCHEMA } from './automation-schema.ts'

/** 时区约定：翻译输出固定本地时区，不输出时区字段。 */
export const AUTOMATION_TIMEZONE = 'Asia/Shanghai'

/** few-shot：一条输入→正确输出示例。 */
export interface AutomationFewShotExample {
    /** 用户原始自然语言输入。 */
    readonly user: string
    /** LLM 应输出的严格 JSON（合法 AutomationInput）。 */
    readonly assistant: string
}

/** 系统 Prompt 模板（可直接使用，无需插值）。 */
export function buildAutomationSystemPrompt(): string {
    return [
        '你是"自动化配置抽取器"。用户会用一句或几句话，描述"想定时自动做的一件事"。',
        '请把它抽成一个结构化自动化配置，严格输出一个 JSON 对象：不要 Markdown、不要解释、只输出 JSON。',
        '',
        '输出必须符合如下 JSON Schema（字段口径按此实现）：',
        JSON.stringify(AUTOMATION_INPUT_SCHEMA, null, 2),
        '',
        '字段规则：',
        '- name：简短名称（≤60 字）。',
        '- prompt：可独立执行的完整指令（明确目标、输入、输出路径）。用户没说的不要编造；关键缺口写"（待确认：…）"。',
        '- workspace：运行目录路径；用户没给则为空字符串并标注"（待确认：workspace）"。',
        '- frequency：',
        '  · "每天 HH:mm"       → mode=cycle, kind=daily,   time="HH:mm"',
        '  · "每周X HH:mm"      → mode=cycle, kind=weekly,  weekdays=[0..6]（0=周一）',
        '  · "每两周X HH:mm"    → mode=cycle, kind=biweekly, weekdays=[...]',
        '  · "每月N号 HH:mm"    → mode=cycle, kind=monthly, monthlyDay="N"',
        '  · "每年M月N日 HH:mm" → mode=cycle, kind=yearly,   month="M", day="N"',
        '  · "每隔N小时"        → mode=interval, intervalHours="N", weekdays=[每周几执行，0=周一…6=周日，可多选，缺省=每天执行]',
        '  · "仅一次（某时刻）"  → mode=cycle, kind=once, onceAt="YYYY-MM-DDTHH:mm"（用具体日期时间）',
        '  · 用户没提频率 → kind=once，并在 prompt 末尾注明"（默认单次，请确认频率）"',
        '- validity：默认 longTerm=true；用户给了起止时间才设 longTerm=false 并填 start/end。',
        `- 时区固定为 ${AUTOMATION_TIMEZONE}，不需要输出时区字段。`,
        '',
        '必填字段无法推导时用合理默认，并在 prompt 或 name 里标注"需确认"。只输出合法 JSON。',
    ].join('\n')
}

/** few-shot 示例：帮助模型把常见表达映射到 Frequency 字段。 */
export function buildAutomationFewShotExamples(): AutomationFewShotExample[] {
    return [
        {
            user: '每周五下午6点，把 reports 目录下的文件整理成一份周报，放到 out/周报.md',
            assistant: JSON.stringify({
                name: '每周五生成周报',
                prompt: '把 reports 目录下的文件整理成一份周报，放到 out/周报.md',
                workspace: '',
                frequency: { mode: 'cycle', kind: 'weekly', time: '18:00', weekdays: [4], monthlyDay: '', month: '', day: '', onceAt: '', intervalHours: '' },
                validity: { longTerm: true, start: '', end: '' },
            }),
        },
        {
            user: '每隔2小时检查一次 logs 目录有没有新的报错，有就追加写到 issue.md',
            assistant: JSON.stringify({
                name: '定时检查日志报错',
                prompt: '检查 logs 目录里有没有新增报错，有就追加写到 issue.md',
                workspace: '',
                frequency: { mode: 'interval', kind: 'once', time: '', weekdays: [], monthlyDay: '', month: '', day: '', onceAt: '', intervalHours: '2' },
                validity: { longTerm: true, start: '', end: '' },
            }),
        },
        {
            user: '明天上午9点，把 data.csv 里昨天的销售额汇总成一条摘要发到 reports/summary.md',
            assistant: JSON.stringify({
                name: '生成昨日销售摘要',
                prompt: '把 data.csv 里昨天的销售额汇总成一条摘要，写到 reports/summary.md',
                workspace: '',
                frequency: { mode: 'cycle', kind: 'once', time: '', weekdays: [], monthlyDay: '', month: '', day: '', onceAt: '2026-10-25T09:00', intervalHours: '' },
                validity: { longTerm: true, start: '', end: '' },
            }),
        },
    ]
}

/** few-shot 拼接成一段文本（插在 system 与 user 之间）。 */
export function buildAutomationFewShotText(): string {
    return buildAutomationFewShotExamples()
        .map(ex => `示例输入：\n${ex.user}\n示例输出：\n${ex.assistant}`)
        .join('\n\n')
}

/**
 * 组装一条可直接投递给 LLM 的翻译请求（system + few-shot + user）。
 * @param userInput - 用户输入的几句话。
 * @returns 消息列表（按 chat 约定顺序）。
 */
export function buildAutomationTranslateMessages(userInput: string): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
    const system = buildAutomationSystemPrompt()
    const fewShot = buildAutomationFewShotText()
    const user = userInput.trim()
    return [
        { role: 'system', content: system },
        { role: 'assistant', content: fewShot },
        { role: 'user', content: `请把下面这句话转成自动化配置：\n${user}` },
    ]
}
