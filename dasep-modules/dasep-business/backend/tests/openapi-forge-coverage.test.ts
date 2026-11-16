/**
 * 覆盖报告口径测试（`openapi-forge/coverage.ts`）。
 *
 * 守的是这次修掉的一处**技能硬伤**：没有语料时，旧实现一律返回
 * `ok:false + "语料不存在"`，导致 native 来源（规范自带、本来就没有录制）
 * 永远拿不到覆盖报告 —— 与 SKILL.md「第 5 步必须跑、不跑不交付」自相矛盾。
 *
 * 现在的口径：
 *   - `evidence=native` → 照实出报告（`mode:"native"`、ratio 不冒充覆盖率、缺口记「实现可用性未验证」）；
 *   - 其余（har）→ 仍然 `ok:false`，因为录制路径下没语料就是真缺数据。
 *
 * 跑法：`node --test tests/openapi-forge-coverage.test.ts`
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildCoverageReport } from '../src/openapi-forge/coverage.ts'

function tempSystemDir(): string {
  return mkdtempSync(join(tmpdir(), 'forge-cov-'))
}

test('native 且无语料：出报告而不是报错', async () => {
  const dir = tempSystemDir()
  try {
    const report = await buildCoverageReport({
      systemId: 'demo-native',
      corpusDir: join(dir, 'corpus'),
      endpointCount: 43,
      evidence: 'native',
    })
    assert.equal(report.ok, true)
    assert.equal(report.mode, 'native')
    assert.equal(report.endpoints, 43)
    assert.equal(report.gaps.length, 1)
    // ratio=0 在 native 口径下表示「不可测」，报告要自带这句话，交付时不能读成零覆盖
    assert.ok(report.notes?.some((n) => n.includes('不可测')))
    assert.ok(existsSync(join(dir, 'coverage.json')))
    assert.ok(existsSync(join(dir, 'coverage-report.md')))
    const md = readFileSync(join(dir, 'coverage-report.md'), 'utf8')
    assert.match(md, /native 口径/)
    assert.match(md, /不适用/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('har 且无语料：仍然是失败，并把原因说清', async () => {
  const dir = tempSystemDir()
  try {
    const report = await buildCoverageReport({
      systemId: 'demo-har',
      corpusDir: join(dir, 'corpus'),
      endpointCount: 10,
      evidence: 'har',
    })
    assert.equal(report.ok, false)
    assert.equal(report.ratio, 0)
    assert.match(report.error ?? '', /语料不存在/)
    assert.match(report.error ?? '', /har/)
    assert.equal(existsSync(join(dir, 'coverage-report.md')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('有语料时：缺口按「访问过但零请求」算', async () => {
  const dir = tempSystemDir()
  const corpus = join(dir, 'corpus')
  try {
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(corpus, { recursive: true })
    writeFileSync(
      join(corpus, 'pages.ndjson'),
      [
        JSON.stringify({ url: 'http://x/a', ts: 1 }),
        JSON.stringify({ url: 'http://x/b', ts: 2 }),
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(corpus, 'exchanges.ndjson'),
      [JSON.stringify({ url: 'http://x/api/a', method: 'GET', ts: 1, page: 'http://x/a' })].join('\n') + '\n',
      'utf8',
    )
    const report = await buildCoverageReport({
      systemId: 'demo-corpus',
      corpusDir: corpus,
      endpointCount: 1,
      evidence: 'har',
    })
    assert.equal(report.ok, true)
    assert.equal(report.mode, 'corpus')
    assert.equal(report.visitedPages, 2)
    assert.deepEqual(
      report.gaps.map((g) => g.page),
      ['/b'],
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
