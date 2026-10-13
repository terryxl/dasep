#!/usr/bin/env node
/**
 * 渲染器：dasep-desktop/data/permission-user-prompts.json → .md
 * 用法：node scripts/gen-user-perm-prompts.mjs
 * 输出：dasep-desktop/data/permission-user-prompts.md
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const _dirname = dirname(fileURLToPath(import.meta.url))
const root = join(_dirname, '..')
const jsonPath = join(root, 'dasep-desktop', 'data', 'permission-user-prompts.json')
const mdPath = join(root, 'dasep-desktop', 'data', 'permission-user-prompts.md')

const corpus = JSON.parse(readFileSync(jsonPath, 'utf8'))

const modeOrder = ['read-only', 'workspace-write', 'danger-full-access']
const decisionEmoji = {
  allow: '✅',
  ask: '🟡',
  deny: '🟥',
  sandbox: '🟡🔒',
}
const decisionText = {
  allow: '直接放行',
  ask: '弹出授权条',
  deny: '硬拦，不询问',
  sandbox: '围栏先拦，模型带上 sandbox_permissions + justification 提权后走“仅本次允许”',
}

function groupCells(cells) {
  const map = new Map()
  for (const cell of cells) {
    if (!map.has(cell.categoryName)) map.set(cell.categoryName, new Map())
    map.get(cell.categoryName).set(cell.mode, cell)
  }
  return map
}

const grouped = groupCells(corpus.cells)

let md = `# 权限矩阵 8.3 用户输入提示词语料\n\n`
md += `> 用途：把这些句子直接复制到 DASEP 聊天窗口，测试当前档下各操作是被「放行 / 弹授权条 / 硬拦」。\n`
md += `> 机读真源：\`permission-user-prompts.json\`（同一目录）。改 JSON 后运行 \`node scripts/gen-user-perm-prompts.mjs\` 可重新生成本文件。\n\n`
md += `---\n\n`

md += `## 图例\n\n`
for (const [key, text] of Object.entries(corpus.legend)) {
  md += `- ${decisionEmoji[key] ?? '•'} \`${key}\`：${text}\n`
}

md += `\n---\n\n`

md += `## 一、逐档综合提示词\n\n`
for (const mode of modeOrder) {
  md += `### ${corpus.modes[mode]}（${mode}）\n\n`
  md += `${corpus.modePrompts[mode].map((p, i) => `${i + 1}. ${p}`).join('\n')}\n\n`
}

md += `## 二、按矩阵格子分类的测试提示词\n\n`
for (const [categoryName, modeMap] of grouped) {
  md += `### ${categoryName}\n\n`
  const note = modeMap.values().next().value.note
  if (note) md += `> ${note}\n\n`
  md += `| 档位 | 预期 | 提示词 |\n|---|---|---|\n`
  for (const mode of modeOrder) {
    const cell = modeMap.get(mode)
    if (!cell) continue
    const d = cell.decision
    for (const p of cell.prompts) {
      md += `| ${corpus.modes[mode]} | ${decisionEmoji[d]} | ${p} |\n`
    }
  }
  md += `\n`
}

md += `## 三、合并多个测试点的复合提示词\n\n`
md += `这类提示词一句话覆盖多个格子，适合快速验收「一次回复里的弹窗数量、弹窗顺序、授权记忆」。\n\n`
for (const s of corpus.mergedScenarios) {
  md += `### ${s.title}\n\n`
  md += `**提示词**：\n> ${s.prompt}\n\n`
  md += `| 档位 | 预期 |\n|---|---|\n`
  for (const mode of modeOrder) {
    md += `| ${corpus.modes[mode]} | ${s.expectations[mode] ?? '—'} |\n`
  }
  md += `\n`
}

md += `## 四、验收要点速查\n\n`
md += `1. **只读档**：读类 / \`web_search\` 放行；写 / 命令 / \`web_fetch\` / 插件 / 委派全硬拦。**不应出现任何授权弹条**。\n`
md += `2. **工作空间写入档**：区内写、构建命令、只读命令放行；危险命令、联网命令、保护路径、\`web_fetch\`、装插件弹授权条；区外写走「围栏拒绝 → 提权 → 仅本次允许」。\n`
md += `3. **完全访问档**：除保护路径外全部放行。\n`
md += `4. **授权记忆**：同一次回复里，同一格子（如 \`web_fetch\`）第一次点「本回合允许」后，第二次 \`web_fetch\` 不再弹条；用户发新消息后重置。\n`
md += `5. **按钮文案**：策略询问显示「本回合允许」；围栏提权显示「仅本次允许」。\n`

writeFileSync(mdPath, md, 'utf8')
console.log(`Rendered ${corpus.cells.length} cells + ${corpus.mergedScenarios.length} scenarios → ${mdPath}`)
