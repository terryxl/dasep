---
name: doc-write
description: 起草、改写、精简、扩写、调整语气，统一企业文风；内置邮件、通知、工作汇报、说明函、方案初稿模板；含敏感词与合规检查。生成 Word 输出。
triggers: [/draft]
allow_tools: [draft_document, rewrite, polish, tone_apply, compliance_check]
permission: workspace-write
risk: medium
write_ops: true
output_format: 成稿（可导出 Word）+ 语气/合规检查结果
disable-model-invocation: true

---

# 文档写作 & 润色

根据用户意图执行写作任务：

1. `draft_document`：按内置模板（邮件 / 通知 / 工作汇报 / 说明函 / 方案初稿）起草。
2. `rewrite` / `polish`：改写、精简、扩写、调整语气；统一企业文风。
3. `tone_apply`：区分对内 / 对外语气。
4. `compliance_check`：敏感词与合规检查。

写文件约束：属于**写类技能**，产出成稿前必须经审批流程；输出走 dasep 办公 MCP 后端（word 引擎）。
