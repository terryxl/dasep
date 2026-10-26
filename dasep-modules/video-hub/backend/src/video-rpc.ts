/**
 * video-hub 模块 RPC 方法表（前端主页/详情页经 createDshRpc().call('dasep-video-hub/video/…') 调用）。
 *   - video/extract → 视频下载（python extract_media）：标题/视频/音频/转写
 *   - video/meta    → 视频信息（python extract_meta）：互动数据/评论/区域OCR/转写
 *   - video/list    → 历史列表（读工作根 meta.json；kind=all 全量，否则按类型过滤）
 *   - video/get     → 详情（读某子目录的 result.json）
 *   - video/cover   → 封面（data URL）
 *   - video/delete  → 删除某结果目录（仅限工作根下 KIND_DIRS 内的目录），并同步移除元数据索引
 *
 * 元数据索引：工作根/<kind 目录>/<slug>/result.json 的轻量注册表，
 * 每次生成成功自动追加/更新一条；文件不存在时首次读取会自动回填历史记录。
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { ModuleRpcHandler } from '@dasep-ai/core'
import { callSidecar } from './sidecar.js'
import { resolveWorkDir, workDirFor, KIND_DIRS } from './workdir.js'

export const VIDEO_CHANNEL = 'dasep-video-hub'

/** 元数据索引文件名（工作根下，中文名随用户要求）。 */
export const META_INDEX_FILE = 'meta.json'

interface HistoryEntry {
  dir: string
  kind: string
  url: string
  title: string
  platform: string
  createdAt: number
  /** 是否有封面/截图（cover.png 或 shot.png），供列表卡片展示缩略图。 */
  cover: boolean
  /** 视频时长（ms），来自 result.json 的 meta.video_duration_ms，0 表示未知。 */
  duration: number
}

/** 从某个结果目录的 result.json 提炼轻量条目（扫描回填用）。 */
function entryFromDir(root: string, dirName: string, kind: string, name: string): HistoryEntry | null {
  const rf = join(root, dirName, name, 'result.json')
  if (!existsSync(rf)) return null
  try {
    const r = JSON.parse(readFileSync(rf, 'utf8')) as Record<string, unknown>
    const meta = (r._meta ?? {}) as Record<string, unknown>
    const data = (r.meta ?? {}) as Record<string, unknown>
    return {
      dir: join(dirName, name),
      kind,
      url: String(meta.url ?? r.url ?? ''),
      title: String(meta.title ?? r.title ?? data.desc ?? ''),
      platform: String(meta.platform ?? ''),
      createdAt: Number(meta.createdAt ?? 0),
      cover: existsSync(join(root, dirName, name, 'cover.png')) || existsSync(join(root, dirName, name, 'shot.png')),
      duration: Number(data.video_duration_ms ?? 0) || 0,
    }
  } catch {
    return null
  }
}

/** 读元数据索引（文件缺失/损坏返回空数组）。 */
function readMetaIndex(root: string): HistoryEntry[] {
  const f = join(root, META_INDEX_FILE)
  if (!existsSync(f)) return []
  try {
    const arr = JSON.parse(readFileSync(f, 'utf8')) as unknown
    return Array.isArray(arr) ? (arr as HistoryEntry[]) : []
  } catch {
    return []
  }
}

/** 确保索引存在：首次读取时扫描四个 kind 目录回填历史记录，并落盘。 */
function ensureMetaIndex(root: string): HistoryEntry[] {
  const f = join(root, META_INDEX_FILE)
  if (existsSync(f)) return readMetaIndex(root)
  const all: HistoryEntry[] = []
  for (const [kind, dirName] of Object.entries(KIND_DIRS)) {
    const base = join(root, dirName)
    if (!existsSync(base)) continue
    for (const d of readdirSync(base, { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      const e = entryFromDir(root, dirName, kind, d.name)
      if (e) all.push(e)
    }
  }
  all.sort((a, b) => b.createdAt - a.createdAt)
  try {
    writeFileSync(f, JSON.stringify(all, null, 2), 'utf8')
  } catch {
    // 索引写失败不影响列表
  }
  return all
}

/** 追加/更新一条索引（同 dir 覆盖），按时间倒序落盘。 */
function appendMetaEntry(root: string, entry: HistoryEntry): void {
  const arr = readMetaIndex(root)
  const idx = arr.findIndex((e) => e.dir === entry.dir)
  if (idx >= 0) arr[idx] = entry
  else arr.push(entry)
  arr.sort((a, b) => b.createdAt - a.createdAt)
  try {
    writeFileSync(join(root, META_INDEX_FILE), JSON.stringify(arr, null, 2), 'utf8')
  } catch {
    // 索引写失败不影响主流程
  }
}

/** 从索引移除一条（删除结果目录后调用）。 */
function removeMetaEntry(root: string, dir: string): void {
  const f = join(root, META_INDEX_FILE)
  if (!existsSync(f)) return
  const arr = readMetaIndex(root).filter((e) => e.dir !== dir)
  try {
    writeFileSync(f, JSON.stringify(arr, null, 2), 'utf8')
  } catch {
    // 忽略
  }
}

/** 生成成功后：把 sidecar 返回的 result 提炼成条目追加进索引。 */
function appendEntryFromResult(result: Record<string, unknown>): void {
  const root = resolveWorkDir()
  const meta = (result._meta ?? {}) as Record<string, unknown>
  const data = (result.meta ?? {}) as Record<string, unknown>
  const outDir = String(meta.outDir ?? '')
  if (!outDir) return
  const relDir = relative(root, outDir)
  if (!relDir || relDir.startsWith('..')) return
  const entry: HistoryEntry = {
    dir: relDir,
    kind: String(meta.kind ?? ''),
    url: String(meta.url ?? result.url ?? ''),
    title: String(meta.title ?? result.title ?? data.desc ?? ''),
    platform: String(meta.platform ?? ''),
    createdAt: Number(meta.createdAt ?? 0),
    cover: existsSync(join(outDir, 'cover.png')) || existsSync(join(outDir, 'shot.png')),
    duration: Number(data.video_duration_ms ?? 0) || 0,
  }
  if (!entry.dir || !entry.kind) return
  appendMetaEntry(root, entry)
}

/** 历史列表：读元数据索引（kind=all 全量，否则按类型过滤）。 */
function listResults(kind: string, workDir?: string): HistoryEntry[] {
  const root = resolveWorkDir(workDir ? { workDir } : undefined)
  const all = ensureMetaIndex(root)
  return kind === 'all' ? all : all.filter((e) => e.kind === kind)
}

/** 选封面：优先 cover.png，其次 shot.png，再退回目录内第一张图片。 */
function pickCover(dirPath: string): string {
  for (const n of ['cover.png', 'shot.png']) {
    const f = join(dirPath, n)
    if (existsSync(f)) return f
  }
  for (const d of readdirSync(dirPath, { withFileTypes: true })) {
    if (d.isFile() && /\.(png|jpe?g|webp)$/i.test(d.name)) return join(dirPath, d.name)
  }
  return ''
}

/** 读某结果目录的封面，返回 data URL（webview 无法直读 file://，统一走 base64）。 */
function getCover(dir: string): { ok: boolean; value?: unknown; error?: { code: string; message: string } } {
  const root = resolveWorkDir()
  const dirPath = join(root, dir)
  if (!existsSync(dirPath)) return { ok: false, error: { code: '[not_found]', message: `结果不存在：${dir}` } }
  const f = pickCover(dirPath)
  if (!f) return { ok: false, error: { code: '[no_cover]', message: '无封面' } }
  try {
    const data = readFileSync(f)
    const mime = /\.png$/i.test(f) ? 'image/png' : /\.webp$/i.test(f) ? 'image/webp' : 'image/jpeg'
    return { ok: true, value: `data:${mime};base64,${data.toString('base64')}` }
  } catch (e) {
    return { ok: false, error: { code: '[read_fail]', message: `读取封面失败：${(e as Error).message}` } }
  }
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

/**
 * 删除某结果目录（dir 形如 video-download/<slug>）。
 * 安全约束：仅允许删除「工作根下 KIND_DIRS 一级目录内的子目录」，杜绝路径穿越删任意文件；
 * 删除成功后同步从元数据索引移除该条。
 */
async function deleteResult(dir: string): Promise<{ ok: boolean; error?: { code: string; message: string } }> {
  const root = resolveWorkDir()
  const abs = join(root, dir)
  const rel = relative(root, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) {
    return { ok: false, error: { code: '[invalid_path]', message: '非法路径' } }
  }
  const first = rel.split(sep)[0]
  if (!Object.values(KIND_DIRS).includes(first)) {
    return { ok: false, error: { code: '[invalid_path]', message: '仅允许删除模块产物目录' } }
  }
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    return { ok: false, error: { code: '[not_found]', message: `结果不存在：${dir}` } }
  }
  try {
    await rm(abs, { recursive: true, force: true })
    removeMetaEntry(root, dir)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: { code: '[delete_fail]', message: `删除失败：${(e as Error).message}` } }
  }
}

/** 包一层：sidecar 成功后自动把结果追加进元数据索引，再返回原信封。 */
function withMetaIndex(kind: string): ModuleRpcHandler {
  return async (args) => {
    const outDir = workDirFor(kind, args as { workDir?: string } | undefined)
    const res = await callSidecar(kind, { ...((args ?? {}) as Record<string, unknown>), outDir } as Record<string, unknown>)
    const r = res as { ok?: boolean; value?: unknown } | undefined
    if (r?.ok && r.value && typeof r.value === 'object') {
      appendEntryFromResult(r.value as Record<string, unknown>)
    }
    return res
  }
}

export function videoChannelMethods(): Record<string, ModuleRpcHandler> {
  return {
    'video/extract': withMetaIndex('extract'),
    'video/meta': withMetaIndex('meta'),
    'video/local': withMetaIndex('local'),
    'video/image': withMetaIndex('image'),
    'video/list': async (args) => listResults(String((args as Record<string, unknown>)?.kind ?? 'all'), (args as Record<string, unknown>)?.workDir as string | undefined),
    'video/get': async (args) => getResult(String((args as Record<string, unknown>)?.dir ?? ''), (args as Record<string, unknown>)?.workDir as string | undefined),
    'video/cover': async (args) => getCover(String((args as Record<string, unknown>)?.dir ?? '')),
    'video/delete': async (args) => deleteResult(String((args as Record<string, unknown>)?.dir ?? '')),
  }
}
