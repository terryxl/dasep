/**
 * readLocalFile —— 按宿主绝对路径读任意本地文件（消息里本地图片链接 → 缩略图卡片）。
 *
 * 与 readAttachment 的分工：
 *  - readAttachment：DSH 内容寻址附件（`sha256:<hex>`），AttachmentCard 用；
 *  - readLocalFile：消息 markdown 里 `[name](E:\path\to.png)` / `![alt](path.png)`
 *    解析出来的任意宿主绝对路径，FileLink / 本地图片卡片用。
 *
 * 返回结构与 ReadAttachmentResult 对齐，前端可复用同一套渲染分支。
 * 安全上限：图片 10MB、文本 256KB；超限 ok 仍为 true，但不回 base64（tooLarge=true），
 * 前端降级为普通文件按钮，避免 WebView 被大图 base64 撑爆。
 */
import { readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import type { ReadLocalFileArgs, ReadLocalFileResult } from '@dasep-ai/common'

/** 图片类上限（字节）：超过则不回 base64。 */
const IMAGE_MAX_BYTES = 10 * 1024 * 1024
/** 文本类上限（字节）。 */
const TEXT_MAX_BYTES = 256 * 1024

/** 图片扩展名白名单（与 FileTypeIcon fileKind 的 img 类对齐）。 */
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif'])
/** 文本扩展名白名单。 */
const TEXT_EXTS = new Set(['txt', 'md', 'markdown', 'json', 'jsonc', 'ts', 'tsx', 'js', 'jsx',
    'mjs', 'cjs', 'py', 'go', 'rs', 'java', 'c', 'cpp', 'h', 'hpp', 'css', 'scss', 'less',
    'html', 'htm', 'yaml', 'yml', 'toml', 'sql', 'sh', 'log', 'ini', 'conf', 'xml'])

/** 按扩展名推断 MIME。 */
function mimeFromExt(ext: string): string {
    switch (ext) {
        case 'png': return 'image/png'
        case 'jpg': case 'jpeg': return 'image/jpeg'
        case 'gif': return 'image/gif'
        case 'webp': return 'image/webp'
        case 'bmp': return 'image/bmp'
        case 'avif': return 'image/avif'
        case 'svg': return 'image/svg+xml'
        case 'txt': case 'md': case 'markdown': case 'log': case 'ini': case 'conf': case 'xml': return 'text/plain'
        case 'json': case 'jsonc': return 'application/json'
        case 'ts': case 'tsx': case 'js': case 'jsx': case 'mjs': case 'cjs':
        case 'py': case 'go': case 'rs': case 'java': case 'c': case 'cpp': case 'h':
        case 'css': case 'scss': case 'less': case 'html': case 'htm':
        case 'yaml': case 'yml': case 'toml': case 'sql': case 'sh': return 'text/plain'
        default: return ''
    }
}

function extOf(name: string): string {
    const i = name.lastIndexOf('.')
    return i >= 0 ? name.slice(i + 1).toLowerCase() : ''
}

/**
 * 读一个本地文件。
 * @param args - `path` 宿主绝对路径（调用方已 resolve 相对 cwd）。
 * @returns 结果结构（**不抛**）：`ok:false` 时 `error` 带原因。
 */
export async function readLocalFile(args: ReadLocalFileArgs): Promise<ReadLocalFileResult> {
    const path = typeof args?.path === 'string' ? args.path.trim() : ''
    if (!path) {
        return { ok: false, path, name: '', size: 0, mtimeMs: 0, mime: '', error: 'path 为空' }
    }
    if (!existsSync(path)) {
        return { ok: false, path, name: basename(path), size: 0, mtimeMs: 0, mime: '', error: `文件不存在：${path}` }
    }
    try {
        const st = await stat(path)
        if (!st.isFile()) {
            return { ok: false, path, name: basename(path), size: 0, mtimeMs: 0, mime: '', error: `不是文件：${path}` }
        }
        const name = basename(path)
        const ext = extOf(name)
        const mime = mimeFromExt(ext)
        const isImage = IMAGE_EXTS.has(ext) || mime.startsWith('image/')
        const isText = TEXT_EXTS.has(ext) || mime.startsWith('text/') || mime === 'application/json'

        // 大小上限判断：超限不读盘，直接回 tooLarge=true（ok 仍 true，前端降级为按钮）。
        const cap = isImage ? IMAGE_MAX_BYTES : isText ? TEXT_MAX_BYTES : 0
        if (cap > 0 && st.size > cap) {
            return {
                ok: true, path, name, size: st.size, mtimeMs: st.mtimeMs, mime,
                tooLarge: true, error: undefined,
            }
        }
        // 既不是图片也不是文本：不回 base64（前端只显示图标按钮）。
        if (!isImage && !isText) {
            return { ok: true, path, name, size: st.size, mtimeMs: st.mtimeMs, mime }
        }
        const buf = await readFile(path)
        return {
            ok: true, path, name, size: st.size, mtimeMs: st.mtimeMs, mime,
            base64: buf.toString('base64'),
        }
    } catch (error) {
        return {
            ok: false, path, name: basename(path), size: 0, mtimeMs: 0, mime: '',
            error: error instanceof Error ? error.message : String(error),
        }
    }
}
