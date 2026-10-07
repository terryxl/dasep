/** node-zip 兜底分支验证（压缩→解压→内容抽样比对；另用 node-zip 解析 bsdtar 产物）。 */
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { compressDir, decompressArchive } from '../dasep-core/dist/index.js'

const logDir = join(homedir(), '.dasep', 'logs', '2026-10-07')

// A) node-zip 压缩 → node-zip 解压 → 内容比对
const zipN = join(tmpdir(), `dasep-nz-${Date.now()}.zip`)
const c = await compressDir(logDir, zipN, { tool: 'node-zip' })
console.log(`[nz] compress ok=${c.ok} tool=${c.tool} bytes=${c.bytes} entries=${c.entries} error=${c.error ?? '-'}`)
const outN = join(tmpdir(), `dasep-nz-out-${Date.now()}`)
const d = await decompressArchive(zipN, outN, { tool: 'node-zip' })
console.log(`[nz] decompress ok=${d.ok} entries=${d.entries} error=${d.error ?? '-'}`)

// 抽样比对：取日志目录第一个文件，比对原文件与解压产物字节
const first = readdirSync(logDir, { withFileTypes: true }).find((e) => e.isFile())
if (first) {
    const orig = readFileSync(join(logDir, first.name))
    const restored = readFileSync(join(outN, '2026-10-07', first.name))
    const same = orig.equals(restored)
    console.log(`[nz] 内容比对 ${first.name}: ${same ? '一致' : '不一致(!!)'} (${orig.length} bytes)`)
}

// B) 用 node-zip 解析 bsdtar 产物（跨实现兼容）
const zipT = join(tmpdir(), `dasep-tar-${Date.now()}.zip`)
const ct = await compressDir(logDir, zipT, { tool: 'bsdtar' })
const outT = join(tmpdir(), `dasep-tar-out-${Date.now()}`)
const dt = await decompressArchive(zipT, outT, { tool: 'node-zip' })
console.log(`[nz] 解析 bsdtar 产物 ok=${dt.ok} entries=${dt.entries} error=${dt.error ?? '-'}`)

// C) 统计解压树文件数（都应有内容）
function countFiles(dir) {
    if (!existsSync(dir)) return 0
    let n = 0
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) n += countFiles(join(dir, e.name))
        else n += 1
    }
    return n
}
console.log(`[nz] 解压树文件数 outN=${countFiles(outN)} outT=${countFiles(outT)}`)
console.log('[nz] 完成')
