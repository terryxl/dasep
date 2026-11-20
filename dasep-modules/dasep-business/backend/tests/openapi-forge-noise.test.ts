/**
 * 语料去噪（`openapi-forge/corpus.ts#NOISE_RULES`）回归。
 *
 * 现场（2026-11-19 用户实报）：语料里塞满 `__nextjs_original-stack-frames` 这类前端框架
 * 自用通道，`kept` 被噪声挤压、覆盖率跟着失真。以前只有当 URL 带 `.js` 扩展名时才命中
 * static，带查询串的 `__nextjs…` 反而漏了下来 —— 所以补一个 `framework` 类。
 *
 * 这里守两件事：
 *   1. framework 流量被判噪声、单独计数（不再混进 kept）；
 *   2. 业务接口（`/api/archive/company/getlist`）一条都不能被误判。
 *
 * 跑法：`node --test tests/openapi-forge-noise.test.ts`
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { summarizeCorpus } from '../src/openapi-forge/corpus.ts'

function corpusWith(rows: readonly Record<string, unknown>[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-noise-'))
  writeFileSync(join(dir, 'exchanges.ndjson'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8')
  writeFileSync(join(dir, 'pages.ndjson'), '', 'utf8')
  return dir
}

test('Next.js dev overlay / HMR 计入 framework，不挤占 kept', async () => {
  const dir = corpusWith([
    { method: 'GET', url: '/api/archive/company/getlist', responseBody: { data: { items: [{ id: '1' }] } } },
    { method: 'POST', url: '/_next/__nextjs_original-stack-frames?__nextjs_original-stack-frames=true', requestBody: { frames: [] } },
    { method: 'GET', url: '/_next/webpack-hmr?page=/archive/company', responseBody: {} },
    { method: 'GET', url: '/api/archive/plant/getlist', responseBody: { data: { items: [{ id: '2' }] } } },
  ])
  try {
    const stats = await summarizeCorpus({ corpusDir: dir })
    assert.equal(stats.ok, true)
    assert.equal(stats.requests, 4)
    assert.equal(stats.kept, 2, '两条业务接口必须留下')
    assert.equal(stats.dropped.framework, 2, '框架自用通道单列计数')
    assert.equal(stats.dropped.static, 0, '不该再走 static 口径')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('业务接口的查询词里出现同类字样不能误杀（判定只看路径，不看查询串）', async () => {
  const dir = corpusWith([
    { method: 'GET', url: '/api/archive/company/getlist?keyword=hot-update-remark', responseBody: { data: { items: [{ id: '1' }] } } },
  ])
  try {
    const stats = await summarizeCorpus({ corpusDir: dir })
    assert.equal(stats.ok, true)
    assert.equal(stats.kept, 1, '带 hot-update 字样的业务查询必须留下')
    assert.equal(stats.dropped.framework, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
