/**
 * P3 守卫：安装包资源编排 / 目录层级 / 首启注入。
 *
 * 全部是静态断言，不真的跑 tauri build（那需要完整工具链与签名），
 * 但能保证「配置漂移 / 资源漏打 / 目录被打平」这几类事故在 CI 就暴露。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const CONF = join(ROOT, 'dasep-desktop/src-tauri/tauri.conf.json')
const PACKAGER = join(ROOT, 'scripts/package-desktop.mjs')
const PREPARE = join(ROOT, 'scripts/prepare-runtime.mjs')
const BOOTSTRAP = join(ROOT, 'dasep-desktop/host/dasep-runtime-bootstrap.ts')
const RUST = join(ROOT, 'dasep-desktop/src-tauri/src/desktop/runtime.rs')

test('tauri.conf.json：beforeBuildCommand 走唯一编排入口，resources 保住目录层级', () => {
  const c = JSON.parse(readFileSync(CONF, 'utf8'))
  assert.match(c.build.beforeBuildCommand, /package-desktop\.mjs/,
    '打包前必须跑 package-desktop.mjs（直接 pnpm build:web 会打出没有资源的残包）')
  assert.equal(c.build.frontendDist, '../dist')
  assert.ok(c.bundle.resources, 'bundle.resources 必须声明')
  // map 形式 + 目录映射到空目标 → 保留层级；glob 数组会打平
  assert.equal(typeof c.bundle.resources, 'object')
  assert.ok(!Array.isArray(c.bundle.resources), '不能用 glob 数组（Tauri 会打平目录）')
  const entries = Object.entries(c.bundle.resources)
  assert.ok(entries.some(([k, v]) => k.includes('runtime-payload/resources') && v === ''),
    'payload 目录应整体映射到 resources 根，保留 dasep-modules/ config/ host/ 层级')
  for (const [k] of entries) assert.ok(!k.includes('**'), `不要用 glob（会打平）：${k}`)
})

test('package-desktop.mjs：真源校验 → 模块产物 → payload → web → 清单 → 验收，顺序固定', () => {
  const s = readFileSync(PACKAGER, 'utf8')
  const pos = (needle) => {
    const i = s.indexOf(needle)
    assert.ok(i >= 0, `缺少步骤 ${needle}`)
    return i
  }
  // 用「真实调用语句」而非字符串首现位置（注释里也会提到脚本名）
  assert.ok(pos('R.validateManifest(') < pos("run(process.execPath, [join(ROOT, 'scripts/build-module-backends.mjs')])"))
  assert.ok(s.indexOf("'scripts/build-module-backends.mjs'") < s.indexOf("'scripts/build-module-frontends.mjs'"))
  assert.ok(s.indexOf("'scripts/build-module-frontends.mjs'") < s.indexOf("'--payload', PAYLOAD"))
  assert.ok(s.indexOf("'--payload', PAYLOAD") < s.indexOf("'build:web'"))
  assert.ok(s.indexOf("'build:web'") < s.indexOf("writeFileSync(join(PAYLOAD, 'bundle.manifest.json')"))
  assert.ok(s.indexOf("writeFileSync(join(PAYLOAD, 'bundle.manifest.json')") < s.indexOf('验收通过'))
  assert.ok(s.includes('CODEBUDDY_SAFE_DELETE_ENABLED'), 'vite 清 dist 需关掉批量删除守卫')
  // 关键资源层级断言
  for (const p of [
    'dasep-modules/dasep-business/backend/dist/openapi-forge/recorder/main.py',
    'config/app.json',
    'host/dasep-module-backend.ts',
  ]) assert.ok(s.includes(p), `验收清单缺 ${p}`)
  assert.ok(s.includes("basename(f.path) === 'SKILL.md'"), '必须断言技能资源进包')
})

test('prepare-runtime.mjs：静态资源白名单必须含 .ts（host 插件是 .ts 源码）', () => {
  const s = readFileSync(PREPARE, 'utf8')
  const m = /const EXTS = new Set\(\[([^\]]+)\]\)/.exec(s)
  assert.ok(m, '找不到 EXTS 白名单')
  for (const ext of ['.py', '.ts', '.tsx', '.js', '.md', '.json', '.yml']) {
    assert.ok(m[1].includes(`'${ext}'`), `资源白名单缺 ${ext}（release 会找不到文件）`)
  }
  assert.ok(s.includes("new Set(['node_modules', '.venv'") || s.includes("SKIP = new Set"), '必须跳过 venv / node_modules')
  // emit 是默认分支（无条件），安装只在 --install 分支：确保联网动作被隔离
  assert.ok(s.includes("args.has('--install')"), '安装必须由 --install 显式触发')
  const installBranch = s.indexOf("args.has('--install')")
  const defaultBranch = s.indexOf('// 默认（dev-all 调用）')
  assert.ok(installBranch > 0 && defaultBranch > installBranch, '默认分支不能联网')
  assert.ok(s.slice(installBranch).includes('installCore(manifest, io, root)'), 'installCore 只能在 --install 分支调用')
  assert.ok(s.slice(defaultBranch).includes('writeStatus('), '默认分支要刷新状态')
  assert.ok(!s.slice(defaultBranch).includes('pip'), '默认分支不得出现 pip 调用')
  assert.ok(s.includes('postInstall'), 'playwright 的 postInstall=none 必须被尊重，不下载 chromium')
})

test('bootstrap 插件：非阻塞、失败隔离、不递归删用户目录', () => {
  const s = readFileSync(BOOTSTRAP, 'utf8')
  assert.ok(s.includes("export const inject = ['webServer', 'connection']"), '必须声明 inject，cordis 未声明属性会抛错')
  assert.ok(s.includes('setTimeout('), '首启任务必须异步，不能阻塞 setup')
  assert.ok(s.includes('.unref?.()'), '定时器不能拖住退出')
  assert.ok(s.includes('DASEP_RUNTIME_AUTO_INSTALL'), '要有一键关闭自动安装的开关')
  assert.ok(!s.includes('rmSync') && !s.includes('rm('), '禁止递归删用户运行时目录（旧 digest 保留待回收）')
  assert.ok(s.includes('renameSync'), 'payload 复制必须原子 rename 到 .staging')
  for (const k of ['status', 'install', 'verify']) {
    assert.ok(s.includes(`key === '${k}'`), `RPC 缺 ${k}`)
  }
  assert.ok(s.includes('runPrepare([\'--install\']') || s.includes("runPrepare(['--install']"))
})

test('Rust：dev 不生效、release 注入 env、start_backend 必须 gated', () => {
  const s = readFileSync(RUST, 'utf8')
  assert.ok(s.includes('runtime.json'), '以 runtime.json 是否存在区分 dev / release')
  assert.ok(s.includes('!runtime_json.exists()'), 'dev 必须直接返回，不抢 dev-all 的进程')
  for (const k of ['DASEP_RESOURCE_DIR', 'DASEP_BUNDLED_RUNTIME', 'DASEP_MODULES_ROOT', 'DASEP_HOST_ROOT']) {
    assert.ok(s.includes(k), `缺 env 注入 ${k}`)
  }
  assert.ok(s.includes('if !node.exists() || !dsh_entry.exists()'), 'start_backend 必须 gated，不能静默拉起跑不起来的进程')
  const mod = readFileSync(join(ROOT, 'dasep-desktop/src-tauri/src/desktop/mod.rs'), 'utf8')
  assert.ok(mod.includes('pub mod runtime'), 'runtime.rs 必须挂进 desktop 模块')
  const lib = readFileSync(join(ROOT, 'dasep-desktop/src-tauri/src/lib.rs'), 'utf8')
  assert.ok(lib.includes('inject_bundled_env(app)'), 'setup 必须调 inject_bundled_env')
})

test('插件登记与 dev-all 插桩：顺序在 common 编译之后、启动进程之前', () => {
  const s = readFileSync(join(ROOT, 'scripts/dev-all.js'), 'utf8')
  assert.ok(s.includes("{ id: 'dasep-runtime-bootstrap', file: 'dasep-runtime-bootstrap.ts' }"),
    '新 host 插件必须登记进 DASEP_HOST_PLUGINS')
  const commonBuild = s.indexOf("tsc', '-p', 'dasep-common/tsconfig.json'")
  const emit = s.indexOf("prepare-runtime.mjs'), '--emit'")
  const configSeed = s.indexOf('ensureRuntimeConfig()', emit > 0 ? emit : 0)
  assert.ok(commonBuild >= 0 && emit > commonBuild, 'emit 必须在 dasep-common 真编之后（依赖 dist/runtime）')
  assert.ok(configSeed > emit, 'emit 必须在 ensureRuntimeConfig() 之前')
})

test('★ config/ 没有被塞进构建期文件', () => {
  assert.ok(existsSync(join(ROOT, 'runtime-dependencies.yml')))
  assert.ok(!existsSync(join(ROOT, 'config/runtime-dependencies.yml')))
  const readme = readFileSync(join(ROOT, 'config/README.md'), 'utf8')
  assert.ok(readme.includes('唯一真源'), 'config/README.md 的既有语义不应被改动')
})
