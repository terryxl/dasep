/**
 * 装配口径测试：openapi-forge 对外是 **11 个工具一起上，或一个都不上**。
 *
 * 背景：连接器四件套（deploy / credential / list / remove）曾与契约生产 6 件分开注册（2026-11-18 起生产端 7 件，含 openapi_import_contract），
 * 结果宿主只接一半 —— 模型跑完五步走到「部署」发现工具不存在，前面全白做。
 * 这两条用例分别守「齐全时全上」和「残缺时全不上」。
 *
 * 跑法：`node --test tests/openapi-forge-assembly.test.ts`
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { forgeAllTools, forgeTools } from '../src/openapi-forge/index.ts'
import { forgeConnectorTools } from '../src/openapi-forge/connector.ts'
import { validateForgeToolSet } from '../src/openapi-forge/register.ts'
import type { ForgeToolDefinition } from '../src/openapi-forge/types.ts'

/**
 * SKILL.md 里真实声明的 allow_tools（**直接读文件**，不复制一份常量）。
 *
 * 为什么改成读文件：这张表是宿主 light 工具档的豁免集唯一来源，手抄一份常量会让
 * 「改了 SKILL.md 但测试仍绿」——2026-11-19 加 `pwsh` 时就是这么暴露的。
 */
const SKILL_MD = new URL('../../skills/openapi-forge/SKILL.md', import.meta.url)
const SKILL_ALLOW_TOOLS = (() => {
  const raw = readFileSync(SKILL_MD, 'utf8')
  const m = /^allow_tools\s*:\s*\[([^\]]*)\]/m.exec(raw)
  return (m?.[1] ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '')
})()

test('forgeAllTools = 7 生产工具 + 4 连接器工具，且与 SKILL.md 的 allow_tools 完全一致', () => {
  const all = forgeAllTools()
  assert.equal(forgeTools().length, 7)
  assert.equal(forgeConnectorTools().length, 4)
  assert.equal(all.length, 11)
  // SKILL.md 的 allow_tools 除本模块 11 个工具外，还刻意带上 **宿主工具** `pwsh`
  // （2026-11-19：light 工具档会把 pwsh 当「非核心」摘掉，模型只能 read+write 手工搬 2871 行 draft，
  //  最后 94 秒零帧被静默看门狗掐断）。宿主工具不属于本模块装配范围，比较时排除。
  const skillForgeTools = SKILL_ALLOW_TOOLS.filter((n) => n.startsWith('openapi_'))
  assert.deepEqual([...all.map((t) => t.name)].sort(), [...skillForgeTools].sort())
  assert.ok(SKILL_ALLOW_TOOLS.includes('pwsh'), 'SKILL.md 必须声明 pwsh，否则 light 档会摘掉它')
  assert.equal(new Set(all.map((t) => t.name)).size, 11, '工具名必须全局唯一')
})

test('校验器：齐全的工具集没有问题', () => {
  assert.deepEqual(validateForgeToolSet(forgeAllTools()), [])
})

test('校验器：缺任一类工具 → 报问题（调用方据此一个都不注册）', () => {
  // 只给契约生产 7 件，正是修复前「只挂生产工具」的形态
  const onlyProd = validateForgeToolSet(forgeTools())
  assert.equal(onlyProd.length, 1)
  assert.match(onlyProd[0] ?? '', /工具数 7 ≠ 11/)

  // 只给连接器 4 件
  const onlyFour = validateForgeToolSet(forgeConnectorTools())
  assert.deepEqual(onlyFour, ['工具数 4 ≠ 11'])
})

test('校验器：重名 / 缺 execute / 缺 parameters 都能拦住', () => {
  const base = forgeAllTools()
  const dup: ForgeToolDefinition[] = [...base.slice(0, 10), base[0] as ForgeToolDefinition]
  assert.ok(validateForgeToolSet(dup).some((p) => p.includes('重名')))

  const noExec: ForgeToolDefinition[] = [
    ...base.slice(0, 10),
    { ...(base[10] as ForgeToolDefinition), execute: undefined as unknown as ForgeToolDefinition['execute'] },
  ]
  assert.ok(validateForgeToolSet(noExec).some((p) => p.includes('缺 execute')))

  const noParams: ForgeToolDefinition[] = [
    ...base.slice(0, 10),
    { ...(base[10] as ForgeToolDefinition), parameters: undefined as unknown as ForgeToolDefinition['parameters'] },
  ]
  assert.ok(validateForgeToolSet(noParams).some((p) => p.includes('缺 parameters')))
})

