---
name: pdf-tool
description: PDF 工具箱：解析 OCR、拆分、合并、提取文字与表格、页面旋转、图片提取。禁止自动修改加密 PDF。生成/修改 PDF 文件。
triggers: [/pdf]
allow_tools: [pdf_parse_ocr, pdf_split, pdf_merge, pdf_extract_table, pdf_extract_text, pdf_page_rotate, pdf_extract_image]
permission: workspace-write
risk: medium
write_ops: true
output_format: 处理后的 PDF 文件 + 处理说明
disable-model-invocation: true

---

# PDF 工具箱

处理 PDF（解析 / 拆分 / 合并 / 提取 / 旋转）：

1. `pdf_parse_ocr`：扫描件 OCR 识别。
2. `pdf_split` / `pdf_merge`：拆分、合并多份 PDF。
3. `pdf_extract_text` / `pdf_extract_table`：提取文字与表格。
4. `pdf_page_rotate`：页面旋转；`pdf_extract_image`：提取图片。

安全约束：**禁止自动修改加密 PDF**；属于**写类技能**，拆分/合并等产生文件的操作前必须经审批。
后端走 dasep pdf 引擎。
