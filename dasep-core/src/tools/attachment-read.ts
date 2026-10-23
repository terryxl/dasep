/**
 * readAttachment —— 读取 DSH 附件内容（附件卡片预览 / 打开所在目录的后端能力）。
 *
 * DSH 附件是**内容寻址**存储：`attachmentId` 形如 `sha256:<64hex>`，真实文件位于
 * `<DSH_HOME>/attachments/v1/objects/<sha256前2位>/<sha256>`（DSH_HOME = ~/.dasep/dsh）。
 * 前端跑在 WebView（浏览器 realm）读不了本地文件，故本模块 resolve 路径 + 读内容（base64）
 * + 元数据（size / mtime / mime），供附件卡片渲染预览与「打开所在目录」。
 */
import { readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ReadAttachmentArgs, ReadAttachmentResult } from '@dasep-ai/common'

/** DSH 附件引用格式：sha256:<64 位十六进制>。 */
const ID_PATTERN = /^sha256:([0-9a-f]{64})$/

/** 读取上限：超过则省略 base64（防撑爆 RPC 信封；预览会退化为元数据 + 打开）。 */
const MAX_READ_BYTES = 25 * 1024 * 1024

/** 按扩展名推断 MIME（附件块可能不带 mediaType，前端兜底用）。 */
function mimeFromName(name: string): string {
    const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
    switch (ext) {
        case 'png': return 'image/png'
        case 'jpg': case 'jpeg': return 'image/jpeg'
        case 'gif': return 'image/gif'
        case 'webp': return 'image/webp'
        case 'svg': return 'image/svg+xml'
        case 'pdf': return 'application/pdf'
        case 'txt': case 'md': case 'markdown': return 'text/plain'
        case 'json': return 'application/json'
        case 'ts': case 'tsx': case 'js': case 'jsx': case 'mjs': case 'cjs': return 'text/plain'
        case 'py': case 'go': case 'rs': case 'java': case 'c': case 'cpp': case 'h': return 'text/plain'
        case 'css': case 'scss': case 'html': case 'htm': case 'yaml': case 'yml': case 'toml': return 'text/plain'
        default: return ''
    }
}

/**
 * 读取一个 DSH 附件。
 * @param args - 附件引用（attachmentId）。
 * @returns 结果结构（**不抛**）：`ok:false` 时 `error` 带原因。
 */
export async function readAttachment(args: ReadAttachmentArgs): Promise<ReadAttachmentResult> {
    const attachmentId = typeof args?.attachmentId === 'string' ? args.attachmentId.trim() : ''
    if (!attachmentId) {
        return { ok: false, attachmentId, path: '', name: '', size: 0, mtimeMs: 0, mime: '', error: 'attachmentId 为空' }
    }
    const match = ID_PATTERN.exec(attachmentId)
    if (!match?.[1]) {
        return {
            ok: false, attachmentId, path: '', name: '', size: 0, mtimeMs: 0, mime: '',
            error: `附件引用格式无法解析（期望 sha256:<64hex>）：${attachmentId}`,
        }
    }
    const sha = match[1]
    const path = join(homedir(), '.dasep', 'dsh', 'attachments', 'v1', 'objects', sha.slice(0, 2), sha)
    if (!existsSync(path)) {
        return { ok: false, attachmentId, path, name: '', size: 0, mtimeMs: 0, mime: '', error: `附件文件不存在：${path}` }
    }
    try {
        const st = await stat(path)
        const name = `附件 ${sha.slice(0, 8)}`
        let base64: string | undefined
        if (st.isFile() && st.size <= MAX_READ_BYTES) {
            const buf = await readFile(path)
            base64 = buf.toString('base64')
        }
        return { ok: true, attachmentId, path, name, size: st.size, mtimeMs: st.mtimeMs, mime: mimeFromName(name), base64 }
    } catch (error) {
        return {
            ok: false, attachmentId, path, name: '', size: 0, mtimeMs: 0, mime: '',
            error: error instanceof Error ? error.message : String(error),
        }
    }
}
