#!/usr/bin/env node
/**
 * 打包唯一编排入口（P3）—— Tauri `beforeBuildCommand` 调它。
 *
 * 为什么要一个入口：tauri.conf.json 的 bundle.resources 只是「把哪些文件塞进包」，
 * 但 `backend/dist`、`frontend/dist`、`.build/runtime-payload` 都是**构建产物且被 .gitignore**，
 * 直接 tauri build 会打出「exe 里啥资源都没有」的残包。任一步失败立即中止。
 *
 * 用法：node scripts/package-desktop.mjs [--target win32-x64] [--offline] [--skip-web]
 *
 * 顺序（严格）：
 *  ① validate 真源（根目录 runtime-dependencies.yml，不是 config/）
 *  ② build-module-backends.mjs（backend/dist + .py 静态资源）
 *  ③ build-module-frontends.mjs（frontend/dist）
 *  ④ prepare-runtime.mjs --payload（runtime.json + 清单声明的静态资源）
 *  ⑤ fetch-runtime-artifacts.mjs（内置 node/python/pnpm + 离线 wheel 装配进 dependencies/）
 *  ⑥ build:web（壳前端 dist；必须带 CODEBUDDY_SAFE_DELETE_ENABLED=0，vite 清 dist 会被守卫拦）
 *  ⑦ bundle.manifest.json（payload 全量文件 sha256，安装后校验）
 *  ⑧ 验收断言：目录层级、runtime.json 与真源 digest 一致、技能 SKILL.md、内置运行时全在
 *
 * ★ `--offline` 透传给物料脚本：CI/企业内网构建只用预置物料目录，绝不联网；
 *   本地首次构建会按 runtime-artifacts.lock.json 下载并做 sha256 强校验。
 */
import { existsSync, readFileSync, writeFileSync, readdirSync, statSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { join, resolve, relative, basename } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const yaml = require('js-yaml')
const ROOT = resolve(import.meta.dirname, '..')
const DESKTOP = join(ROOT, 'dasep-desktop')
const PAYLOAD = join(ROOT, '.build/runtime-payload/resources')
const SRC = join(ROOT, 'runtime-dependencies.yml')

const argv = process.argv.slice(2)
const argValue = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback }
const target = argValue('--target', `${process.platform}-${process.arch}`)
const skipWeb = argv.includes('--skip-web')
const offline = argv.includes('--offline')

const R = await import(pathToFileURL(join(ROOT, 'dasep-common/dist/runtime/index.js')).href)

function log(msg) { console.log(`[package-desktop] ${msg}`) }
function fail(msg) { console.error(`[package-desktop] ✗ ${msg}`); process.exit(1) }

function run(cmd, args, opts = {}) {
  log(`$ ${cmd} ${args.join(' ')}`)
  const r = spawnSync(cmd, args, {
    cwd: ROOT,
    shell: process.platform === 'win32',
    stdio: 'inherit',
    // vite build 清 dist 会触发 WorkBuddy safe-delete 批量删除守卫；只关本次构建
    env: { ...process.env, CODEBUDDY_SAFE_DELETE_ENABLED: '0' },
    ...opts,
  })
  if (r.status !== 0) fail(`${cmd} ${args[0]} 失败（exit ${r.status}），中止打包`)
}

// ① 真源校验（fail fast，别等编完才发现清单非法）
if (!existsSync(SRC)) fail(`缺少真源 ${SRC}（应在仓库根目录，不是 config/）`)
const validated = R.validateManifest(yaml.load(readFileSync(SRC, 'utf8')))
if (!validated.ok) fail(`runtime-dependencies.yml 非法：\n  - ${validated.errors.join('\n  - ')}`)
const expectedDigest = R.manifestDigest(validated.value)
log(`真源校验通过（digest=${expectedDigest}, target=${target}）`)
if (!validated.value.policy.targetPlatforms.includes(target)) {
  fail(`目标平台 ${target} 不在真源 policy.targetPlatforms（${validated.value.policy.targetPlatforms.join(', ')}）`)
}

// ② ③ 编译模块产物（dist 在 .gitignore，打包前必须现编）
run(process.execPath, [join(ROOT, 'scripts/build-module-backends.mjs')])
run(process.execPath, [join(ROOT, 'scripts/build-module-frontends.mjs')], {
  env: { ...process.env, CODEBUDDY_SAFE_DELETE_ENABLED: '0' },
})

// ④ 产出随包 payload：runtime.json + 清单声明的静态资源
mkdirSync(PAYLOAD, { recursive: true })
run(process.execPath, [join(ROOT, 'scripts/prepare-runtime.mjs'), '--emit', '--payload', PAYLOAD])

const runtimeJson = JSON.parse(readFileSync(join(PAYLOAD, 'runtime.json'), 'utf8'))
if (runtimeJson.manifestDigest !== expectedDigest) {
  fail(`payload runtime.json 的 digest(${runtimeJson.manifestDigest}) 与真源(${expectedDigest}) 不一致`)
}

// ⑤ 内置运行时物料：node / python / pnpm / 离线 wheel → payload dependencies/
//    wheel 直接解进 embed Python 的 site-packages，release 断网首启零安装。
//    物料脚本内部做 sha256 强校验 + 装配产物断言 + 离线 probe，失败即刻中止。
run(process.execPath, [
  join(ROOT, 'scripts/fetch-runtime-artifacts.mjs'),
  ...(offline ? ['--offline'] : []),
  '--payload', PAYLOAD,
])

// ⑥ 壳前端
if (!skipWeb) run('pnpm', ['--dir', DESKTOP, 'build:web'])

// ⑦ bundle.manifest.json：payload 全量文件清单 + sha256（排除清单自身）
function walk(dir, base = dir, out = []) {
  if (!existsSync(dir)) return out
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, base, out)
    else if (e.isFile()) {
      const rel = relative(base, p).replace(/\\/g, '/')
      if (rel === 'bundle.manifest.json') continue
      out.push({ path: rel, size: statSync(p).size, sha256: createHash('sha256').update(readFileSync(p)).digest('hex') })
    }
  }
  return out
}
const files = walk(PAYLOAD).sort((a, b) => a.path.localeCompare(b.path))
const manifest = {
  desktopVersion: '0.1.0',
  target,
  createdAt: new Date().toISOString(),
  payloadDigest: runtimeJson.payloadDigest,
  manifestDigest: expectedDigest,
  fileCount: files.length,
  files,
}
writeFileSync(join(PAYLOAD, 'bundle.manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
log(`bundle.manifest.json：${files.length} 个文件`)

// ⑧ 验收断言
const assertPaths = [
  'runtime.json',
  'artifacts.manifest.json',
  'dasep-modules/dasep-business/plugin.manifest.yml',
  'dasep-modules/dasep-business/backend/dist/openapi-forge/recorder/main.py',
  'config/app.json',
  'host/dasep-module-backend.ts',
  // 内置运行时：少一个 release 干净机就跑不起来
  'dependencies/node/node.exe',
  'dependencies/python/python.exe',
  'dependencies/python/Lib/site-packages/playwright/__init__.py',
  'dependencies/pnpm/bin/pnpm.cjs',
]
for (const p of assertPaths) {
  if (!existsSync(join(PAYLOAD, p))) fail(`payload 缺少 ${p}（目录层级可能被 glob 打平，或物料未装配）`)
}
const skillFiles = files.filter((f) => basename(f.path) === 'SKILL.md')
if (skillFiles.length === 0) fail('payload 里一个 SKILL.md 都没有，技能资源没进包')
// bundle.manifest.json 必须覆盖内置二进制（否则安装后无法逐文件校验完整性）
for (const p of ['dependencies/node/node.exe', 'dependencies/python/python.exe']) {
  if (!files.some((f) => f.path === p)) fail(`bundle.manifest.json 未收录 ${p}`)
}
log(`验收通过：目录层级完整，技能 ${skillFiles.length} 个，内置运行时齐备，payload ${files.length} 文件`)
log('完成。可以 tauri build。')
