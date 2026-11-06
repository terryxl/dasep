/**
 * 顶层装配 compaction 三件套：全链合并守护（2026-11-06 方案 B）。
 *
 * 复刻 DSH `boot/app-boot/lib/index.js#applyEntryPatches` 的合并语义，
 * 把 vendor base / web-app overlay / dasep profile 三层依次应用，断言：
 *  1. base 里三条同名条目**存在**（vendor 升级若删掉/改名，这里立刻红）；
 *  2. web-app 的 `disabled: true` 被 profile 顶层覆盖解成 `false`；
 *  3. config 是设置页给的 5 参数口径，且没有按模型写死的 modelPolicies；
 *  4. 全程零 "entry not found" / "name mismatch" 告警（顶层覆盖真命中了）。
 *
 * 纯仓库内：profile 层用 buildCompactionOverrideRows() 现场生成，不依赖 ~/.dasep。
 * `!!js` 表达式预处理成普通字符串（js-yaml 5.x 无自定义 tag API），其值不影响本判据。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { buildCompactionOverrideRows, COMPACTION_MANAGED_IDS } from '../scripts/compaction-override.mjs'

const require = createRequire(import.meta.url)
const { load } = require('js-yaml')
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLE = join(ROOT, 'vendor', 'deepseek-harness', 'packages', 'bundle')

const readPatches = (p) => load(
  readFileSync(p, 'utf8').replace(/!!js[ \t]+([^\r\n]*)/g, (_m, expr) => JSON.stringify(`__JS__${expr.trim()}`)),
)

/** 逐字复刻 app-boot/lib/index.js:61-109。 */
function applyEntryPatches(data, patches, warn) {
  if (!patches?.length) return [...data]
  data = structuredClone(data)
  const entryMap = new Map()
  const buildMap = (entries) => {
    for (const entry of entries) {
      if (entry.id) entryMap.set(entry.id, entry)
      if (entry.group && Array.isArray(entry.config)) buildMap(entry.config)
    }
  }
  buildMap(data)
  for (const patch of patches) {
    const { id, insert, name, ...overrides } = patch
    if (insert) {
      if (id) {
        const target = entryMap.get(id)
        if (!target) { warn(`patch insert: entry not found ${id}`); continue }
        if (!target.group) { warn(`patch insert: not a group ${id}`); continue }
        if (!Array.isArray(target.config)) target.config = []
        target.config.push(...insert)
      } else data.push(...insert)
      buildMap(insert)
      continue
    }
    if (!id) { warn('patch: id required'); continue }
    const target = entryMap.get(id)
    if (!target) { warn(`patch: entry not found ${id}`); continue }
    if (name && name !== target.name) { warn(`patch: name mismatch ${id}`); continue }
    for (const [key, value] of Object.entries(overrides)) {
      if (key === 'id') continue
      target[key] = value
    }
  }
  return data
}

function findById(entries, id) {
  for (const e of entries) {
    if (e.id === id) return e
    if (e.group && Array.isArray(e.config)) {
      const hit = findById(e.config, id)
      if (hit) return hit
    }
  }
  return null
}

/** withWebApp=false 覆盖「profile 未启用 web-app bundle」的另一种装配链。 */
function assemble(withWebApp) {
  const layers = [
    readPatches(join(BUNDLE, 'base', 'cordis.patch.yml')),
    ...(withWebApp ? [readPatches(join(BUNDLE, 'web-app', 'cordis.patch.yml'))] : []),
    load(buildCompactionOverrideRows()),
  ]
  const warns = []
  let data = []
  for (const patches of layers) data = applyEntryPatches(data, patches, (m) => warns.push(m))
  return { data, warns }
}

for (const withWebApp of [true, false]) {
  const label = withWebApp ? 'base → web-app → profile' : 'base → profile'

  test(`${label}：三件套存在且已解除 disabled`, () => {
    const { data } = assemble(withWebApp)
    for (const id of COMPACTION_MANAGED_IDS) {
      const entry = findById(data, id)
      assert.notEqual(entry, null, `base 里应存在 ${id}`)
      assert.equal(entry.disabled, false, `${id} 应被顶层覆盖启用`)
    }
  })

  test(`${label}：config 是 5 参数口径，无写死 modelPolicies`, () => {
    const { data } = assemble(withWebApp)
    const cfg = findById(data, 'compaction-basic').config
    assert.equal(cfg.thresholdRatio, 0.8)
    assert.equal(cfg.retainRatio, 0.16)
    assert.equal(cfg.headroomTokens, 2048)
    assert.equal(cfg.maxTokens, 4096)
    assert.equal(cfg.modelPolicies, undefined)
    assert.equal(findById(data, 'tool-result-pruner').config.thresholdChars, 8192)
  })

  test(`${label}：顶层覆盖全部命中，零未命中告警`, () => {
    const { warns } = assemble(withWebApp)
    const relevant = warns.filter((w) => COMPACTION_MANAGED_IDS.some((id) => w.includes(id)))
    assert.deepEqual(relevant, [])
  })
}

test('web-app overlay 确实把三件套 disabled（守护这次修复的前提）', () => {
  const patches = readPatches(join(BUNDLE, 'web-app', 'cordis.patch.yml'))
  for (const id of COMPACTION_MANAGED_IDS) {
    const row = patches.find((p) => p.id === id && !p.insert)
    assert.equal(row?.disabled, true, `${id} 在 web-app overlay 里应被禁用`)
  }
})
