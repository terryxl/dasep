/**
 * 团队工作区目录布局（2026-12-04）。
 *
 * 锁定的核心口径：**平台只给机制，不给任何行业清单**。
 * 用户明确质疑过「这是全行业平台，不只是软件行业」——上一版建议的
 * `src/ docs/ design/ qa/` 属于软件行业形态轴，律所/市场/制造全不适用，
 * 而且代码库里 `team-provision/contract.ts` 本就写着「适用于任何行业、没有岗位模板」、
 * `draft-generator.ts` 写着「不含行业词表、岗位库」。这些断言就是防再次回退。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  WORKSPACE_LAYOUT_FILE,
  WORKSPACE_SKELETON,
  isSafeDirName,
  renderWorkspaceLayoutHint,
  renderWorkspaceLayoutFile,
  scaffoldTeamWorkspace,
} from '../dasep-modules/dasep-employee/backend/dist/workspace-layout.js'

/** 软件行业形态轴目录 —— 平台默认值里出现任意一个都算破功。 */
const INDUSTRY_SHAPE_DIRS = ['src', 'docs', 'design', 'qa', 'assets', 'test', 'tests', 'code', 'api', 'web']

const skeletonNames = WORKSPACE_SKELETON.map((d) => d.name)

test('骨架是流程阶段轴，不含任何行业形态目录', () => {
  for (const name of skeletonNames) {
    assert.equal(INDUSTRY_SHAPE_DIRS.includes(name), false, `骨架目录 ${name} 带了行业语义`)
  }
  // 流程阶段轴：任何行业都有「收到材料 → 过程稿 → 定稿交付 → 归档」
  assert.deepEqual(skeletonNames, ['inbox', 'work', 'deliverables', 'archive'])
  for (const d of WORKSPACE_SKELETON) {
    assert.ok(d.purpose.trim() !== '', `${d.name} 必须有用途说明`)
    assert.equal(isSafeDirName(d.name), true)
  }
})

test('目录名安全判定：拒路径穿越、绝对路径、控制字符、超长', () => {
  assert.equal(isSafeDirName('inbox'), true)
  assert.equal(isSafeDirName('回归用例'), true)   // 中文合法（团队自生成可以用自己的业务词）
  assert.equal(isSafeDirName('2026-Q1'), true)
  for (const bad of ['', '..', '.', '../etc', 'a/b', '/abs', 'a\\b', 'a b', 'a\nb', 'x'.repeat(41), 123, null, undefined]) {
    assert.equal(isSafeDirName(bad), false, `${String(bad)} 不该通过`)
  }
})

test('提示词是软约束：明说「建议不强制 / 别拆工程 / 别搬旧文件」，并授权团队自建目录', () => {
  const hint = renderWorkspaceLayoutHint()
  assert.match(hint, /建议，不强制/)
  assert.match(hint, /不要为了归类把它拆散/)
  assert.match(hint, /不要去搬动已经存在的文件/)
  assert.match(hint, /WORKSPACE\.md/)
  assert.match(hint, /按本团队真实的业务词/)
  // 软约束段里也不许冒出行业形态目录清单
  for (const d of INDUSTRY_SHAPE_DIRS) {
    assert.equal(hint.includes(`${d}/`), false, `提示词里出现了行业目录 ${d}/`)
  }
  for (const name of skeletonNames) assert.match(hint, new RegExp(`${name}/`))
})

test('WORKSPACE.md 初稿只有骨架表 + 空白扩展区，不带任何行业示例目录', () => {
  const body = renderWorkspaceLayoutFile()
  assert.match(body, /# 本团队工作区目录约定/)
  assert.match(body, /本团队扩展目录/)
  assert.match(body, /暂无/)
  for (const name of skeletonNames) assert.ok(body.includes(`${name}/`))
  for (const d of INDUSTRY_SHAPE_DIRS) {
    // 「目录」这个词本身可能出现在说明里，只查 `| xxx/ |` 这种表格行
    assert.equal(new RegExp(`\\|\\s*${d}/\\s*\\|`).test(body), false, `初稿预置了行业目录 ${d}/`)
  }
})

test('scaffold 幂等：只建一次，重跑不覆盖真人/模型写过的 WORKSPACE.md', () => {
  const root = mkdtempSync(join(tmpdir(), 'dasep-ws-layout-'))
  try {
    const first = scaffoldTeamWorkspace(root)
    assert.deepEqual(first.created.slice().sort(), skeletonNames.slice().sort())
    assert.equal(first.layoutFileCreated, true)
    assert.deepEqual(first.failed, [])
    for (const name of skeletonNames) assert.equal(existsSync(join(root, name)), true)

    // 模拟真人按自己业务写了扩展说明
    const layoutPath = join(root, WORKSPACE_LAYOUT_FILE)
    writeFileSync(layoutPath, '# 我们律所的目录\n\n| 案卷/ | 在办案件材料 |\n', 'utf8')

    const second = scaffoldTeamWorkspace(root)
    assert.deepEqual(second.created, [])
    assert.equal(second.layoutFileCreated, false)
    assert.match(readFileSync(layoutPath, 'utf8'), /我们律所的目录/, '已存在的文件绝不能被覆盖')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('scaffold 空路径不抛错；已有同名目录但没 WORKSPACE.md 时只补文件', () => {
  assert.deepEqual(scaffoldTeamWorkspace(''), { created: [], layoutFileCreated: false, failed: [] })
  const root = mkdtempSync(join(tmpdir(), 'dasep-ws-layout-'))
  try {
    mkdirSync(join(root, 'inbox'))
    const r = scaffoldTeamWorkspace(root)
    assert.equal(r.created.includes('inbox'), false)
    assert.equal(r.layoutFileCreated, true)
    assert.equal(existsSync(join(root, WORKSPACE_LAYOUT_FILE)), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
