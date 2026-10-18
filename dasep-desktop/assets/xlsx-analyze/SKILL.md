---
name: xlsx-analyze
description: 读取 CSV / Excel，用自然语言查询数据、清洗异常值、生成公式、输出图表描述、多表合并对比。沙箱只读，不修改原始文件。
triggers: [/table]
allow_tools: [sheet_read, sheet_query, sheet_clean, sheet_formula, sheet_chart_desc, sheet_merge_compare]
permission: read-only
risk: low
write_ops: false
output_format: 查询结果 / 清洗建议 / 公式 / 图表描述 / 对比结论
disable-model-invocation: true

---

# Excel / 表格分析

对 CSV / Excel 做只读分析：

1. `sheet_read`：读取表格数据。
2. `sheet_query`：自然语言查询（如「统计这个表销售额」）。
3. `sheet_clean`：识别并建议清洗异常值。
4. `sheet_formula`：生成公式；`sheet_chart_desc`：输出图表描述。
5. `sheet_merge_compare`：多表合并对比。

约束：**沙箱只读，不修改原始文件**；只读技能，不触发审批。后端走 dasep sheet 能力。
