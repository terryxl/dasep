#!/usr/bin/env node
/**
 * 干净机验收自检（P4）—— 在「无 Python / Node / pnpm / Chrome」的机器上验证随包 payload。
 *
 * 用法：
 *   node scripts/verify-clean-machine.mjs --resource-dir <安装目录/resources>   # 装完 exe 后
 *   node scripts/verify-clean-machine.mjs                                        # 用构建产物 .build/runtime-payload/resources
 *   node scripts/verify-clean-machine.mjs --json                                 # 机器可读结果（CI）
 *
 * ★ 关键：`--isolated` 会把 PATH 清成只剩 Windows 系统目录，并抹掉
 *   PYTHONPATH / PYTHONHOME / NODE_PATH / DASEP_*_EXECUTABLE 等环境变量，
 *   模拟「干净机没有系统解释器」。所有 probe 都必须用 payload 内的绝对路径解释器。
 *   这样能抓出「本机装了 python 所以看起来能用」的假成功。
 *
 * ★ 本脚本只验收「随包运行时 + 能力 + 资源完整性」，**不**声称能独立拉起 DSH：
 *   start_backend 仍 gated（payload 里没有 dsh/bin/dsh.mjs），见 docs §8。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { platform } from 'node:os'

const require = createRequire(import.meta.url)
const yaml = require('js-yaml')

const ROOT = resolve(import.meta.dirname, '..')
const argv = process.argv.slice(2)
const argValue = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? resolve(argv[i + 1]) : fallback
}
const asJson = argv.includes('--json')
const isolated = !argv.includes('--no-isolated')
const resourceDir = argValue('--resource-dir', process.env.DASEP_RESOURCE_DIR ?? join(ROOT, '.build/runtime-payload/resources'))

const checks = []
function check(id, title, fn) {
  try {
    const r = fn()
    checks.push({ id, title, ok: r.ok === true, detail: r.detail ?? '' })
  } catch (e) {
    checks.push({ id, title, ok: false, detail: e instanceof Error ? e.message : String(e) })
  }
}

/** 干净机环境：只保留 Windows 系统目录，抹掉一切可能泄露系统解释器的变量。 */
function cleanEnv() {
  if (!isolated) return process.env
  const sys = platform() === 'win32'
    ? ['C:\\Windows\\System32', 'C:\\Windows', 'C:\\Windows\\System32\\Wbem']
    : ['/usr/bin', '/bin']
  const env = { PATH: sys.join(';'), SystemRoot: 'C:\\Windows', TEMP: process.env.TEMP ?? '', TMP: process.env.TMP ?? '' }
  // 显式注入 payload 位置（release 由 Rust inject_bundled_env 做，这里模拟它）
  env.DASEP_RESOURCE_DIR = resourceDir
  env.DASEP_BUNDLED_RUNTIME = resourceDir
  env.DASEP_ENV = 'production'
  return env
}
const ENV = cleanEnv()

function run(exe, args, opts = {}) {
  return spawnSync(exe, args, {
    encoding: 'utf8', windowsHide: true, timeout: 60_000, env: ENV, ...opts,
  })
}

// ---------- 1. 资源完整性 ----------
check('resource-dir', 'payload 根目录存在', () => ({
  ok: existsSync(resourceDir), detail: resourceDir,
}))

check('runtime.json', 'runtime.json 存在且带 manifestDigest', () => {
  const p = join(resourceDir, 'runtime.json')
  if (!existsSync(p)) return { ok: false, detail: '缺 runtime.json' }
  const j = JSON.parse(readFileSync(p, 'utf8'))
  return { ok: typeof j.manifestDigest === 'string' && j.manifestDigest.length > 0, detail: `digest=${j.manifestDigest}` }
})

check('artifacts.manifest.json', '物料装配清单存在且离线 probe 通过', () => {
  const p = join(resourceDir, 'artifacts.manifest.json')
  if (!existsSync(p)) return { ok: false, detail: '缺 artifacts.manifest.json（物料没装配进包）' }
  const j = JSON.parse(readFileSync(p, 'utf8'))
  return {
    ok: j.artifactCount === 7 && String(j.offlineProbe?.stdout ?? '').includes('1.55.0'),
    detail: `物料 ${j.artifactCount} 项，装配 probe=${j.offlineProbe?.stdout}`,
  }
})

check('bundle.manifest.json', 'bundle.manifest.json 逐文件 sha256 全匹配', () => {
  const p = join(resourceDir, 'bundle.manifest.json')
  if (!existsSync(p)) return { ok: false, detail: '缺 bundle.manifest.json' }
  const j = JSON.parse(readFileSync(p, 'utf8'))
  const bad = []
  for (const f of j.files) {
    const abs = join(resourceDir, ...f.path.split('/'))
    if (!existsSync(abs)) { bad.push(`${f.path}: 缺失`); continue }
    if (statSync(abs).size !== f.size) { bad.push(`${f.path}: 大小不符`); continue }
    // 内置二进制较大，仍逐文件校验（安装后完整性靠它）
    const h = createHash('sha256').update(readFileSync(abs)).digest('hex')
    if (h !== f.sha256) bad.push(`${f.path}: sha256 不符`)
  }
  return { ok: bad.length === 0, detail: bad.length ? bad.slice(0, 5).join('; ') : `${j.fileCount} 个文件全部匹配` }
})

// ---------- 2. 内置运行时（隔离 PATH，杜绝系统解释器假成功） ----------
const py = join(resourceDir, 'dependencies/python/python.exe')
const node = join(resourceDir, 'dependencies/node/node.exe')
const pnpm = join(resourceDir, 'dependencies/pnpm/bin/pnpm.cjs')

check('bundled-python', '内置 Python 可运行且为 3.12.x', () => {
  if (!existsSync(py)) return { ok: false, detail: `缺 ${py}` }
  const r = run(py, ['--version'])
  const out = String(r.stdout ?? r.stderr ?? '').trim()
  return { ok: r.status === 0 && /Python 3\.12\./.test(out), detail: out }
})

check('bundled-node', '内置 Node 可运行且满足 vendor >=24.9.0', () => {
  if (!existsSync(node)) return { ok: false, detail: `缺 ${node}` }
  const r = run(node, ['--version'])
  const out = String(r.stdout ?? '').trim()
  const m = /^v(\d+)\.(\d+)\.(\d+)/.exec(out)
  const ok = m && (Number(m[1]) > 24 || (Number(m[1]) === 24 && Number(m[2]) >= 9))
  return { ok: !!ok, detail: `${out}（needs >=24.9.0）` }
})

check('bundled-pnpm', '内置 pnpm 由内置 node 执行，版本 11.28.5', () => {
  if (!existsSync(pnpm)) return { ok: false, detail: `缺 ${pnpm}` }
  const r = run(node, [pnpm, '--version'])
  return { ok: r.status === 0 && String(r.stdout ?? '').includes('11.28.5'), detail: String(r.stdout ?? r.stderr ?? '').trim() }
})

check('no-system-python', '隔离 PATH 后系统 python 不可用（确认不是假成功）', () => {
  if (!isolated) return { ok: true, detail: '未启用隔离，跳过' }
  const r = run('python', ['--version'])
  return { ok: r.status !== 0 || !!r.error, detail: r.status === 0 ? '⚠ 系统 python 仍可达，验收结果不可信' : '系统 python 不可达 ✓' }
})

// ---------- 3. 能力：离线 playwright ----------
check('capability-probe', 'browser-capture probe（importlib.metadata）返回 1.55.0', () => {
  const r = run(py, ['-c', "from importlib.metadata import version;print(version('playwright'))"])
  return { ok: r.status === 0 && String(r.stdout ?? '').includes('1.55.0'), detail: String(r.stdout ?? r.stderr ?? '').trim() }
})

check('playwright-imports', 'playwright / greenlet / pyee 均可 import（cp312 ABI 匹配）', () => {
  const r = run(py, ['-c', 'import playwright, greenlet, pyee, typing_extensions; print("imports OK")'])
  return { ok: r.status === 0 && String(r.stdout ?? '').includes('imports OK'), detail: String(r.stdout ?? r.stderr ?? '').trim().slice(0, 300) }
})

check('no-chromium-download', 'payload 未夹带 chromium 目录（postInstall=none 生效）', () => {
  // 真断言：扫描 bundle.manifest.json，随包资源里不得出现 playwright 浏览器缓存目录。
  // 不搞 `|| true` 的假 PASS —— 那和「给无格子的 ask 摆假按钮」是同一类毛病。
  const p = join(resourceDir, 'bundle.manifest.json')
  if (!existsSync(p)) return { ok: false, detail: '缺 bundle.manifest.json，无法判定' }
  const j = JSON.parse(readFileSync(p, 'utf8'))
  const bundledBrowsers = j.files.filter((f) =>
    /ms-playwright\//i.test(f.path) || /chromium-\d+\//i.test(f.path))
  const declared = (() => {
    try {
      return yaml.load(readFileSync(join(ROOT, 'runtime-dependencies.yml'), 'utf8'))
        .capabilities['browser-capture'].pythonPackages.find((x) => (typeof x === 'string' ? x : x.name) === 'playwright')?.postInstall
    } catch { return undefined }
  })()
  return {
    ok: bundledBrowsers.length === 0 && declared === 'none',
    detail: bundledBrowsers.length
      ? `payload 夹带了 ${bundledBrowsers.length} 个浏览器文件：${bundledBrowsers[0].path}`
      : 'postInstall=none；复用系统 Chrome/Edge，未随包分发 118MB chromium',
  }
})

// ---------- 4. 录制 sidecar 端到端 ----------
check('recorder-health', '录制 sidecar health 返回 playwright=true', () => {
  const recorderCandidates = [
    join(resourceDir, 'dasep-modules/dasep-business/backend/dist/openapi-forge/recorder/main.py'),
    join(ROOT, 'dasep-modules/dasep-business/backend/src/openapi-forge/recorder/main.py'),
  ]
  const main = recorderCandidates.find((p) => existsSync(p))
  if (!main) return { ok: false, detail: '找不到 recorder/main.py' }
  const envelope = JSON.stringify({ type: 'client-request', rpcId: 'clean-machine-probe', method: 'health', payload: { args: {} } })
  const r = run(py, ['-X', 'utf8', main], { input: `${envelope}\n` })
  let out = String(r.stdout ?? '')
  try {
    const line = out.split('\n').find((l) => l.trim().startsWith('{'))
    const j = JSON.parse(line ?? '{}')
    const v = j.result?.value ?? {}
    return {
      ok: r.status === 0 && j.result?.ok === true && v.playwright === true,
      detail: `python=${v.python} playwright=${v.playwright} nativeBrowser=${v.nativeBrowser ?? '(none)'}`,
    }
  } catch {
    return { ok: false, detail: `health 输出无法解析：${out.slice(0, 200)} ${String(r.stderr ?? '').slice(0, 200)}` }
  }
})

// ---------- 5. 技能与模块资源 ----------
check('skills', '技能 SKILL.md 全部随包', () => {
  const manifest = join(resourceDir, 'bundle.manifest.json')
  if (!existsSync(manifest)) return { ok: false, detail: '缺 bundle.manifest.json' }
  const j = JSON.parse(readFileSync(manifest, 'utf8'))
  const skills = j.files.filter((f) => f.path.endsWith('/SKILL.md') || f.path === 'SKILL.md')
  return { ok: skills.length >= 6, detail: `${skills.length} 个 SKILL.md` }
})

check('modules-layout', '模块树与 host 插件保持层级（未被 glob 打平）', () => {
  for (const p of [
    'dasep-modules/dasep-business/plugin.manifest.yml',
    'dasep-modules/dasep-business/backend/dist/openapi-forge/recorder/main.py',
    'config/app.json',
    'host/dasep-module-backend.ts',
  ]) if (!existsSync(join(resourceDir, ...p.split('/')))) return { ok: false, detail: `缺 ${p}` }
  return { ok: true, detail: '层级完整' }
})

// ---------- 输出 ----------
const passed = checks.filter((c) => c.ok).length
const failed = checks.filter((c) => !c.ok)
if (asJson) {
  console.log(JSON.stringify({ resourceDir, isolated, passed, total: checks.length, ok: failed.length === 0, checks }, null, 2))
} else {
  console.log(`\n干净机验收（resourceDir=${resourceDir}，isolated=${isolated}）\n${'='.repeat(72)}`)
  for (const c of checks) console.log(`${c.ok ? '  PASS' : '  FAIL'}  ${c.id.padEnd(24)} ${c.title}\n         ${c.detail}`)
  console.log(`${'='.repeat(72)}\n${passed}/${checks.length} 通过${failed.length ? `，${failed.length} 项失败：${failed.map((f) => f.id).join(', ')}` : ' ✓'}`)
  console.log('\n注：本脚本不验收「独立拉起 DSH」—— payload 尚无 dsh/bin/dsh.mjs，')
  console.log('    Rust try_start_backend() 保持 gated。见 docs/dasep/runtime-dependencies.zh.md §8。')
}
if (failed.length) process.exitCode = 1
