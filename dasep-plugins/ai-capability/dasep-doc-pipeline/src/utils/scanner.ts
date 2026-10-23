/**
 * 目录扫描（支持类型白名单）。
 *
 * 递归遍历，只收集 `detectDocumentType` 能识别的文件（扩展名白名单）；跳过隐藏目录与
 * 常见的非知识目录（node_modules / .git / dist 等）。不可识别文件静默跳过。
 */

import { readdir, stat } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { detectDocumentType } from '@dasep-ai/common'

/** 递归遍历时跳过的目录名（大小写不敏感）。 */
const SKIP_DIRS = new Set([
    '.git', '.svn', '.hg', 'node_modules', 'dist', 'build', 'out', '.next',
    '.idea', '.vscode', 'coverage', '.cache', '.dasep',
])

/** 扫描结果条目。 */
export interface ScannedFile {
    path: string
    mtime: number
    size: number
}

/** 目录条目最小结构（避免 Dirent 泛型 / Buffer 变体的类型纠缠）。 */
type DirEntry = { name: string; isDirectory(): boolean; isFile(): boolean }

/** 递归扫描目录，返回白名单文件清单（按路径升序）。 */
export async function scanDirectory(dir: string): Promise<ScannedFile[]> {
    const out: ScannedFile[] = []

    const walk = async (d: string): Promise<void> => {
        let entries: DirEntry[]
        try {
            entries = await readdir(d, { withFileTypes: true })
        } catch {
            return // 目录不可读/不存在：跳过，不阻断
        }
        for (const entry of entries) {
            const full = join(d, entry.name)
            if (entry.isDirectory()) {
                const lower = entry.name.toLowerCase()
                if (lower.startsWith('.') || SKIP_DIRS.has(lower)) continue
                await walk(full)
                continue
            }
            if (!entry.isFile()) continue
            if (detectDocumentType(entry.name) === 'unknown') continue // 白名单过滤
            let s
            try {
                s = await stat(full)
            } catch {
                continue // stat 失败（并发删除等）：跳过
            }
            out.push({ path: full, mtime: s.mtimeMs, size: s.size })
        }
    }

    await walk(dir)
    out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    return out
}
