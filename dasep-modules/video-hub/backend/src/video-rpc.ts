/**
 * video-hub 模块 RPC 方法表（前端主页/详情页经 createDshRpc().call('dasep-video-hub/video/…') 调用）。
 *   - video/extract → 视频下载（python extract_media）：标题/视频/音频/转写
 *   - video/meta    → 视频信息（python extract_meta）：互动数据/评论/区域OCR/转写
 *   - video/list    → 历史列表（扫描 video-hub/<kind> 下各 URL 子目录的 result.json）
 *   - video/get     → 详情（读某子目录的 result.json）
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModuleRpcHandler } from '@dasep-ai/core'
import { callSidecar } from './sidecar.js'
import { resolveWorkDir, workDirFor, KIND_DIRS } from './workdir.js'

export const VIDEO_CHANNEL = 'dasep-video-hub'

interface HistoryEntry {
  dir: string
  kind: string
  url: string
  title: string
  platform: string
  createdAt: number
}

/** 扫描某结果目录（kind: extract|meta）下各 URL 子目录的 result.json，倒序返回轻量条目。 */
function listResults(kind: string, workDir?: string): HistoryEntry[] {
  const root = resolveWorkDir(workDir ? { workDir } : undefined)
  const base = join(root, KIND_DIRS[kind] ?? kind)
  if (!existsSync(base)) return []
  const entries: HistoryEntry[] = []
  for (const d of readdirSync(base, { withFileTypes: true })) {
    if (!d.isDirectory()) continue
    const rf = join(base, d.name, 'result.json')
    if (!existsSync(rf)) continue
    try {
      const r = JSON.parse(readFileSync(rf, 'utf8')) as Record<string, unknown>
      const meta = (r._meta ?? {}) as Record<string, unknown>
      entries.push({
        dir: join(KIND_DIRS[kind] ?? kind, d.name),
        kind,
        url: String(meta.url ?? r.url ?? ''),
        title: String(meta.title ?? r.title ?? ''),
        platform: String(meta.platform ?? ''),
        createdAt: Number(meta.createdAt ?? 0),
      })
    } catch {
      // 单个结果损坏不影响列表
    }
  }
  return entries.sort((a, b) => b.createdAt - a.createdAt)
}

/** 读某结果目录（dir 形如 video-download/<slug>）的完整 result.json。 */
function getResult(dir: string, workDir?: string): { ok: boolean; value?: unknown; error?: { code: string; message: string } } {
  const root = resolveWorkDir(workDir ? { workDir } : undefined)
  const rf = join(root, dir, 'result.json')
  if (!existsSync(rf)) return { ok: false, error: { code: '[not_found]', message: `结果不存在：${dir}` } }
  try {
    return { ok: true, value: JSON.parse(readFileSync(rf, 'utf8')) }
  } catch {
    return { ok: false, error: { code: '[bad_json]', message: `结果损坏：${dir}` } }
  }
}

export function videoChannelMethods(): Record<string, ModuleRpcHandler> {
  return {
    'video/extract': async (args) => callSidecar('extract', { ...(args ?? {}), outDir: workDirFor('extract', args as { workDir?: string }) } as Record<string, unknown>),
    'video/meta': async (args) => callSidecar('meta', { ...(args ?? {}), outDir: workDirFor('meta', args as { workDir?: string }) } as Record<string, unknown>),
    'video/local': async (args) => callSidecar('local', { ...(args ?? {}), outDir: workDirFor('local', args as { workDir?: string }) } as Record<string, unknown>),
    'video/image': async (args) => callSidecar('image', { ...(args ?? {}), outDir: workDirFor('image', args as { workDir?: string }) } as Record<string, unknown>),
    'video/list': async (args) => listResults(String((args as Record<string, unknown>)?.kind ?? 'extract'), (args as Record<string, unknown>)?.workDir as string | undefined),
    'video/get': async (args) => getResult(String((args as Record<string, unknown>)?.dir ?? ''), (args as Record<string, unknown>)?.workDir as string | undefined),
  }
}
