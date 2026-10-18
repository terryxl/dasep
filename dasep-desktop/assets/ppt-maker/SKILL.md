---
name: ppt-maker
description: 根据文档 / 大纲生成 PPT 大纲、每页要点、备注；提炼现有 PPT 核心观点；可对接企业 PPT 母版模板。生成/修改 .pptx 文件。
triggers: [/ppt]
allow_tools: [ppt_outline, ppt_slides, ppt_notes, extract_ppt_points]
permission: workspace-write
risk: medium
write_ops: true
output_format: PPT 文件 + 每页要点 / 备注
disable-model-invocation: true

---

# PPT 生成与提炼

生成或提炼 PPT：

1. `ppt_outline`：根据文档 / 大纲生成 PPT 大纲。
2. `ppt_slides`：生成每页要点；`ppt_notes`：生成备注。
3. `extract_ppt_points`：提炼现有 PPT 核心观点。
4. 可对接企业 PPT 母版模板。

写文件约束：属于**写类技能**，生成文件前必须经审批流程；后端走 dasep ppt 引擎
（可复用 DSH skill-office 资产作参考，LibreOffice Kit 作可选渲染引擎）。
