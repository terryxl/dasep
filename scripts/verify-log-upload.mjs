/**
 * 日志归档上传验证脚本（node 直跑编译产物；执行目录：仓库根）。
 *
 * 用法：node scripts/verify-log-upload.mjs [日期，缺省今天]
 * 验证：工具探测 → 压缩日志目录 → 解压回读 → uploadDayLogsToSaaS（本地不可达地址，验证错误路径不抛）。
 */
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import {
    detectArchiveTools,
    compressDir,
    decompressArchive,
    uploadDayLogsToSaaS,
} from '../dasep-core/dist/index.js'

// 今天（本地时区）
const now = new Date()
const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
const dateInput = process.argv[2] ?? today
const logDir = join(homedir(), '.dasep', 'logs', dateInput)

console.log(`[verify] 日期=${dateInput}  日志目录=${logDir}`)
if (!existsSync(logDir)) {
    console.error(`[verify] 目录不存在（该日期无日志）：${logDir}`)
    process.exit(1)
}

// 1) 工具探测
const tools = detectArchiveTools()
console.log(`[verify] 可用归档工具：${tools.map((t) => `${t.kind}@${t.path ?? 'builtin'}`).join(' | ')}`)

// 2) 压缩
const outZip = join(tmpdir(), `dasep-verify-${Date.now()}.zip`)
const c = await compressDir(logDir, outZip)
console.log(`[verify] 压缩 ok=${c.ok} tool=${c.tool} bytes=${c.bytes} error=${c.error ?? '-'}`)
if (!c.ok) process.exit(1)

// 3) 解压回读（验证产物可用）
const outDir = join(tmpdir(), `dasep-verify-out-${Date.now()}`)
const d = await decompressArchive(outZip, outDir)
console.log(`[verify] 解压 ok=${d.ok} entries=${d.entries} error=${d.error ?? '-'}`)

// 4) 上传编排（baseUrl 指向不可达端口，验证失败路径不抛、压缩包保留）
const u = await uploadDayLogsToSaaS(dateInput, { baseUrl: 'http://127.0.0.1:9' })
console.log(`[verify] uploadDayLogsToSaaS ok=${u.ok} compressed=${u.compressed} uploaded=${u.uploaded} tool=${u.tool} bytes=${u.bytes}`)
console.log(`[verify]    archivePath=${u.archivePath}`)
console.log(`[verify]    error=${u.error ?? '-'}`)

console.log('[verify] 完成')
