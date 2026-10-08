/**
 * 目录压缩 / 解压执行（dasep-core / archive）。
 *
 * 工具策略（自动选择）：detectArchiveTools() 探测结果按优先级取可用项——
 * 7z（-tzip）> bsdtar（-a -cf，按扩展名自动 zip）> zip（-r）> node-zip（内置 zlib 兜底）。
 * 所有分支保留**顶层目录名**（如 logs/2026-10-07/ → zip 内 2026-10-07/...）。
 * 所有 catch 落日志（带调用栈），不静默吞错。
 */

import { spawn } from 'node:child_process'
import { constants as zlibConstants, deflateRawSync, inflateRawSync } from 'node:zlib'
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import type { ArchiveToolKind, CompressOptions, CompressResult, DecompressOptions, DecompressResult, ILogger } from 'dasep-common'
import { getDefaultLogger } from 'dasep-common'
import { detectArchiveTools } from './tools.ts'

// ---------- 工具运行辅助 ----------

function runTool(
    cmd: string,
    args: readonly string[],
    opts: { cwd?: string; logger?: ILogger; label: string },
): Promise<{ code: number | null; stderr: string }> {
    return new Promise((resolve) => {
        const child = spawn(cmd, [...args], { cwd: opts.cwd, windowsHide: true })
        let stderr = ''
        child.stderr?.on('data', (c) => { stderr += String(c) })
        child.on('error', (error) => {
            const msg = `归档工具启动失败（${opts.label} ${cmd}）：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
            const log = opts.logger ?? getDefaultLogger('dasep-archive')
            log.error(msg)
            resolve({ code: null, stderr })
        })
        child.on('close', (code) => resolve({ code, stderr }))
    })
}

function pickTool(kind: ArchiveToolKind | 'auto', logger?: ILogger): { kind: ArchiveToolKind; path: string | null } {
    const list = detectArchiveTools(logger)
    if (kind !== 'auto') {
        const hit = list.find((t) => t.kind === kind)
        if (hit !== undefined) return hit
        const msg = `指定归档工具 ${kind} 不可用，回退 node-zip`
        const log = logger ?? getDefaultLogger('dasep-archive')
        log.warn(msg)
        return { kind: 'node-zip', path: null }
    }
    return { kind: list[0].kind, path: list[0].path }
}

// ---------- node-zip：内置 ZIP 写入/解析（deflateRaw + 手工 ZIP 结构，零依赖）----------

/** CRC-32（查表法，兼容无 zlib.crc32 的 node）。 */
const CRC_TABLE = (() => {
    const t = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
        let c = n
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
        t[n] = c >>> 0
    }
    return t
})()
function crc32(buf: Buffer): number {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
}

/** DOS 时间/日期（ZIP 本地头字段）：取文件 mtime 或当前时间。 */
function dosDateTime(ms: number): { time: number; date: number } {
    const d = new Date(ms)
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2)
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
    return { time, date }
}

interface ZipEntryMeta {
    name: string
    method: number
    crc: number
    csize: number
    usize: number
    offset: number
}

/** 递归收集文件（不含目录自身）。 */
function collectFiles(dir: string): string[] {
    const out: string[] = []
    for (const name of readdirSync(dir)) {
        const p = join(dir, name)
        if (statSync(p).isDirectory()) out.push(...collectFiles(p))
        else out.push(p)
    }
    return out
}

/** 内置 ZIP 打包（deflate），保留顶层目录名。 */
function createZip(srcDir: string, outArchive: string, logger?: ILogger): { ok: boolean; entries: number; error?: string } {
    const baseName = srcDir.split(sep).filter((s) => s.length > 0).pop() ?? 'archive'
    const files = collectFiles(srcDir)
    const chunks: Buffer[] = []
    const central: Buffer[] = []
    const metas: ZipEntryMeta[] = []
    let offset = 0

    const nameBytes = (name: string): Buffer => Buffer.from(name, 'utf8')
    const flags = 0x0800 // UTF-8 文件名

    for (const file of files) {
        const rel = relative(srcDir, file)
        const entryName = `${baseName}/${rel.split(sep).join('/')}`
        const raw = readFileSync(file)
        const deflated = deflateRawSync(raw, { level: zlibConstants.Z_BEST_COMPRESSION })
        const method = deflated.length < raw.length ? 8 : 0
        const data = method === 8 ? deflated : raw
        const crc = crc32(raw)
        const { time, date } = dosDateTime(statSync(file).mtimeMs)

        const nameBuf = nameBytes(entryName)
        const local = Buffer.alloc(30)
        local.writeUInt32LE(0x04034b50, 0) // local file header sig
        local.writeUInt16LE(20, 4) // version needed
        local.writeUInt16LE(flags, 6)
        local.writeUInt16LE(method, 8)
        local.writeUInt16LE(time, 10)
        local.writeUInt16LE(date, 12)
        local.writeUInt32LE(crc, 14)
        local.writeUInt32LE(data.length, 18)
        local.writeUInt32LE(raw.length, 22)
        local.writeUInt16LE(nameBuf.length, 26)
        local.writeUInt16LE(0, 28) // extra len

        chunks.push(local, nameBuf, data)
        metas.push({ name: entryName, method, crc, csize: data.length, usize: raw.length, offset })
        offset += 30 + nameBuf.length + data.length
    }

    for (const m of metas) {
        const nameBuf = nameBytes(m.name)
        const cd = Buffer.alloc(46)
        cd.writeUInt32LE(0x02014b50, 0) // central dir sig
        cd.writeUInt16LE(20, 4) // version made by
        cd.writeUInt16LE(20, 6) // version needed
        cd.writeUInt16LE(flags, 8)
        cd.writeUInt16LE(m.method, 10)
        cd.writeUInt16LE(dosDateTime(Date.now()).time, 12)
        cd.writeUInt16LE(dosDateTime(Date.now()).date, 14)
        cd.writeUInt32LE(m.crc, 16)
        cd.writeUInt32LE(m.csize, 20)
        cd.writeUInt32LE(m.usize, 24)
        cd.writeUInt16LE(nameBuf.length, 28)
        cd.writeUInt16LE(0, 30) // extra
        cd.writeUInt16LE(0, 32) // comment
        cd.writeUInt16LE(0, 34) // disk
        cd.writeUInt16LE(0, 36) // internal attr
        cd.writeUInt32LE(0, 38) // external attr
        cd.writeUInt32LE(m.offset, 42)
        central.push(cd, nameBuf)
    }

    const cdStart = offset
    const cdSize = central.reduce((a, b) => a + b.length, 0)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(0, 4)
    eocd.writeUInt16LE(0, 6)
    eocd.writeUInt16LE(metas.length, 8)
    eocd.writeUInt16LE(metas.length, 10)
    eocd.writeUInt32LE(cdSize, 12)
    eocd.writeUInt32LE(cdStart, 16)
    eocd.writeUInt16LE(0, 20)

    try {
        writeFileSync(outArchive, Buffer.concat([...chunks, ...central, eocd]))
        return { ok: true, entries: metas.length }
    } catch (error) {
        const msg = `node-zip 写入失败 ${outArchive}：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
        const log = logger ?? getDefaultLogger('dasep-archive')
        log.error(msg)
        return { ok: false, entries: 0, error: msg }
    }
}

/** 内置 ZIP 解析（EOCD → 中央目录 → 本地头 → 提取/inflate）。 */
function extractZip(archivePath: string, outDir: string, logger?: ILogger): { ok: boolean; entries: number; error?: string } {
    try {
        const buf = readFileSync(archivePath)
        // 尾部找 EOCD
        let eocd = -1
        for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
            if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
        }
        if (eocd < 0) throw new Error(`ZIP 缺少 EOCD 记录：${archivePath}`)
        const cdCount = buf.readUInt16LE(eocd + 10)
        const cdOffset = buf.readUInt32LE(eocd + 16)

        let entries = 0
        let pos = cdOffset
        for (let i = 0; i < cdCount; i++) {
            if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error(`ZIP 中央目录损坏 @${pos}`)
            const method = buf.readUInt16LE(pos + 10)
            const csize = buf.readUInt32LE(pos + 20)
            const usize = buf.readUInt32LE(pos + 24)
            const nameLen = buf.readUInt16LE(pos + 28)
            const extraLen = buf.readUInt16LE(pos + 30)
            const commentLen = buf.readUInt16LE(pos + 32)
            const localOffset = buf.readUInt32LE(pos + 42)
            const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen)
            pos += 46 + nameLen + extraLen + commentLen

            // 目录条目（以 / 结尾）→ 建目录即可
            if (name.endsWith('/')) {
                mkdirSync(join(outDir, name), { recursive: true })
                continue
            }
            // 本地文件头：30 字节 + name + extra
            if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`ZIP 本地头损坏 @${localOffset}`)
            const lNameLen = buf.readUInt16LE(localOffset + 26)
            const lExtraLen = buf.readUInt16LE(localOffset + 28)
            const dataStart = localOffset + 30 + lNameLen + lExtraLen
            const data = buf.subarray(dataStart, dataStart + csize)
            const content = method === 0 ? data : inflateRawSync(data)
            if (content.length !== usize) throw new Error(`ZIP 解压长度不符：${name}`)

            const target = join(outDir, name)
            mkdirSync(dirname(target), { recursive: true })
            writeFileSync(target, content)
            entries++
        }
        return { ok: true, entries }
    } catch (error) {
        const msg = `node-zip 解压失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
        const log = logger ?? getDefaultLogger('dasep-archive')
        log.error(msg)
        return { ok: false, entries: 0, error: msg }
    }
}

// ---------- 对外 API ----------

/**
 * 压缩目录（保留顶层目录名）到 outArchive。
 * tool='auto' 时按探测优先级自动选择；所有失败路径落日志（带 stack）。
 */
export async function compressDir(srcDir: string, outArchive: string, opts: CompressOptions = {}): Promise<CompressResult> {
    const logger = opts.logger
    const fail = (error: unknown, tool?: ArchiveToolKind): CompressResult => {
        const msg = `压缩失败 ${srcDir} → ${outArchive}：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
        const log = logger ?? getDefaultLogger('dasep-archive')
        log.error(msg)
        return { ok: false, tool, error: msg }
    }

    try {
        const st = statSync(srcDir)
        if (!st.isDirectory()) return fail(new Error(`不是目录：${srcDir}`))
    } catch (error) {
        return fail(error)
    }

    const { kind, path } = pickTool(opts.tool ?? 'auto', logger)

    // 外部工具失败回落 node-zip（Windows 下外部 tar/zip 常读不了被进程写锁的日志文件；
    // node fs 打开文件带共享读，node-zip 兜底恒可用）。
    const fallbackToNodeZip = async (reason: string): Promise<CompressResult> => {
        const warn = `外部工具 ${kind} 失败，回落 node-zip（${reason}）`
        const log = logger ?? getDefaultLogger('dasep-archive')
        log.warn(warn)
        try {
            const r = createZip(srcDir, outArchive, logger)
            if (!r.ok) return { ok: false, tool: 'node-zip', error: r.error }
            const bytes = statSync(outArchive).size
            log.info(`压缩完成（回落）：${outArchive}（${bytes} 字节，工具=node-zip）`)
            return { ok: true, archivePath: outArchive, tool: 'node-zip', bytes, entries: r.entries }
        } catch (error) {
            const msg = `node-zip 回落失败 ${srcDir} → ${outArchive}：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
            const log2 = logger ?? getDefaultLogger('dasep-archive')
            log2.error(msg)
            return { ok: false, tool: 'node-zip', error: msg }
        }
    }

    try {
        let ok = false
        if (kind === 'node-zip') {
            const r = createZip(srcDir, outArchive, logger)
            if (!r.ok) return { ok: false, tool: 'node-zip', error: r.error }
            ok = true
        } else if (kind === '7z' && path !== null) {
            // 7z a -tzip out.zip <dir> —— 保留顶层目录
            const r = await runTool(path, ['a', '-tzip', outArchive, srcDir, '-y'], { logger, label: '7z' })
            ok = r.code === 0
            if (!ok) return await fallbackToNodeZip(`7z 退出码 ${String(r.code)}：${r.stderr.slice(0, 400)}`)
        } else if (kind === 'bsdtar' && path !== null) {
            // bsdtar -a -cf out.zip <dir> —— -a 按扩展名自动格式，保留顶层目录
            const r = await runTool(path, ['-a', '-cf', outArchive, srcDir], { logger, label: 'bsdtar' })
            ok = r.code === 0
            if (!ok) return await fallbackToNodeZip(`bsdtar 退出码 ${String(r.code)}：${r.stderr.slice(0, 400)}`)
        } else if (kind === 'zip' && path !== null) {
            // zip -r out.zip <basename>（cwd=父目录，保留顶层目录）
            const baseName = srcDir.split(sep).filter((s) => s.length > 0).pop() ?? 'archive'
            const r = await runTool(path, ['-r', outArchive, baseName], { cwd: dirname(srcDir), logger, label: 'zip' })
            ok = r.code === 0
            if (!ok) return await fallbackToNodeZip(`zip 退出码 ${String(r.code)}：${r.stderr.slice(0, 400)}`)
        } else {
            return fail(new Error(`工具 ${kind} 不可用且无 path（探测异常）`), kind)
        }

        const bytes = statSync(outArchive).size
        if (!ok || bytes === 0) return fail(new Error(`产物为空或失败：${outArchive}`), kind)
        const log = logger ?? getDefaultLogger('dasep-archive')
        log.info(`压缩完成：${outArchive}（${bytes} 字节，工具=${kind}）`)
        return { ok: true, archivePath: outArchive, tool: kind, bytes }
    } catch (error) {
        return fail(error, kind)
    }
}

/**
 * 解压归档到 outDir（自动创建）。
 * tool='auto' 时按 [7z, bsdtar, unzip, node-zip] 探测顺序选择可用项。
 */
export async function decompressArchive(archivePath: string, outDir: string, opts: DecompressOptions = {}): Promise<DecompressResult> {
    const logger = opts.logger
    const fail = (error: unknown, tool?: ArchiveToolKind): DecompressResult => {
        const msg = `解压失败 ${archivePath} → ${outDir}：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
        const log = logger ?? getDefaultLogger('dasep-archive')
        log.error(msg)
        return { ok: false, tool, error: msg }
    }

    try {
        if (!statSync(archivePath).isFile()) return fail(new Error(`不是文件：${archivePath}`))
        mkdirSync(outDir, { recursive: true })
    } catch (error) {
        return fail(error)
    }

    // 解压候选：7z > bsdtar > unzip > node-zip
    const list = detectArchiveTools(logger)
    const order: ArchiveToolKind[] = ['7z', 'bsdtar', 'unzip', 'node-zip']
    let chosen: { kind: ArchiveToolKind; path: string | null } | null = null
    if (opts.tool !== undefined && opts.tool !== 'auto') {
        chosen = list.find((t) => t.kind === opts.tool) ?? { kind: 'node-zip', path: null }
    } else {
        for (const k of order) {
            const hit = list.find((t) => t.kind === k)
            if (hit !== undefined) { chosen = hit; break }
        }
        chosen ??= { kind: 'node-zip', path: null }
    }
    if (chosen === null) chosen = { kind: 'node-zip', path: null }

    try {
        if (chosen.kind === 'node-zip') {
            const r = extractZip(archivePath, outDir, logger)
            if (!r.ok) return { ok: false, tool: 'node-zip', error: r.error }
            logger?.info(`解压完成：${outDir}（${r.entries} 条，node-zip）`)
            return { ok: true, outDir, entries: r.entries }
        }
        if (chosen.path === null) return fail(new Error(`工具 ${chosen.kind} 探测无 path`), chosen.kind)
        let r: { code: number | null; stderr: string }
        if (chosen.kind === '7z') {
            r = await runTool(chosen.path, ['x', archivePath, `-o${outDir}`, '-y'], { logger, label: '7z' })
        } else if (chosen.kind === 'bsdtar') {
            r = await runTool(chosen.path, ['-xf', archivePath, '-C', outDir], { logger, label: 'bsdtar' })
        } else {
            r = await runTool(chosen.path, ['-o', outDir, archivePath], { logger, label: 'unzip' })
        }
        if (r.code !== 0) return fail(new Error(`${chosen.kind} 退出码 ${String(r.code)}：${r.stderr.slice(0, 400)}`), chosen.kind)
        logger?.info(`解压完成：${outDir}（工具=${chosen.kind}）`)
        return { ok: true, outDir }
    } catch (error) {
        return fail(error, chosen.kind)
    }
}

/** 供上层取归档文件名（扩展名统一 .zip）。 */
export function archiveFileName(dateKey: string): string {
    return `${dateKey}.zip`
}
