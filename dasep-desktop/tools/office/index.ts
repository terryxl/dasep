/**
 * tools/office 聚合出口：9 个基础办公技能的全部工具定义。
 *
 * 由 `dasep-desktop/host/dasep-office-tools.ts` 读取并注册进 DSH `ctx.tools`。
 * 工具名与各技能 SKILL.md 的 `allow_tools` 一一对应，供 skill-guard 运行时过滤消费。
 */
import { tools as summaryTools } from './summary.ts'
import { tools as writeTools } from './write.ts'
import { tools as docxTools } from './docx.ts'
import { tools as pdfTools } from './pdf.ts'
import { tools as xlsxTools } from './xlsx.ts'
import { tools as pptTools } from './ppt.ts'
import { tools as minutesTools } from './minutes.ts'
import { tools as kbTools } from './kb.ts'
import { tools as translateTools } from './translate.ts'
import type { OfficeToolDefinition } from './types.ts'

/** 9 个技能的全部工具（按技能分组拼接，顺序稳定）。 */
export function officeTools(): OfficeToolDefinition[] {
  return [
    ...summaryTools,
    ...writeTools,
    ...docxTools,
    ...pdfTools,
    ...xlsxTools,
    ...pptTools,
    ...minutesTools,
    ...kbTools,
    ...translateTools,
  ]
}

/** 各技能工具分组（供前端菜单 / 审计按技能列出）。 */
export const officeToolGroups: Record<string, OfficeToolDefinition[]> = {
  'doc-summary': summaryTools,
  'doc-write': writeTools,
  docx: docxTools,
  'pdf-tool': pdfTools,
  'xlsx-analyze': xlsxTools,
  'ppt-maker': pptTools,
  'meeting-minutes': minutesTools,
  'kb-qa': kbTools,
  'office-translate': translateTools,
}

export type { OfficeToolDefinition } from './types.ts'
