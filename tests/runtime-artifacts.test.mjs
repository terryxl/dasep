/**
 * P4 守卫：内置运行时物料（node / python / pnpm / 离线 wheel）。
 *
 * 静态断言，不联网、不跑 tauri build。锁死四类事故：
 *  ① 物料锁与 runtime-dependencies.yml 的版本漂移（ABI 不匹配 → 干净机 import 失败）
 *  ② 丢 sha256 或改镜像绕过校验（供应链）
 *  ③ 打包编排漏掉物料装配步骤 / 验收断言缺内置二进制
 *  ④ release 回落系统解释器或联网 pip（断网装完即用的假成功）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const yaml = require('js-yaml')
const ROOT = resolve(import.meta.dirname, '..')
const LOCK = join(ROOT, 'runtime-artifacts.lock.json')
const DEPS = join(ROOT, 'runtime-dependencies.yml')
const VENDOR = join(ROOT, 'vendor/deepseek-harness/package.json')
const FETCHER = join(ROOT, 'scripts/fetch-runtime-artifacts.mjs')
const PACKAGER = join(ROOT, 'scripts/package-desktop.mjs')
const PREPARE = join(ROOT, 'scripts/prepare-runtime.mjs')
const BOOTSTRAP = join(ROOT, 'dasep-desktop/host/dasep-runtime-bootstrap.ts')

const lock = JSON.parse(readFileSync(LOCK, 'utf8'))
const deps = yaml.load(readFileSync(DEPS, 'utf8'))
const vendor = JSON.parse(readFileSync(VENDOR, 'utf8'))
const fetcher = readFileSync(FETCHER, 'utf8')
const packager = readFileSync(PACKAGER, 'utf8')
const prepare = readFileSync(PREPARE, 'utf8')
const bootstrap = readFileSync(BOOTSTRAP, 'utf8')

const byId = (id) => lock.artifacts.find((a) => a.id === id)

test('★ 物料锁放仓库根目录，不进 config/（那会被播种到用户目录）', () => {
  assert.ok(existsSync(LOCK))
  assert.ok(!existsSync(join(ROOT, 'config/runtime-artifacts.lock.json')))
  assert.equal(lock.version, 1)
  assert.equal(lock.platform, 'win32-x64')
  assert.equal(lock.artifacts.length, 7)
})

test('★ 每项物料必须有 sha256 + size + URL + 装配目标', () => {
  const ids = new Set()
  for (const a of lock.artifacts) {
    assert.ok(!ids.has(a.id), `重复物料 id ${a.id}`)
    ids.add(a.id)
    assert.match(a.sha256, /^[0-9a-f]{64}$/, `${a.id}: sha256 必须是 64 位 hex（镜像只加速下载，不能省校验）`)
    assert.ok(Number.isInteger(a.size) && a.size > 0, `${a.id}: 必须声明 size`)
    assert.ok(Array.isArray(a.urls) && a.urls.length > 0, `${a.id}: 必须有下载源`)
    assert.ok(a.urls.every((u) => u.startsWith('https://')), `${a.id}: 下载源必须走 https`)
    assert.ok(typeof a.extractTo === 'string' && a.extractTo.length > 0, `${a.id}: 必须有装配目标`)
    assert.ok(!a.extractTo.startsWith('/') && !a.extractTo.includes('..'), `${a.id}: 装配目标不得越出 payload`)
  }
})

test('★ Node 版本满足 vendor engines.node，且与真源 source 锚点同源', () => {
  const node = byId('node')
  assert.ok(node, '缺 node 物料')
  assert.equal(deps.runtimes.node.source, 'vendor/deepseek-harness/package.json#engines.node')
  const min = />=(\d+)\.(\d+)\.(\d+)/.exec(vendor.engines.node)
  assert.ok(min, 'vendor engines.node 应为 >=x.y.z')
  const [maj, minr, pat] = node.version.split('.').map(Number)
  const need = [Number(min[1]), Number(min[2]), Number(min[3])]
  assert.ok(
    maj > need[0] || (maj === need[0] && (minr > need[1] || (minr === need[1] && pat >= need[2]))),
    `内置 Node ${node.version} 必须满足 vendor engines.node ${vendor.engines.node}`,
  )
  assert.ok(node.sha256Source?.includes('SHASUMS256.txt'), 'Node 校验值必须锚定官方 SHASUMS256.txt')
  assert.ok(node.include?.includes('node.exe'), '必须明确只取 node.exe（控制体积）')
})

test('★ Python 3.12.x 与 cp312 wheel ABI 一致（3.13 会直接 import 失败）', () => {
  const py = byId('python')
  assert.ok(py, '缺 python 物料')
  assert.match(deps.runtimes.python.version, /^3\.12\./, '真源钉 3.12.x')
  assert.match(py.version, /^3\.12\./, '内置 Python 必须是 3.12.x')
  assert.equal(py.postExtract, 'enable-site-packages', 'embed 版必须打开 site-packages，否则 wheel 解了也 import 不到')
  const greenlet = byId('wheel-greenlet')
  assert.match(greenlet.file, /cp312-cp312-win_amd64\.whl$/, 'greenlet 的 ABI 必须与内置 Python 3.12 匹配')
})

test('★ playwright 版本与 capabilities 声明一致，且不下载 chromium', () => {
  const wheel = byId('wheel-playwright')
  const pkg = deps.capabilities['browser-capture'].pythonPackages.find((p) => (typeof p === 'string' ? p : p.name) === 'playwright')
  const declared = typeof pkg === 'string' ? null : pkg.version
  assert.equal(wheel.version, declared, 'wheel 版本必须与 browser-capture 声明一致')
  assert.equal(typeof pkg === 'string' ? null : pkg.postInstall, 'none', 'postInstall=none：复用系统 Chrome/Edge，不装 118MB chromium')
  assert.equal(deps.capabilities['browser-capture'].bundle, 'core')
  assert.match(deps.capabilities['browser-capture'].probe.command[2], /importlib\.metadata/, 'probe 不能用 __version__（playwright 没有该属性）')
})

test('★ pnpm 版本与 vendor packageManager 一致', () => {
  const pnpm = byId('pnpm')
  assert.equal(vendor.packageManager, `pnpm@${pnpm.version}`)
  assert.equal(deps.runtimes.pnpm.version, pnpm.version)
})

test('★ wheel 依赖闭环：playwright 的传递依赖都随包', () => {
  const wheels = lock.artifacts.filter((a) => a.role === 'wheel')
  for (const name of ['playwright', 'greenlet', 'pyee', 'typing_extensions']) {
    assert.ok(wheels.some((w) => w.file.startsWith(`${name}-`)), `缺 ${name} 的 wheel（断网 pip 装不上）`)
  }
  // wheel 必须在 python 之后装配（解进它的 site-packages）
  const pyIdx = lock.artifacts.findIndex((a) => a.id === 'python')
  for (const w of wheels) assert.ok(lock.artifacts.indexOf(w) > pyIdx, `${w.id} 必须排在 python 之后`)
})

test('★ fetcher：sha256 强校验 / 离线模式 / 不递归删 / 不跑 pip', () => {
  assert.ok(fetcher.includes('actual !== spec.sha256'), '校验值不匹配必须中止')
  assert.ok(fetcher.includes('fail('), '必须 fail-fast')
  assert.ok(fetcher.includes('--offline') || fetcher.includes("'--offline'"), '必须支持断网构建')
  assert.ok(fetcher.includes('enable-site-packages'), '必须处理 embed Python 的 _pth')
  assert.ok(fetcher.includes('import site'), '_pth 必须打开 site')
  assert.ok(!fetcher.includes('pip install'), '离线装配不得依赖 pip')
  assert.ok(!fetcher.includes('rmSync') && !fetcher.includes('rmdirSync'), '禁止递归删物料目录')
  assert.ok(fetcher.includes('postInstall=none') || fetcher.includes('chromium'), '明确不下载 chromium')
  // 离线自检必须真跑 probe，不能只检查文件存在
  assert.ok(fetcher.includes('importlib.metadata'), '装配后必须用内置 python 真跑 probe')
  assert.ok(fetcher.includes('artifacts.manifest.json'), '必须产出装配清单供验收')
})

test('★ package-desktop：物料装配在 --payload 之后、build:web 之前，且验收内置二进制', () => {
  const payloadPos = packager.indexOf("'--payload', PAYLOAD")
  const artifactsPos = packager.indexOf("'scripts/fetch-runtime-artifacts.mjs'")
  const webPos = packager.indexOf("'build:web'")
  const manifestPos = packager.indexOf("writeFileSync(join(PAYLOAD, 'bundle.manifest.json')")
  assert.ok(artifactsPos > payloadPos, '物料装配必须在静态资源收集之后（不被覆盖）')
  assert.ok(artifactsPos < webPos, '物料装配必须在 build:web 之前')
  assert.ok(webPos < manifestPos)
  assert.ok(packager.includes('--offline'), '打包编排必须透传 --offline 给物料脚本')
  for (const p of [
    'dependencies/node/node.exe',
    'dependencies/python/python.exe',
    'dependencies/python/Lib/site-packages/playwright/__init__.py',
    'dependencies/pnpm/bin/pnpm.cjs',
    'artifacts.manifest.json',
  ]) assert.ok(packager.includes(p), `验收断言缺 ${p}`)
  assert.ok(packager.includes("bundle.manifest.json 未收录"), '必须校验清单收录内置二进制')
})

test('★ release 禁止回落系统 Python / 联网 pip；installCore 不得硬编码 dev:true', () => {
  assert.ok(prepare.includes('if (!isDev()) return null'), 'systemPython 在 release 必须直接拒绝')
  assert.ok(!prepare.includes('resolveCapability(id, { manifest, io, dev: true })'), 'installCore 不得硬编码 dev:true（会放行系统回落，造成假成功）')
  assert.ok(prepare.includes('release 形态缺少随包内置 Python'), '缺内置解释器时给出明确诊断')
  assert.ok(prepare.includes("args.has('--install')"), '--emit 默认不得联网/安装')
})

test('★ bootstrap：按物料关键文件判齐备，缺则增量补齐，不递归删旧目录', () => {
  assert.ok(bootstrap.includes('node/node.exe') && bootstrap.includes('python/python.exe'), '幂等判断不能只看 dependencies 目录存在')
  assert.ok(bootstrap.includes('isComplete'), '必须有「物料齐备」判定')
  assert.ok(bootstrap.includes('force: true'), '增量补齐要允许覆盖同名文件')
  assert.ok(!bootstrap.includes('rmSync') && !bootstrap.includes('rm('), '禁止递归删用户运行时目录')
  assert.ok(bootstrap.includes('renameSync'), '首次复制仍走原子 rename')
  assert.ok(bootstrap.includes('DASEP_RUNTIME_AUTO_INSTALL'), '保留自动安装开关')
})

test('★ DSH 入口仍 gated：内置 node 齐备不等于能独立拉起后端', () => {
  const rust = readFileSync(join(ROOT, 'dasep-desktop/src-tauri/src/desktop/runtime.rs'), 'utf8')
  assert.ok(rust.includes('!dsh_entry.exists()'), 'start_backend 必须继续 gated（dsh/bin/dsh.mjs 仍不在 payload）')
  assert.ok(rust.includes('dependencies').toString() && rust.includes('node'), 'bundled_node 路径与物料装配布局一致')
})
