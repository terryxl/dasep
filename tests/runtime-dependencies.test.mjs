/**
 * P0 守卫：运行时依赖真源的位置、版本锚点、解析器语义。
 *
 * 关键防回归（2026-11-15 用户两条要求）：
 *  1. 真源必须在**仓库根目录**，`config/` 下不得出现同名文件 —— config/ 是会被
 *     ensureRuntimeConfig() 全量播种到 ~/.dasep/config/ 的用户运行时配置目录。
 *  2. node / pnpm 版本必须来自 **vendor/deepseek-harness/package.json 的 engines / packageManager**，
 *     不是本机 `node -v` / `pnpm -v`。曾误写为本机 22.22.2 / 11.7.0，实际 vendor 要求
 *     >=24.9.0 / 11.28.5；这里逐项比对，vendor 升级不改真源会直接红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const yaml = require('js-yaml')
const ROOT = resolve(import.meta.dirname, '..')
const SRC = join(ROOT, 'runtime-dependencies.yml')
const VENDOR_PKG = join(ROOT, 'vendor/deepseek-harness/package.json')

const {
  validateManifest,
  manifestDigest,
  digestInput,
  resolveRuntime,
  resolveCapability,
  clearProbeCache,
  defaultRuntimeRoot,
  overrideEnvName,
} = await import(pathToFileURL(join(ROOT, 'dasep-common/dist/runtime/index.js')).href)

function loadManifest() {
  const raw = yaml.load(readFileSync(SRC, 'utf8'))
  const result = validateManifest(raw)
  assert.equal(result.ok, true, `真源校验失败：${result.ok ? '' : result.errors.join('；')}`)
  return result.value
}

/** 按 `path#a.b.c` 取 vendor 声明里的值。 */
function readDecl(source, pkg) {
  const [file, keyPath] = source.split('#')
  assert.equal(file, 'vendor/deepseek-harness/package.json', `source 文件不对：${file}`)
  return keyPath.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), pkg)
}

test('真源位置：根目录存在，config/ 下不得出现同名文件', () => {
  assert.ok(existsSync(SRC), '仓库根目录缺少 runtime-dependencies.yml')
  assert.ok(!existsSync(join(ROOT, 'config/runtime-dependencies.yml')),
    '依赖清单不能放 config/：那是要被全量播种到 ~/.dasep/config/ 的用户运行时配置')
  // 也不得以 .json 等别名混进 config/
  for (const name of ['runtime-dependencies.json', 'runtime.json']) {
    assert.ok(!existsSync(join(ROOT, 'config', name)), `config/ 里不应出现构建期产物 ${name}`)
  }
})

test('真源可解析且结构完整（含 core 能力必须可探测）', () => {
  const m = loadManifest()
  assert.equal(m.version, 1)
  assert.deepEqual(Object.keys(m.runtimes).sort(), ['node', 'pnpm', 'python'])
  assert.ok(Object.keys(m.capabilities).length >= 4)
  assert.ok(m.resources.length >= 5)
  assert.equal(m.policy.allowSystemFallback, 'dev-only')
  assert.ok(m.policy.targetPlatforms.includes('win32-x64'))
})

test('★ node 版本 = vendor engines.node，且不等于本机 node -v', () => {
  const m = loadManifest()
  const pkg = JSON.parse(readFileSync(VENDOR_PKG, 'utf8'))
  const declared = readDecl(m.runtimes.node.source, pkg)
  assert.equal(typeof declared, 'string', 'vendor engines.node 应存在')
  assert.equal(m.runtimes.node.version, declared,
    `真源 node.version(${m.runtimes.node.version}) 必须等于 vendor engines.node(${declared})`)
  assert.notEqual(m.runtimes.node.version, `v${process.versions.node}`)
  assert.notEqual(m.runtimes.node.version, process.versions.node,
    '不要把本机 node -v 的结果写进真源（本机 managed node 22.22.2 并不满足 vendor 要求）')
  assert.match(m.runtimes.node.version, /^>=24\.9\.0$/, 'vendor 要求 >=24.9.0')
})

test('★ pnpm 版本 = vendor packageManager（并核对 devDependency / workspace pin / profile 写入器）', () => {
  const m = loadManifest()
  const pkg = JSON.parse(readFileSync(VENDOR_PKG, 'utf8'))
  const pm = readDecl(m.runtimes.pnpm.source, pkg)
  assert.equal(typeof pm, 'string')
  assert.match(pm, /^pnpm@\d+\.\d+\.\d+$/)
  const version = pm.replace(/^pnpm@/, '')
  assert.equal(m.runtimes.pnpm.version, version,
    `真源 pnpm.version 必须等于 vendor packageManager 去掉 pnpm@ 前缀后的 ${version}`)
  assert.equal(pkg.devDependencies?.pnpm, version, 'vendor devDependencies.pnpm 应与 packageManager 一致')
  const ws = readFileSync(join(ROOT, 'vendor/deepseek-harness/pnpm-workspace.yaml'), 'utf8')
  assert.ok(ws.includes(`- pnpm@${version}`), 'vendor pnpm-workspace.yaml 应 pin 同一版本')
  const helper = readFileSync(join(ROOT, 'scripts/dsh-profile-pnpm.mjs'), 'utf8')
  assert.ok(helper.includes('pkg.packageManager'), 'profile 的 packageManager 必须由 readDshPnpmVersion() 跟随 vendor')
})

test('★ dev-all 的 Node 闸门与 vendor engines 对齐', () => {
  const pkg = JSON.parse(readFileSync(VENDOR_PKG, 'utf8'))
  const devAll = readFileSync(join(ROOT, 'scripts/dev-all.js'), 'utf8')
  const [, major, minor] = />=(\d+)\.(\d+)\.0/.exec(pkg.engines.node) ?? []
  assert.ok(major, `无法从 vendor engines.node(${pkg.engines.node}) 解析主次版本`)
  assert.ok(devAll.includes(`REQUIRED_NODE = { major: ${major}, minor: ${minor} }`),
    `dev-all.js 的 REQUIRED_NODE 应与 vendor engines.node ${pkg.engines.node} 一致`)
})

test('★ 结构约束：node/pnpm 必须声明 vendor source（防止写回本机版本）', () => {
  const raw = yaml.load(readFileSync(SRC, 'utf8'))
  delete raw.runtimes.node.source
  const r = validateManifest(raw)
  assert.equal(r.ok, false, '缺少 source 应被拒绝')
  assert.ok(r.errors.some((e) => e.includes('runtimes.node') && e.includes('source')))

  const raw2 = yaml.load(readFileSync(SRC, 'utf8'))
  raw2.runtimes.pnpm.source = 'config/app.json#version'
  const r2 = validateManifest(raw2)
  assert.equal(r2.ok, false, 'source 指向非 vendor 路径应被拒绝')
})

test('manifestDigest 稳定且与字段顺序无关', () => {
  const m = loadManifest()
  assert.match(manifestDigest(m), /^[0-9a-f]{16}$/)
  const shuffled = { resources: m.resources, capabilities: m.capabilities, runtimes: m.runtimes, policy: m.policy, version: 1 }
  assert.equal(manifestDigest(shuffled), manifestDigest(m))
  const changed = { ...m, runtimes: { ...m.runtimes, python: { ...m.runtimes.python, version: '3.13.x' } } }
  assert.notEqual(manifestDigest(changed), manifestDigest(m), '版本变化必须换 digest 目录')
})

test('★ digest 只随依赖内容变化：改 probe / note / owners 不触发重装 venv', () => {
  const m = loadManifest()
  const meta = JSON.parse(JSON.stringify(m))
  meta.capabilities['browser-capture'].probe.command[2] = 'print(1)'
  meta.runtimes.python.note = '改个注释'
  meta.capabilities['browser-capture'].owners = ['someone-else']
  meta.resources[0].note = '改说明'
  assert.equal(manifestDigest(meta), manifestDigest(m),
    '元数据变化不能换 digest 目录，否则已装好的 venv 会被判定不可用并白白重装')
  const upgraded = JSON.parse(JSON.stringify(m))
  upgraded.capabilities['browser-capture'].pythonPackages[0].version = '1.56.0'
  assert.notEqual(manifestDigest(upgraded), manifestDigest(m), '包版本变化必须换 digest')
  assert.ok(digestInput(m).capabilities['browser-capture'])
})

test('★ probe 命令必须真能跑通：playwright 无 __version__ 属性', () => {
  const m = loadManifest()
  const probe = m.capabilities['browser-capture'].probe
  assert.ok(probe, 'core 能力必须声明 probe')
  assert.ok(!probe.command.join(' ').includes('__version__'),
    'playwright 的 Python 包没有 __version__ 属性，用 importlib.metadata.version 才拿得到版本')
  assert.ok(probe.command.join(' ').includes('importlib.metadata'))
  assert.equal(probe.expect, '1.55.0')
})

// ---- 解析器语义（假 IO，不依赖真实机器） ----
function fakeIO({ env = {}, files = [], probeOk = true, probeStdout = 'ok', dataRoot = 'C:/home/.dasep', platform = 'win32', arch = 'x64' } = {}) {
  const set = new Set(files.map((f) => f.replace(/\\/g, '/')))
  return {
    env: (k) => env[k],
    exists: (p) => set.has(p.replace(/\\/g, '/')),
    runProbe: () => ({ ok: probeOk, stdout: probeStdout }),
    platform,
    arch,
    dataRoot,
    join: (...parts) => join(...parts).replace(/\\/g, '/'),
  }
}

test('解析顺序：override > user > bundle > system', () => {
  const m = loadManifest()
  const io = fakeIO({ env: { DASEP_PYTHON_EXECUTABLE: 'C:/custom/python.exe' }, files: ['C:/custom/python.exe'] })
  let r = resolveRuntime('python', { manifest: m, io, dev: true })
  assert.equal(r.source, 'override')
  assert.equal(r.executable, 'C:/custom/python.exe')
  assert.equal(overrideEnvName('python'), 'DASEP_PYTHON_EXECUTABLE')

  const root = defaultRuntimeRoot(m, io)
  const userExe = join(root, 'dependencies/python/Scripts/python.exe').replace(/\\/g, '/')
  const io2 = fakeIO({ files: [userExe] })
  r = resolveRuntime('python', { manifest: m, io: io2, dev: true })
  assert.equal(r.source, 'user')
  assert.equal(r.executable, userExe)

  const bundleExe = 'C:/pkg/resources/dependencies/python/Scripts/python.exe'
  const io3 = fakeIO({ env: { DASEP_BUNDLED_RUNTIME: 'C:/pkg/resources' }, files: [bundleExe] })
  r = resolveRuntime('python', { manifest: m, io: io3, dev: true })
  assert.equal(r.source, 'bundle')
  assert.equal(r.executable, bundleExe)

  const io4 = fakeIO({ probeOk: true })
  r = resolveRuntime('python', { manifest: m, io: io4, dev: true })
  assert.equal(r.source, 'system')
  assert.equal(r.executable, 'python')
})

test('★ release 禁止回落系统解释器，并给结构化 installTarget / hint', () => {
  const m = loadManifest()
  const io = fakeIO({ probeOk: true })
  const r = resolveRuntime('python', { manifest: m, io, dev: false })
  assert.equal(r.ready, false)
  assert.equal(r.source, 'system')
  assert.ok(r.missing[0].includes('release'))
  assert.deepEqual(r.installTarget, { type: 'runtime', id: 'python' })
  assert.ok(r.hint.includes('DASEP_PYTHON_EXECUTABLE'))
  assert.ok(!r.hint.includes('pip install'), 'hint 不应散落手动 pip 命令，统一由 bootstrap 消费')
})

test('能力状态：never=ready；core 缺包=missing；on-demand 缺包=available-not-installed', () => {
  const m = loadManifest()
  clearProbeCache()
  let io = fakeIO({ files: [], probeOk: false })
  const browser = resolveCapability('browser', { manifest: m, io, dev: true })
  assert.equal(browser.state, 'ready')

  const root = defaultRuntimeRoot(m, io)
  const exe = join(root, 'dependencies/python/Scripts/python.exe').replace(/\\/g, '/')
  io = fakeIO({ files: [exe], probeOk: false })
  clearProbeCache()
  const core = resolveCapability('browser-capture', { manifest: m, io, dev: true })
  assert.equal(core.state, 'missing')
  assert.deepEqual(core.installTarget, { type: 'capability', id: 'browser-capture' })
  assert.ok(core.hint.includes('安装依赖'))

  clearProbeCache()
  const ocr = resolveCapability('vision-ocr', { manifest: m, io, dev: true })
  assert.equal(ocr.state, 'available-not-installed', 'on-demand 未装应可安装，不是硬失败')

  clearProbeCache()
  // browser-capture 的 probe 带 expect: "1.55.0"，stdout 必须包含才算装好
  const good = fakeIO({ files: [exe], probeOk: true, probeStdout: '1.55.0' })
  assert.equal(resolveCapability('browser-capture', { manifest: m, io: good, dev: true }).state, 'ready')
})

test('子路径导出不污染浏览器入口', () => {
  const idx = readFileSync(join(ROOT, 'dasep-common/src/index.ts'), 'utf8')
  const browser = readFileSync(join(ROOT, 'dasep-common/src/index.browser.ts'), 'utf8')
  assert.ok(!idx.includes("export * from './runtime"), 'runtime 含 node:fs，不能进根入口')
  assert.ok(!browser.includes("export * from './runtime"), 'runtime 不能进浏览器入口')
  const pkg = JSON.parse(readFileSync(join(ROOT, 'dasep-common/package.json'), 'utf8'))
  assert.ok(pkg.exports['./runtime'], '必须声明 ./runtime 子路径导出')
})
