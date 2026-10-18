---
name: docx
description: Word 文档处理：新建、读取、批量替换、填充模板、生成目录、修订对比、导出文档；支持企业模板套用。生成/修改 .docx 文件。
triggers: [/docx]
allow_tools: [word_create, word_read, word_batch_replace, word_template_fill, word_toc_generate, word_revision_compare, word_export]
permission: workspace-write
risk: medium
write_ops: true
output_format: 处理后的 Word 文件 + 处理说明
disable-model-invocation: true

---

# Word 文档处理

处理 Word 文档（新建 / 读取 / 修改 / 导出）：

1. `word_read`：读取 Word 内容。
2. `word_create`：新建 Word；`word_template_fill`：填充企业制式模板。
3. `word_batch_replace`：批量替换文本；`word_toc_generate`：生成目录。
4. `word_revision_compare`：多版本对比，标出增删改点。
5. `word_export`：导出 / 合并文档。

写文件约束：属于**写类技能**，生成或修改文件前必须经审批流程；后端走 dasep word 引擎
（复用 DSH skill-office 资产作参考，LibreOffice Kit 作可选渲染引擎）。
