/**
 * make-overlay.mjs —— 生成 DSH 运行时 overlay（dasep-frontend.patch.yml 的动态副本）。
 *
 * 仓库里的 dasep-frontend.patch.yml 不再写死绝对路径（用 {{DESKTOP_URL}} / {{DESKTOP_PATH}}
 * 占位符），本脚本把占位符替换成实际项目路径、并把 webserver `port:` 换成实际端口后，
 * 落到 DSH 运行时目录（~/.dasep/dsh/runtime/dasep-frontend.patch.yml）供 `pnpm dsh --patch` 使用。
 * dev-all.js 的 writeRuntimePatch 与之等价；此文件供 dsh:host 等手动入口复用同一逻辑。
 *
 * 用法：
 *   node scripts/make-overlay.mjs [port]           # 默认 18818
 *   DASEP_DSH_HOME=<dir> node scripts/make-overlay.mjs
 *   输出 overlay 的绝对路径到 stdout（供脚本消费）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { homedir } from 'node:os'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const desktop = join(root, 'dasep-desktop')
const srcPath = join(desktop, 'host', 'dasep-frontend.patch.yml')
const dshHome = process.env.DASEP_DSH_HOME ?? join(homedir(), '.dasep', 'dsh')
const outPath = join(dshHome, 'runtime', 'dasep-frontend.patch.yml')
const port = process.argv[2] ?? process.env.DASEP_DSH_PORT ?? '18818'

const text = readFileSync(srcPath, 'utf8')
const portLine = /^([ \t]*)port:[ \t]*\d+([ \t]*)$/m
if (!portLine.test(text)) {
  throw new Error(`未找到可替换的 \`port:\` 行：${srcPath}`)
}
const overlay = text
  .replace(portLine, `$1port: ${port}$2`)
  .replaceAll('{{DESKTOP_URL}}', pathToFileURL(desktop).href)
  .replaceAll('{{DESKTOP_PATH}}', desktop.replace(/\\/g, '/'))
if (overlay.includes('{{DESKTOP')) {
  throw new Error('存在未替换的路径占位符，停止生成')
}
mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, overlay, 'utf8')
console.log(outPath)
