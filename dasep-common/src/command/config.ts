/**
 * dasep 内置命令定义（代码配置，**不进 app.json**）。
 *
 * 命令是程序能力不是用户配置：新增命令在这里登记一条
 * {@link CommandDescriptor} 即可被 `ctx.dasepCommands` 消费，
 * 适配层（DSH inputTriggers / 自研 UI）自动带上。
 */

import type { CommandDescriptor, CommandGroupId } from './command.types.ts'

/** dasep 内置命令组（适配层置顶展示，后续命令默认落本组）。 */
export const DASEP_GROUP: CommandGroupId = 'DASEP'

// —— 偏好命令的共享标识：命令 / 注入源 / 提示词段复用同一语义词，避免多处硬编码 ——
/** 偏好命令名：聊天触发 `/preference`；同时是偏好注入源（input-gate preferenceProvider）的 id。 */
export const PREFERENCE_COMMAND_NAME = 'preference'
/** 偏好插件 id：命令溯源标签（dasep-preference 插件已移除，仅作语义标识）。 */
export const PREFERENCE_PLUGIN_ID = 'dasep-preference'
/** 偏好系统提示词段名（DSH section，`dasep:` 前缀）。由命令名派生，语义词只定义一次。 */
export const PREFERENCE_SECTION_NAME = `dasep:${PREFERENCE_COMMAND_NAME}`

/** 9 个基础办公技能包的命令注册来源插件 id（与 skill-pack provider 同源）。 */
export const SKILL_PACK_PLUGIN_ID = 'dasep-skill-pack'

/**
 * 一条「技能斜杠命令」的构造器。
 *
 * 技能命令统一 `intercept` 模式：命令 + 参数 → 插入并执行大模型，模型据返回的
 * 指令调用对应技能（`skill` 工具，name = skillId）。命令名必须匹配各 SKILL.md 的
 * `triggers`（DSH 技能 name 硬校验 `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`，命令名取英文触发）。
 */
function skillCommand(skillId: string, name: string, label: string, description: string, placeholder: string, hint: string): CommandDescriptor {
    return {
        name,
        group: DASEP_GROUP,
        pluginId: SKILL_PACK_PLUGIN_ID,
        label,
        description,
        placeholder,
        hint,
        mode: 'intercept',
        execute: (_c, args) => ({
            ok: true,
            message: `请调用技能「${skillId}」执行任务${args.trim() === '' ? '' : `：${args.trim()}`}`,
            data: { skill: skillId, args: args.trim() },
        }),
    }
}

/** 内置命令清单（宿主装配时逐条注册）。 */
export const BUILTIN_COMMANDS: readonly CommandDescriptor[] = [
    {
        name: PREFERENCE_COMMAND_NAME,
        group: DASEP_GROUP,
        pluginId: PREFERENCE_PLUGIN_ID,
        label: '个人偏好',
        description: '把一段文本追加为个人偏好，之后的对话都会带上（例：/preference 以后用中文回答）',
        placeholder: '<文本>',
        hint: '追加一条个人偏好',
        // 命令模式只有两种（见 command.types.ts 的 CommandMode），决定命令发出后**是否触发模型**：
        //  - intercept：命令 + 用户问题 → **插入并执行大模型**（触发模型）；
        //  - action（本命令）：纯配置 / 快捷执行，**不触发模型**——命令把参数落到本机
        //    （如把文本追加进 PREFERENCE.md），返回文本走统一通道展示，命令完成即结束。
        mode: 'action',
        execute: async (c, args) => {
            const line = args.trim()
            if (line === '') {
                return { ok: false, message: '用法：/preference <文本>（把文本追加为个人偏好）' }
            }
            const store = c.ctx.dasepPreference
            if (store === undefined) {
                return { ok: false, message: '偏好存储未装配（偏好系统未启用）' }
            }
            try {
                await store.add(line)
                return { ok: true, message: `已添加偏好：${line}`, data: { line } }
            } catch (err) {
                return { ok: false, message: err instanceof Error ? err.message : String(err) }
            }
        },
    },

    // —— 基础办公技能包：9 个技能斜杠命令（intercept → 触发模型激活技能）——
    skillCommand('doc-summary', 'summary', '文档摘要', '对 PDF / Word / Markdown 文档提炼要点、结论、风险并生成摘要',
        '<文档路径>', '文档摘要 & 精读'),
    skillCommand('doc-write', 'draft', '文档写作', '起草 / 改写 / 润色 / 调语气，统一企业文风',
        '<主题>', '文档写作 & 润色'),
    skillCommand('docx', 'docx', 'Word 处理', '新建 / 读取 / 批量替换 / 模板填充 / 目录 / 修订对比 / 导出 Word 文档',
        '<操作>', 'Word 文档处理'),
    skillCommand('pdf-tool', 'pdf', 'PDF 工具箱', 'PDF 拆分 / 合并 / 抽文本表格 / 旋转 / 抽图 / OCR',
        '<操作>', 'PDF 工具箱'),
    skillCommand('xlsx-analyze', 'table', '表格分析', '读取 / 查询 / 清洗 / 公式 / 图表描述 / 多表合并 Excel / CSV',
        '<表格路径>', 'Excel / 表格分析'),
    skillCommand('ppt-maker', 'ppt', 'PPT 生成', '按大纲生成 PPT、提炼现有 PPT 核心观点、生成备注',
        '<大纲>', 'PPT 生成与提炼'),
    skillCommand('meeting-minutes', 'minutes', '会议纪要', '音频转写 → 结构化纪要：结论、待办、责任人、截止时间',
        '<录音或转写>', '会议纪要智能提取'),
    skillCommand('kb-qa', 'kb', '知识库问答', '检索企业私有知识库，答案带原文引用，按权限过滤',
        '<问题>', '企业知识库问答'),
    skillCommand('office-translate', 'translate', '多语言翻译', '中英互译、整文档批量翻译、保留表格结构',
        '<文本或文档>', '多语言翻译'),
]
