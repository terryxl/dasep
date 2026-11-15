/**
 * 回归守卫：openapi-forge 录制 sidecar 在**任意安装形态**下都能被找到。
 *
 * 背景（2026-11-15）：openapi_record_start 报「录制脚本缺失：…/backend/dist/openapi-forge/recorder/main.py」。
 * 根因是 session.ts#recorderDir() 按 import.meta.url 同级（= backend/dist）找 recorder/，
 * 但 main.py 是随模块源码分发的静态资源（backend/src/.../recorder），tsc 不会产出 .py，
 * dist 又被 .gitignore —— 于是路径永远不存在。
 *
 * 约定：
 *  - 真源 = backend/src/openapi-forge/recorder/（与 dasep-modules/<module>/skills 同形态，随模块树分发）；
 *  - 构建脚本把静态资源同步一份到 backend/dist，兼容「只分发产物」的安装形态；
 *  - 运行时按候选顺序找（env → JS 同级 → dist 反查 src），不能只认 dist 同级。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const backend = join(root, 'dasep-modules', 'dasep-business', 'backend')
const srcRecorder = join(backend, 'src', 'openapi-forge', 'recorder')
const distRecorder = join(backend, 'dist', 'openapi-forge', 'recorder')
const distSession = join(backend, 'dist', 'openapi-forge', 'session.js')

test('录制 sidecar 真源在模块源码树里（不依赖 tsc 产物）', () => {
  assert.ok(existsSync(join(srcRecorder, 'main.py')), `缺真源：${join(srcRecorder, 'main.py')}`)
  const source = readFileSync(join(srcRecorder, 'main.py'), 'utf8')
  assert.match(source, /def health\(/, 'main.py 应实现 health（node 侧会先探活）')
  assert.match(source, /playwright\.async_api/, 'main.py 应通过 playwright 连接浏览器')
})

test('构建脚本会把非 TS 静态资源同步进 dist', () => {
  const script = readFileSync(join(root, 'scripts', 'build-module-backends.mjs'), 'utf8')
  assert.match(script, /copyStaticAssets/, '构建脚本必须保留静态资源复制逻辑')
  assert.match(script, /\.py/, '复制白名单必须包含 .py')
  assert.match(script, /\.venv/, '复制必须跳过 .venv，别把虚拟环境打进产物')
})

test('session.ts 的资源解析不能只认 dist 同级', () => {
  const code = readFileSync(join(backend, 'src', 'openapi-forge', 'session.ts'), 'utf8')
  assert.match(code, /export function recorderCandidates/, '候选解析应可导出供守卫验证')
  assert.match(code, /DASEP_OPENAPI_FORGE_RECORDER_DIR/, '应支持部署时覆盖资源目录')
  assert.match(code, /'src', 'openapi-forge', 'recorder'/, '必须能从 backend/dist 反查回 backend/src')
})

test('dist 形态下候选目录确实能命中含 main.py 的目录', async (t) => {
  if (!existsSync(distSession)) {
    t.skip('backend/dist 未构建（dev-all / build:modules 后才存在）')
    return
  }
  const { recorderCandidates } = await import(pathToFileURL(distSession).href)
  const candidates = recorderCandidates()
  assert.ok(candidates.length >= 2, '至少要有「JS 同级」与「反查 src」两条候选')

  const hit = candidates.find((d) => existsSync(join(d, 'main.py')))
  assert.ok(hit, `所有候选都找不到 main.py：${candidates.join(' | ')}`)
  assert.ok(existsSync(join(hit, 'main.py')))

  // 反查 src 的候选必须存在且指向真源：即使 dist 副本被精简掉，安装版仍能跑。
  const srcCandidate = candidates.find((d) => d === resolve(srcRecorder))
  assert.ok(srcCandidate, `候选里必须有源码真源 ${srcRecorder}，实际：${candidates.join(' | ')}`)

  // 构建副本与真源内容一致（复制没漏 / 没串版本）。
  if (existsSync(join(distRecorder, 'main.py'))) {
    assert.equal(
      readFileSync(join(distRecorder, 'main.py'), 'utf8'),
      readFileSync(join(srcRecorder, 'main.py'), 'utf8'),
      'dist 副本应与 src 真源一致；不一致说明构建脚本没跑或复制被跳过',
    )
  }
})
