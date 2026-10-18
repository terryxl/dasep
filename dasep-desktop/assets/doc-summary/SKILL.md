---
name: doc-summary
description: 对 PDF / Word / Markdown 长文档做要点提炼、结论提取、风险提示，生成 300 字摘要，支持多文档批量摘要，并自动标注重点、引用原文段落。
triggers: [/summary]
allow_tools: [summarize_documents, extract_conclusions, extract_risks, quote_passage]
permission: read-only
risk: low
write_ops: false
output_format: 摘要（≤300 字）+ 要点列表 + 结论 + 风险 + 原文引用
disable-model-invocation: true

---

# 文档摘要 & 精读

对上传或引用的文档（PDF / Word / Markdown）执行：

1. 用 `summarize_documents` 提炼要点与生成 ≤300 字摘要；支持一次传入多份文档批量摘要。
2. 用 `extract_conclusions` 提取核心结论。
3. 用 `extract_risks` 标注文档中的风险点 / 需关注事项。
4. 需要回引时用 `quote_passage` 取原文段落，输出时标注对应引用位置。

约束：只读，不修改源文件；输出按 `output_format` 组织。工具经 dasep 办公 MCP 后端提供。
