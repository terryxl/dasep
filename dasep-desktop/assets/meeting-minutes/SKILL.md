---
name: meeting-minutes
description: 音频 / 转写文本 → 结构化纪要：核心结论、待办事项、责任人、截止时间；生成会后邮件草稿。
triggers: [/minutes]
allow_tools: [transcribe_audio, minutes_structure, email_draft]
permission: read-only
risk: low
write_ops: false
output_format: 结构化纪要（结论 / 待办 / 责任人 / 截止时间）+ 邮件草稿
disable-model-invocation: true

---

# 会议纪要智能提取

处理录音或转写文本：

1. `transcribe_audio`：音频转写为文本。
2. `minutes_structure`：结构化为核心结论、待办事项、责任人、截止时间。
3. `email_draft`：生成会后邮件草稿。

约束：只读技能；音频转写走 byted-mediakit-audio，结构化走 dasep 办公 MCP 后端。不修改源文件。
