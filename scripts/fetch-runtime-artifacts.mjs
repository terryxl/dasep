#!/usr/bin/env node
/**
 * 构建期运行时物料：下载 → sha256 强校验 → 装配进 payload（P4）。
 *
 * 真源 = **仓库根目录** `runtime-artifacts.lock.json`（不放 config/，那会被
 * ensureRuntimeConfig() 全量播种到 ~/.dasep/config/）。与 `runtime-dependencies.yml`
 * 的分工：后者声明「要什么版本/什么能力」，本锁文件声明「二进制从哪来、sha256 是多少、
 * 装到 payload 的哪个目录」。tests/runtime-artifacts.test.mjs 守两者版本一致性。
 *
 * 用法：
 *   node scripts/fetch-runtime-artifacts.mjs                      # 下载缺失物料 + 装配到默认 payload
 *   node scripts/fetch-runtime-artifacts.mjs --offline            # 只用缓存/预置物料，绝不联网（CI 断网构建）
 *   node scripts/fetch-runtime-artifacts.mjs --verify             # 只校验缓存完整性，不装配
 *   node scripts/fetch-runtime-artifacts.mjs --payload <dir>      # 指定 payload 根目录
 *   node scripts/fetch-runtime-artifacts.mjs --cache <dir>        # 指定物料缓存目录
 *   node scripts/fetch-runtime-artifacts.mjs --offline-dir <dir>  # 企业内网预置物料目录（优先命中）
 *
 * ★ 硬约束：
 *  - 镜像 URL 只用于加速，**校验值永远以 lock 里的 sha256 为准**；不匹配立即中止，
 *    绝不静默降级（防供应链篡改 / 防镜像返回 302 HTML 被当成物料）。
 *  - 解压不做递归删除：目标目录只做覆盖写入，旧文件保留（沿用「禁止批量删用户目录」铁律）。
 *  - wheel **直接解进** embed Python 的 Lib/site-packages，不跑 pip / 不建 venv / 不联网。
 *    embed 版默认 _pth 关掉了 site，postExtract=enable-site-packages 负责打开。
 *  - postInstall=none：不下载 chromium（118MB），录制复用系统 Chrome/Edge。
 *
 * ★ 解压器：优先 Windows 自带 bsdtar（C:\\Windows\\System32\\tar.exe，能解 zip/tgz/whl）；
 *   非 Windows 依次试 bsdtar / tar。GNU tar 不支持 zip，会在缺 bsdtar 时明确报错。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { platform } from 'node:os'

const ROOT = resolve(import.meta.dirname, '..')
const LOCK = join(ROOT, 'runtime-artifacts.lock.json')
const DEFAULT_PAYLOAD = join(ROOT, '.build/runtime-payload/resources')
const DEFAULT_CACHE = join(ROOT, '.build/artifacts-cache')

const argv = process.argv.slice(2)
const argValue = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? resolve(argv[i + 1]) : fallback
}
const offline = argv.includes('--offline')
const verifyOnly = argv.includes('--verify')
const payloadDir = argValue('--payload', DEFAULT_PAYLOAD)
const offlineDir = argValue('--offline-dir', process.env.DASEP_ARTIFACTS_OFFLINE_DIR)
const cacheDir = argValue('--cache', process.env.DASEP_ARTIFACTS_CACHE ?? DEFAULT_CACHE)

function log(msg) { console.log(`[fetch-artifacts] ${msg}`) }
function fail(msg) { console.error(`[fetch-artifacts] ✗ ${msg}`); process.exit(1) }
function sha256(buf) { return createHash('sha256').update(buf).digest('hex') }

/** bsdtar 能解 zip / tgz / whl；GNU tar 只能解 tgz。 */
function extractor() {
  const candidates = platform() === 'win32'
    ? ['C:\\Windows\\System32\\tar.exe', 'bsdtar', 'tar']
    : ['bsdtar', 'tar']
  for (const cmd of candidates) {
    if (cmd.startsWith('C:') && !existsSync(cmd)) continue
    const r = spawnSync(cmd, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    if (r.status === 0 && /bsdtar|libarchive/i.test(String(r.stdout ?? ''))) return cmd
  }
  // 非 Windows 且只有 GNU tar：tgz 还能用，zip 会在 extract() 里被拒绝
  return platform() === 'win32' ? null : 'tar'
}
const TAR = extractor()

function isZipLike(file) { return /\.(zip|whl)$/i.test(file) }

/** 解压单个物料；include 为白名单时只解指定成员（相对包根，配合 strip）。 */
function extract(archive, dest, spec) {
  if (!TAR) fail('找不到 bsdtar（Windows 自带 C:\\Windows\\System32\\tar.exe），无法解压 zip 物料')
  if (isZipLike(spec.file) && !/bsdtar|libarchive/i.test(
    String(spawnSync(TAR, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 8000 }).stdout ?? ''),
  )) {
    fail(`${spec.file} 是 zip 格式，当前 ${TAR} 是 GNU tar（不支持 zip）；请安装 bsdtar/libarchive`)
  }
  mkdirSync(dest, { recursive: true })
  const args = ['-xf', archive, '-C', dest]
  if (spec.strip) args.push(`--strip-components=${spec.strip}`)
  if (spec.include?.length) {
    // 成员名要带包内顶层目录（strip 只对解出来的路径生效）
    const prefix = spec.strip ? `${spec.file.replace(/\.(zip|tgz|tar\.gz)$/i, '')}/` : ''
    args.push(...spec.include.map((f) => `${prefix}${f}`))
  }
  const r = spawnSync(TAR, args, { encoding: 'utf8', windowsHide: true, timeout: 300_000 })
  if (r.status !== 0) fail(`解压 ${spec.file} 失败：${String(r.stderr ?? r.stdout ?? '').slice(0, 600)}`)
}

/**
 * embed Python 的 python3xx._pth 默认只有 `python312.zip` + `.`，且注释掉 `import site`，
 * 导致 Lib/site-packages 不在 sys.path。离线装配必须显式打开，否则 wheel 解了也 import 不到。
 */
function enableSitePackages(pythonDir) {
  const pth = readdirSync(pythonDir).find((f) => /^python3\d+\._pth$/i.test(f))
  if (!pth) fail(`embed Python 缺少 python3xx._pth：${pythonDir}`)
  const zip = pth.replace(/\._pth$/i, '.zip')
  // 用反斜杠是 Windows Python 的 _pth 惯例；import site 让 dist-info 可见
  writeFileSync(join(pythonDir, pth), `${zip}\n.\nLib\\site-packages\nimport site\n`, 'utf8')
  mkdirSync(join(pythonDir, 'Lib', 'site-packages'), { recursive: true })
}

/** 下载一个 URL 到临时文件；curl 优先，缺失时回落到 node fetch。 */
function download(url, dest) {
  log(`  下载 ${url}`)
  const tmp = `${dest}.part`
  const curl = spawnSync('curl', ['-fsSL', '--retry', '2', '--max-time', '600', '-o', tmp, url], {
    encoding: 'utf8', windowsHide: true, timeout: 620_000,
  })
  if (curl.status === 0 && existsSync(tmp)) return tmp
  // curl 不可用 / 失败 → node fetch（ESM 全局，Node 22+）
  try {
    const r = spawnSync(process.execPath, ['-e', [
      "const fs=require('fs');",
      `const u=${JSON.stringify(url)},d=${JSON.stringify(tmp)};`,
      'fetch(u,{redirect:"follow"}).then(async r=>{if(!r.ok)throw new Error("HTTP "+r.status);',
      'fs.writeFileSync(d,Buffer.from(await r.arrayBuffer()))}).catch(e=>{console.error(e);process.exit(1)})',
    ].join('')], { encoding: 'utf8', windowsHide: true, timeout: 620_000 })
    if (r.status === 0 && existsSync(tmp)) return tmp
    log(`  fetch 回落失败：${String(r.stderr ?? '').slice(0, 200)}`)
  } catch (e) {
    log(`  fetch 回落异常：${String(e).slice(0, 200)}`)
  }
  return null
}

/** 找现成物料：offline-dir → cache → payload 里已装配过的同名文件（不复用装配产物，避免脏）。 */
function cachedFile(spec) {
  for (const dir of [offlineDir, cacheDir]) {
    if (!dir) continue
    const p = join(dir, spec.file)
    if (existsSync(p)) return p
  }
  return null
}

function verifyBuffer(spec, buf) {
  const actual = sha256(buf)
  if (actual !== spec.sha256) {
    fail(`${spec.file} sha256 不匹配！期望 ${spec.sha256}，实际 ${actual}。` +
      ' 拒绝使用（镜像只加速下载，不能改变校验值；检查 lock 是否被改过或下载源被劫持）')
  }
  if (spec.size && buf.length !== spec.size) {
    fail(`${spec.file} 大小不匹配！期望 ${spec.size}，实际 ${buf.length}`)
  }
  return actual
}

// ---------------- 主流程 ----------------
if (!existsSync(LOCK)) fail(`缺少物料锁 ${LOCK}（应在仓库根目录）`)
const lock = JSON.parse(readFileSync(LOCK, 'utf8'))
if (lock.version !== 1 || !Array.isArray(lock.artifacts)) fail('物料锁格式非法：需要 version=1 与 artifacts 数组')
log(`物料 ${lock.artifacts.length} 项，平台 ${lock.platform}，offline=${offline}，payload=${payloadDir}`)

mkdirSync(cacheDir, { recursive: true })
const results = []

for (const spec of lock.artifacts) {
  let file = cachedFile(spec)
  if (file) {
    log(`${spec.id}: 命中缓存 ${file}`)
  } else if (offline) {
    fail(`${spec.id}: --offline 模式下缺少预置物料 ${spec.file}。` +
      ` 请用 --offline-dir 指向企业内网物料目录，或先联网跑一次本脚本填充缓存`);
  } else {
    let got = null
    for (const url of spec.urls ?? []) {
      got = download(url, join(cacheDir, spec.file))
      if (got) break
      log(`  ${url} 下载失败，尝试下一个源`)
    }
    if (!got) fail(`${spec.id}: 所有下载源均失败`)
    // 校验通过才落进 cache，避免坏文件污染后续构建
    const buf = readFileSync(got)
    verifyBuffer(spec, buf)
    file = join(cacheDir, spec.file)
    if (resolve(got) !== resolve(file)) {
      writeFileSync(file, buf)
      // 只删自己刚建的 .part，不做批量删除
      try { unlinkSync(got) } catch { /* 保留也无妨 */ }
    }
  }
  const buf = readFileSync(file)
  const digest = verifyBuffer(spec, buf)
  results.push({ id: spec.id, file: spec.file, version: spec.version ?? null, sha256: digest, size: buf.length })
  log(`${spec.id}: sha256 OK (${digest.slice(0, 12)}…, ${buf.length} bytes)`)
}

if (verifyOnly) {
  log(`校验完成：${results.length}/${lock.artifacts.length} 项物料完整`)
  process.exit(0)
}

// 装配顺序由 lock 数组保证：python 必须先于 wheel（wheel 要解进它的 site-packages）
mkdirSync(payloadDir, { recursive: true })
for (const spec of lock.artifacts) {
  const dest = join(payloadDir, spec.extractTo)
  extract(join(cacheDir, spec.file), dest, spec)
  if (spec.postExtract === 'enable-site-packages') enableSitePackages(dest)
  log(`${spec.id} → ${spec.extractTo.replace(/\\/g, '/')}`)
}

// 装配后的强断言：这些路径是 resolveRuntime / sidecar / Rust start_backend 的硬依赖
const asserts = [
  ['dependencies/node/node.exe', '内置 Node（Rust bundled_node 与 pnpm 执行器）'],
  ['dependencies/python/python.exe', '内置 Python（resolveRuntime(python) 候选）'],
  ['dependencies/python/python312._pth', 'embed site-packages 开关'],
  ['dependencies/python/Lib/site-packages/playwright/__init__.py', '离线 playwright'],
  ['dependencies/python/Lib/site-packages/playwright-1.55.0.dist-info/METADATA', 'importlib.metadata.version(playwright) 的 dist-info'],
  ['dependencies/pnpm/bin/pnpm.cjs', '内置 pnpm 入口'],
]
for (const [rel, why] of asserts) {
  const p = join(payloadDir, ...rel.split('/'))
  if (!existsSync(p)) fail(`装配产物缺 ${rel}（${why}）`)
}

// 离线自检：用刚装配的内置 python 真跑一次 probe，证明不依赖系统解释器 / 不联网
const py = join(payloadDir, 'dependencies/python/python.exe')
const probe = spawnSync(py, ['-c', "from importlib.metadata import version;print(version('playwright'))"], {
  encoding: 'utf8', windowsHide: true, timeout: 30_000,
  env: { ...process.env, PYTHONNOUSERSITE: '1' },
})
if (probe.status !== 0 || !String(probe.stdout ?? '').includes('1.55.0')) {
  fail(`离线 probe 未通过：${String(probe.stderr ?? probe.stdout ?? '').slice(0, 400)}`)
}
log(`离线 probe OK：内置 python ${String(probe.stdout).trim()}`)

const manifest = {
  lockVersion: lock.version,
  platform: lock.platform,
  createdAt: new Date().toISOString(),
  payloadRoot: payloadDir,
  artifactCount: results.length,
  artifacts: results,
  assertions: asserts.map(([path, why]) => ({ path, why })),
  offlineProbe: { command: 'python -c "from importlib.metadata import version;print(version(\'playwright\'))"', stdout: String(probe.stdout).trim() },
}
mkdirSync(dirname(join(payloadDir, 'artifacts.manifest.json')), { recursive: true })
writeFileSync(join(payloadDir, 'artifacts.manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
log(`装配完成：${results.length} 项物料，artifacts.manifest.json 已写入 ${payloadDir}`)
