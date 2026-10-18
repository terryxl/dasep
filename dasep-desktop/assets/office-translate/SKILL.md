---
name: office-translate
description: 文档 / 段落中英互译，支持企业术语库对齐；整文档批量翻译，保留表格结构。
triggers: [/translate]
allow_tools: [translate_doc, batch_translate, term_align, preserve_table]
permission: read-only
risk: low
write_ops: false
output_format: 译文（保留表格结构）+ 术语对齐说明
disable-model-invocation: true

---

# 多语言翻译

中英互译文档 / 段落：

1. `translate_doc`：文档 / 段落翻译。
2. `batch_translate`：整文档批量翻译，保留表格结构。
3. `term_align`：对齐企业术语库，统一术语。
4. `preserve_table`：保留表格结构。

约束：只读技能；后端走 dasep LLM 翻译 + doc-engine（保留表格结构）。不修改源文件。
