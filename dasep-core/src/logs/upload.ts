/**
 * 按日期归档并上传日志到 SaaS（dasep-core / logs）。
 *
 * 流程：解析日期（2026-10-07 / 2026-10-7 等）→ 定位 ~/.dasep/logs/<dateKey> →
 * 压缩为 zip（工具自动选择，见 core/archive）→ POST 到
 * `{baseUrl ?? SAAS_API_BASE}{PATH_LOG_BUNDLE_UPLOAD}`（body=zip 二进制，免 MAC）。
 *
 * 云端实现暂缺（docs/dasep/SAAS-API.zh.md 为空）：上传请求真实发出，
 * 失败不抛异常，落日志（带 stack）后以 uploaded=false 返回——本地压缩始终可用。
 * 所有 catch 均落日志（含调用栈/代码行），不静默吞错。
 */

import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { PATH_LOG_BUNDLE_UPLOAD, getLogRoot, parseDateInput } from 'dasep-common'
import type { UploadDayLogsOptions, UploadDayLogsResult } from 'dasep-common'
import { compressDir, archiveFileName } from '../archive/compress.ts'
import { resolveSaasBaseUrl } from '../config/saas-base.ts'

/**
 * 把指定日期的日志目录（~/.dasep/logs/<dateKey>）压缩为 zip 并上传到 SaaS。
 * @param dateInput - 如 `2026-10-07` / `2026-10-7` / `2026/10/7`。
 * @returns 结构化结果；压缩失败或目录不存在 → ok=false（不上传）；上传失败 → uploaded=false（压缩包保留本地）。
 */
export async function uploadDayLogsToSaaS(dateInput: string, opts: UploadDayLogsOptions = {}): Promise<UploadDayLogsResult> {
    const logger = opts.logger
    const fail = (error: unknown): UploadDayLogsResult => {
        const msg = `日志归档上传失败（${dateInput}）：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
        console.error(`[dasep-logs-upload] ${msg}`)
        logger?.error(msg)
        return {
            ok: false,
            dateKey: '',
            logDir: '',
            dirExists: false,
            archivePath: '',
            compressed: false,
            uploaded: false,
            error: msg,
        }
    }

    // 1) 解析日期
    const parsed = parseDateInput(dateInput)
    if (!parsed.ok) {
        const msg = `日期解析失败：${parsed.error}`
        console.error(`[dasep-logs-upload] ${msg}`)
        logger?.error(msg)
        return {
            ok: false,
            dateKey: '',
            logDir: '',
            dirExists: false,
            archivePath: '',
            compressed: false,
            uploaded: false,
            error: parsed.error,
        }
    }
    const { dateKey } = parsed

    // 2) 定位日志目录
    const logDir = join(getLogRoot(), dateKey)
    let dirExists = false
    try {
        dirExists = statSync(logDir).isDirectory()
    } catch {
        dirExists = false
    }
    if (!dirExists) {
        const msg = `日志目录不存在：${logDir}（该日期无日志或未启用归档）`
        console.error(`[dasep-logs-upload] ${msg}`)
        logger?.error(msg)
        return { ok: false, dateKey, logDir, dirExists: false, archivePath: '', compressed: false, uploaded: false, error: msg }
    }

    // 3) 压缩到 ~/.dasep/logs/archive/<dateKey>.zip
    const archiveDir = join(getLogRoot(), 'archive')
    let archivePath = ''
    try {
        mkdirSync(archiveDir, { recursive: true })
        archivePath = join(archiveDir, archiveFileName(dateKey))
    } catch (error) {
        return fail(error)
    }

    const compressed = await compressDir(logDir, archivePath, {
        tool: opts.tool ?? 'auto',
        logger: logger?.child('archive'),
    })
    if (!compressed.ok) {
        return {
            ok: false,
            dateKey,
            logDir,
            dirExists: true,
            archivePath,
            compressed: false,
            uploaded: false,
            error: compressed.error,
        }
    }

    // 4) 上传（免 MAC；云端未就绪时真实请求失败 → uploaded=false，不抛）
    const baseUrl = (opts.baseUrl ?? resolveSaasBaseUrl(opts.configDir)).replace(/\/+$/, '')
    const url = `${baseUrl}${PATH_LOG_BUNDLE_UPLOAD}`
    let uploaded = false
    try {
        const body = readFileSync(archivePath)
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/zip',
                ...(opts.token !== undefined ? { authorization: `Bearer ${opts.token}` } : {}),
            },
            body,
        })
        uploaded = res.ok
        if (!uploaded) {
            const msg = `日志包上传被拒：HTTP ${res.status}（${url}）`
            console.warn(`[dasep-logs-upload] ${msg}`)
            logger?.warn(msg)
        } else {
            const msg = `日志包上传成功：${url}（${compressed.bytes ?? 0} 字节）`
            console.log(`[dasep-logs-upload] ${msg}`)
            logger?.info(msg)
        }
    } catch (error) {
        const msg = `日志包上传请求失败（${url}）：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
        console.warn(`[dasep-logs-upload] ${msg}`)
        logger?.warn(msg)
        uploaded = false
    }

    return {
        ok: true,
        dateKey,
        logDir,
        dirExists: true,
        archivePath,
        tool: compressed.tool,
        compressed: true,
        uploaded,
        entries: compressed.entries,
        bytes: compressed.bytes,
        ...(uploaded ? {} : { error: '上传未完成（云端不可达或拒绝），压缩包已保留本地：' + archivePath }),
    }
}
