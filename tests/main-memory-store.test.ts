/**
 * MAIN.md 蒸馏段治理的存储层契约（P1-4 记忆管理）。
 *
 * 守两件容易静默坏掉的事：
 *   1) **一行一条**：蒸馏段是无序列表，条目正文里带换行会被解析成两条 / 冲掉下一条。
 *      人从设置页粘贴一段带换行的文字就会中招，而且不报错——只是记忆悄悄变样。
 *   2) **人改优先**：治理后必须落锁，蒸馏看锁跳整段替换；解锁后才能恢复。
 *      锁文件是 MAIN.md 的**相邻独立文件**，误写进正文会被整段替换连带冲掉。
 *
 * 跑法：`node --test tests/main-memory-store.test.ts`（用 configureRoots 隔离到临时目录，不碰真实 ~/.dasep）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureRoots } from '@dasep-ai/common'
import {
  mainMdPath,
  mainLockPath,
  readMainMd,
  parseDistillEntries,
  appendDistillEntry,
  normalizeEntryText,
  writeDistillNotesAtomic,
  markLocked,
  readLock,
  isMainDistillLocked,
  unlockMainDistill,
  clearDistillSection,
  DISTILL_HEADING,
} from '../dasep-desktop/host/main-memory-store.ts'

/** 每个用例一个隔离数据根（getDbRoot 落到 <tmp>/storage）。 */
function isolatedRoot(): void {
  const root = mkdtempSync(join(tmpdir(), 'dasep-main-memory-'))
  configureRoots({ dataRoot: root })
  // configureRoots 只改根不建目录；直接写 MAIN.md 的用例需要 storage 已存在。
  mkdirSync(join(root, 'storage'), { recursive: true })
}

test('normalizeEntryText：换行 / 连续空白折叠成单空格', () => {
  assert.equal(normalizeEntryText('  a\n\nb\t\tc  '), 'a b c')
  assert.equal(normalizeEntryText('\n\n'), '')
})

test('appendDistillEntry：空文件建段，多次追加一行一条', () => {
  isolatedRoot()
  const first = appendDistillEntry('用户偏好表格回复')
  assert.deepEqual(first, ['用户偏好表格回复'])
  assert.match(readMainMd(), new RegExp(DISTILL_HEADING))

  const second = appendDistillEntry('项目根固定 E:\\Project\\dasep')
  assert.equal(second.length, 2)

  // 带换行的正文必须折叠（否则会被解析成两条）
  appendDistillEntry('跨行\n文本')
  const entries = parseDistillEntries(readMainMd())
  assert.equal(entries.length, 3)
  assert.equal(entries[2], '跨行 文本')
})

test('appendDistillEntry：既有其它段不被破坏', () => {
  isolatedRoot()
  writeDistillNotesAtomic('- 旧条目')
  const md = readMainMd() + '\n## 其它段\n\n别动我\n'
  // 直接整份覆盖，模拟「人手工在 MAIN.md 里写了别的段」
  writeFileSync(mainMdPath(), md, 'utf8')

  appendDistillEntry('新条目')
  const next = readMainMd()
  assert.match(next, /## 其它段\n\n别动我/)
  assert.deepEqual(parseDistillEntries(next), ['旧条目', '新条目'])
})

test('人工锁：治理即锁、解锁即恢复；锁文件与 md 分离', () => {
  isolatedRoot()
  appendDistillEntry('一条')
  assert.equal(isMainDistillLocked(), false, '未治理过不该是锁定态')

  markLocked('add', ['一条'])
  assert.equal(isMainDistillLocked(), true)
  assert.equal(readLock().op, 'add')
  assert.deepEqual(readLock().manual, ['一条'])
  assert.ok(existsSync(mainLockPath()), '锁落在相邻独立文件')
  assert.ok(!readFileSync(mainMdPath(), 'utf8').includes('locked'), '锁内容绝不能写进 md 正文')

  unlockMainDistill()
  assert.equal(isMainDistillLocked(), false)
  assert.ok(!existsSync(mainLockPath()))
})

test('clearDistillSection：只清蒸馏段，保留其它段', () => {
  isolatedRoot()
  writeFileSync(mainMdPath(), `# 主程序记忆\n\n${DISTILL_HEADING}\n\n- a\n- b\n\n## 其它段\n\n留着\n`, 'utf8')

  clearDistillSection()
  const next = readMainMd()
  assert.deepEqual(parseDistillEntries(next), [])
  assert.match(next, /## 其它段\n\n留着/)
})
