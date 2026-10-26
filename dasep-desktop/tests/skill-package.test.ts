/**
 * 技能安装包解析层单测：frontmatter 校验 / 名称规则 / zip 安全解压 / 布局定位 / 内容 hash。
 * 覆盖 P0 安装链路的纯函数面（zip 穿越 / bomb / 反斜杠 / 缺技能文件 / 坏 frontmatter）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import JSZip from 'jszip'
import {
  parseFrontmatter,
  isValidSkillName,
  sha256Hex,
  extractZipEntries,
  locateSkillLayout,
  flatSkillName,
  relativeToLayoutRoot,
  safeZipPath,
  ensureModelNotInvocable,
  SkillPackageError,
  type ZipEntry,
} from '../src/lib/skill-package.ts'

/** 构造内存 zip Buffer（jszip 写回）。 */
async function makeZip(files: Record<string, string | Buffer>): Promise<Buffer> {
  const zip = new JSZip()
  for (const [path, data] of Object.entries(files)) zip.file(path, data)
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }))
}

// ---------------------------------------------------------------------------
// frontmatter
// ---------------------------------------------------------------------------

test('frontmatter：合法技能（name/description/whenToUse）', () => {
  const parsed = parseFrontmatter('---\nname: doc-summary\ndescription: 汇总文档\nwhenToUse: 摘要时\n---\n正文')
  assert.ok(parsed)
  assert.equal(parsed?.data.name, 'doc-summary')
  assert.equal(parsed?.data.description, '汇总文档')
  assert.equal(parsed?.body, '正文')
})

test('frontmatter：无 frontmatter → undefined', () => {
  assert.equal(parseFrontmatter('# 标题\n无 frontmatter'), undefined)
})

test('frontmatter：布尔 / 数组解析（user-invocable、tags）', () => {
  const parsed = parseFrontmatter('---\nname: a\nuser-invocable: false\ntags: [x, y]\n---\n')
  assert.equal(parsed?.data['user-invocable'], false)
  assert.deepEqual(parsed?.data.tags, ['x', 'y'])
})

// ---------------------------------------------------------------------------
// 名称规则（对齐 DSH isSkillName）
// ---------------------------------------------------------------------------

test('名称规则：kebab-case 合法', () => {
  for (const ok of ['doc-summary', 'a', 'xlsx-analyze', 'skill-creator', '0x'] as const) {
    assert.equal(isValidSkillName(ok), true, ok)
  }
})

test('名称规则：非法拒绝（大写 / 下划线 / 点 / 中文 / 首尾连字符）', () => {
  for (const bad of ['Doc-Summary', 'doc_summary', 'doc.summary', '中文技能', '-abc', 'abc-', 'doc summary'] as const) {
    assert.equal(isValidSkillName(bad), false, bad)
  }
})

// ---------------------------------------------------------------------------
// zip 安全解压
// ---------------------------------------------------------------------------

test('zip：正常目录 bundle 解压（含伴生 scripts）', async () => {
  const buf = await makeZip({
    'my-skill/SKILL.md': '---\nname: my-skill\ndescription: d\n---\nbody',
    'my-skill/scripts/run.py': 'print(1)',
    'my-skill/assets/logo.png': Buffer.from([1, 2, 3]),
  })
  const entries = await extractZipEntries(buf)
  assert.deepEqual(
    entries.map((e) => e.path).sort(),
    ['my-skill/SKILL.md', 'my-skill/assets/logo.png', 'my-skill/scripts/run.py'],
  )
})

test('zip：路径穿越（../）→ unsafe-path（jszip 清洗后仍由 safeZipPath 纵深拦截）', () => {
  for (const bad of ['../evil/SKILL.md', 'a/../../evil', 'x/..'] as const) {
    assert.throws(() => safeZipPath(bad), (err: unknown) => {
      assert.ok(err instanceof SkillPackageError)
      return (err as SkillPackageError).code === 'unsafe-path'
    })
  }
})

test('safeZipPath：绝对路径 / 反斜杠 / 盘符 / 空名 → unsafe-path', () => {
  for (const bad of ['/etc/passwd', '..\\evil\\SKILL.md', 'C:/x', 'a:\\b', ''] as const) {
    assert.throws(() => safeZipPath(bad), (err: unknown) => (err as SkillPackageError).code === 'unsafe-path')
  }
})

test('zip：绝对路径 / 反斜杠条目在集成层被拒（jszip 不清洗这两类）', async () => {
  const abs = await makeZip({ '/etc/passwd': 'x' })
  await assert.rejects(extractZipEntries(abs), (err: unknown) => (err as SkillPackageError).code === 'unsafe-path')
  const backslash = await makeZip({ '..\\evil\\SKILL.md': 'x' })
  await assert.rejects(extractZipEntries(backslash), (err: unknown) => (err as SkillPackageError).code === 'unsafe-path')
})

test('zip：非法 zip → invalid-package', async () => {
  await assert.rejects(extractZipEntries(Buffer.from('not a zip at all')), (err: unknown) => {
    assert.ok(err instanceof SkillPackageError)
    return (err as SkillPackageError).code === 'invalid-package'
  })
})

test('zip：超条目数 → zip-bomb', async () => {
  const files: Record<string, string> = {}
  for (let i = 0; i < 2100; i += 1) files[`f${i}`] = 'x'
  const buf = await makeZip(files)
  await assert.rejects(extractZipEntries(buf), (err: unknown) => (err as SkillPackageError).code === 'zip-bomb')
})

// ---------------------------------------------------------------------------
// 布局定位
// ---------------------------------------------------------------------------

function entriesOf(paths: string[]): ZipEntry[] {
  return paths.map((p) => ({ path: p, data: Buffer.from('x') }))
}

test('布局：目录 bundle（一层目录下 SKILL.md）', () => {
  const layout = locateSkillLayout(entriesOf(['my-skill/SKILL.md', 'my-skill/scripts/a.py']))
  assert.equal(layout?.root, 'my-skill')
  assert.equal(layout?.mainFile, 'my-skill/SKILL.md')
})

test('布局：多层 bundle 兼容（GitHub 仓库 zip：repo/skill-creator/SKILL.md）', () => {
  const layout = locateSkillLayout(
    entriesOf(['anthropics-skills-main/skill-creator/SKILL.md', 'anthropics-skills-main/skill-creator/scripts/run.py', 'README.md']),
  )
  assert.equal(layout?.root, 'anthropics-skills-main/skill-creator')
  assert.equal(layout?.mainFile, 'anthropics-skills-main/skill-creator/SKILL.md')
})

test('布局：同名两层 bundle 兼容（skill-creator/skill-creator/SKILL.md）', () => {
  const layout = locateSkillLayout(entriesOf(['skill-creator/skill-creator/SKILL.md', 'skill-creator/skill-creator/scripts/a.py']))
  assert.equal(layout?.root, 'skill-creator/skill-creator')
  assert.equal(layout?.mainFile, 'skill-creator/skill-creator/SKILL.md')
  // 落盘剥离 root 后应落在技能根一层：SKILL.md
  assert.equal(relativeToLayoutRoot('skill-creator/skill-creator/SKILL.md', layout!.root), 'SKILL.md')
})

test('布局：包根 SKILL.md → root=""', () => {
  const layout = locateSkillLayout(entriesOf(['SKILL.md', 'assets/logo.png']))
  assert.equal(layout?.root, '')
  assert.equal(layout?.mainFile, 'SKILL.md')
})

test('布局：包根平铺 .md', () => {
  const layout = locateSkillLayout(entriesOf(['hello.md']))
  assert.equal(layout?.root, '')
  assert.equal(layout?.mainFile, 'hello.md')
  assert.equal(flatSkillName('hello.md'), 'hello')
})

test('布局：无技能文件 → undefined（no-skill-file）', () => {
  assert.equal(locateSkillLayout(entriesOf(['readme.txt'])), undefined)
})

// ---------------------------------------------------------------------------
// hash
// ---------------------------------------------------------------------------

test('hash：同一内容同哈希、不同内容不同', () => {
  assert.equal(sha256Hex('abc'), sha256Hex('abc'))
  assert.notEqual(sha256Hex('abc'), sha256Hex('abd'))
  assert.match(sha256Hex('abc'), /^[0-9a-f]{64}$/)
})

// ---------------------------------------------------------------------------
// 模型不可自动调用（ensureModelNotInvocable）
// ---------------------------------------------------------------------------

test('ensureModelNotInvocable：无该字段 → 在闭合 --- 前注入 true', () => {
  const raw = '---\nname: my-skill\ndescription: 测试\n---\n正文\n'
  const next = ensureModelNotInvocable(raw)
  assert.equal(
    next,
    '---\nname: my-skill\ndescription: 测试\ndisable-model-invocation: true\n---\n正文\n',
  )
  assert.equal(parseFrontmatter(next)?.data['disable-model-invocation'], true)
  assert.equal(parseFrontmatter(next)?.body, '正文')
})

test('ensureModelNotInvocable：已有 true → 原样不变（幂等）', () => {
  const raw = '---\nname: my-skill\ndescription: 测试\ndisable-model-invocation: true\n---\n正文'
  assert.equal(ensureModelNotInvocable(raw), raw)
})

test('ensureModelNotInvocable：已有 false → 改写为 true，其余字段与正文不变', () => {
  const raw = '---\ndisable-model-invocation: false\nname: my-skill\ndescription: 测试\nwhenToUse: 时机\n---\n正文\n'
  const next = ensureModelNotInvocable(raw)
  assert.match(next, /disable-model-invocation: true/)
  assert.match(next, /name: my-skill/)
  assert.match(next, /whenToUse: 时机/)
  assert.equal(parseFrontmatter(next)?.data['disable-model-invocation'], true)
  assert.equal(parseFrontmatter(next)?.data['whenToUse'], '时机')
  assert.equal(parseFrontmatter(next)?.body, '正文')
})

test('ensureModelNotInvocable：无 frontmatter → 原样返回', () => {
  const raw = '# 标题\n无 frontmatter'
  assert.equal(ensureModelNotInvocable(raw), raw)
})

test('ensureModelNotInvocable：CRLF 文件注入时保持行尾', () => {
  const raw = '---\r\nname: my-skill\r\ndescription: 测试\r\n---\r\n正文\r\n'
  const next = ensureModelNotInvocable(raw)
  assert.ok(next.includes('disable-model-invocation: true\r\n'))
  assert.equal(parseFrontmatter(next)?.data['disable-model-invocation'], true)
  assert.equal(parseFrontmatter(next)?.body, '正文')
})

// ---------------------------------------------------------------------------
// 落盘路径剥离（relativeToLayoutRoot）
// ---------------------------------------------------------------------------

test('relativeToLayoutRoot：剥离顶层 bundle 目录（skill-creator/SKILL.md → SKILL.md）', () => {
  assert.equal(relativeToLayoutRoot('skill-creator/SKILL.md', 'skill-creator'), 'SKILL.md')
  assert.equal(relativeToLayoutRoot('skill-creator/scripts/run.py', 'skill-creator'), 'scripts/run.py')
  assert.equal(relativeToLayoutRoot('skill-creator/LICENSE.txt', 'skill-creator'), 'LICENSE.txt')
})

test('relativeToLayoutRoot：平铺包（root=""）原样返回', () => {
  assert.equal(relativeToLayoutRoot('SKILL.md', ''), 'SKILL.md')
  assert.equal(relativeToLayoutRoot('assets/logo.png', ''), 'assets/logo.png')
  assert.equal(relativeToLayoutRoot('hello.md', ''), 'hello.md')
})

test('relativeToLayoutRoot：不在 bundle 根下的路径原样返回（防多根异常包）', () => {
  assert.equal(relativeToLayoutRoot('other-dir/file.txt', 'skill-creator'), 'other-dir/file.txt')
  assert.equal(relativeToLayoutRoot('skill-creatorx/SKILL.md', 'skill-creator'), 'skill-creatorx/SKILL.md')
})
