/**
 * 知识库目录驱动层（dasep-knowledge backend）。
 *
 * 知识库内容**以本地目录为真源**：`~/.dasep/storage/knowledge/local` 下的一级子目录
 * 即「我的空间」下的空间，目录/根下的文件即条目；sqlite（dasep_knowledge_*）只是
 * 摄取出的检索索引（向量/BM25/切片），不承载 UI 目录结构。本文件提供：
 *   - tree()   扫 local 根，返回一级子目录 + 递归全部文件（relPath/mtime/size/kind）。
 *   - create() 新建文件夹 / 文档(.md) / 表格(.csv)。
 *   - rename() 重命名文件/文件夹（文件重命名同步更新 sqlite source_path）。
 *   - remove() 删除文件/文件夹（同步清理 sqlite 条目与切片索引）。
 *
 * kind 由扩展名推断（.md/.txt→doc、.csv/.xlsx→sheet、.skill→skill、.prompt→prompt）。
 * 所有相对路径统一 POSIX 分隔；读写前做路径越界校验（防路径穿越）。
 */
import { promises as fs } from 'node:fs'
import { spawn } from 'node:child_process'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { getDefaultLogger } from '@dasep-ai/common'
import { resolveInside, readTextFile, writeTextFile, statOf } from '@dasep-ai/core'
import type { KnowledgeKind } from './knowledge.types.js'
import type { KnowledgeStore } from './knowledge-store.js'

const log = () => getDefaultLogger('dasep-knowledge-dir')

/** 目录驱动：一级子目录（=「我的空间」下的空间）。 */
export interface KnowledgeDirNode {
  /** 相对 local 根（POSIX '/'），如 "财务资料"。 */
  relPath: string
  /** 名称。 */
  name: string
  /** 修改时间（epoch ms）。 */
  mtime: number
}

/** 目录驱动：文件条目。 */
export interface KnowledgeDirFile {
  /** 相对 local 根（POSIX '/'），如 "财务资料/月度对账流程.md"。 */
  relPath: string
  /** 文件名（含扩展名）。 */
  name: string
  /** 由扩展名推断的类型。 */
  kind: KnowledgeKind
  /** 修改时间（epoch ms）。 */
  mtime: number
  /** 字节数。 */
  size: number
  /** 宿主机绝对路径（「添加到任务」→ 聊天输入框附件引用用；发送时原样写进提示词）。 */
  hostPath: string
}

/** 目录驱动：一次扫描的整包（local 根）。 */
export interface KnowledgeDirTree {
  /** local 根绝对路径。 */
  root: string
  /** 一级子目录（空间）。 */
  dirs: KnowledgeDirNode[]
  /** 全部文件（含子目录内），按 mtime 降序。 */
  files: KnowledgeDirFile[]
}

/** 扩展名 → kind 推断表。 */
const EXT_TO_KIND: Record<string, KnowledgeKind> = {
  '.md': 'doc', '.mdx': 'doc', '.txt': 'doc', '.markdown': 'doc',
  '.csv': 'sheet', '.tsv': 'sheet', '.xlsx': 'sheet', '.xls': 'sheet',
  '.skill': 'skill',
  '.prompt': 'prompt', '.json': 'doc',
}

/** 由文件名推断条目类型。 */
export function kindOf(name: string): KnowledgeKind {
  return EXT_TO_KIND[extname(name).toLowerCase()] ?? 'doc'
}

/** 确保 target 绝对路径位于 localRoot 之内（防路径穿越）。 */
function ensureInside(localRoot: string, target: string): void {
  const root = resolve(localRoot)
  const t = resolve(target)
  if (t !== root && !t.startsWith(root + sep)) {
    throw new Error(`路径越界：${target}`)
  }
}

/** 清理文件名中的非法字符。 */
function sanitize(name: string): string {
  const clean = name.trim().replace(/[\\/:*?"<>|]/g, '')
  if (clean === '') throw new Error('名称不能为空')
  return clean
}

/** 绝对路径 → 相对 local 根的 POSIX 路径。 */
function posixRel(localRoot: string, target: string): string {
  const rel = resolve(target).slice(resolve(localRoot).length)
  const trimmed = rel.replace(/^[\\/]+/, '')
  return trimmed.split(sep).join('/')
}

/** 用操作系统默认关联程序打开绝对路径（win: start / mac: open / linux: xdg-open）。 */
function openWithSystem(abs: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const isWin = process.platform === 'win32'
    const cmd = isWin ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open'
    const args = isWin ? ['/c', 'start', '', abs] : [abs]
    const child = spawn(cmd, args, { windowsHide: true, stdio: 'ignore' })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolvePromise()
      else reject(new Error(`系统打开失败（exit=${code}）：${abs}`))
    })
  })
}

/** 在系统文件管理器中定位绝对路径（win: explorer /select / mac: open -R / linux: xdg-open 父目录）。 */
function revealWithSystem(abs: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const isWin = process.platform === 'win32'
    let cmd: string
    let args: string[]
    if (isWin) {
      cmd = 'explorer'
      // explorer 是 GUI 进程：spawn 成功即视为已发起（其退出码不可靠——
      // 复用已打开的资源管理器窗口时常返回非 0，不能据此判失败）。
      // ⚠️ 参数**不要**在内部加引号：Node spawn 在 Windows 会把参数内的
      // 双引号转义成 \"，explorer 解析失败会静默退出、窗口不弹；
      // 路径含空格时由 Node 自动包外层引号，explorer 可正常解析。
      args = ['/select,' + abs]
    } else if (process.platform === 'darwin') {
      cmd = 'open'
      args = ['-R', abs]
    } else {
      cmd = 'xdg-open'
      args = [dirname(abs)]
    }
    const child = spawn(cmd, args, { windowsHide: true, stdio: 'ignore' })
    child.on('error', reject)
    child.on('spawn', () => resolvePromise())
  })
}

/**
 * 组装目录驱动层（绑定 localRoot）。
 * 文件/文件夹操作会同步 sqlite 检索索引（删除→清条目+切片；文件重命名→更新 source_path）。
 */
export function createKnowledgeDir(store: KnowledgeStore, localRoot: string) {
  /** 扫 local 根：一级子目录 + 递归全部文件。 */
  async function tree(): Promise<KnowledgeDirTree> {
    const dirs: KnowledgeDirNode[] = []
    const files: KnowledgeDirFile[] = []
    let rootEntries: import('node:fs').Dirent[] = []
    try {
      rootEntries = await fs.readdir(localRoot, { withFileTypes: true })
    } catch {
      rootEntries = []
    }
    for (const e of rootEntries) {
      const full = join(localRoot, e.name)
      if (e.isDirectory()) {
        const st = await fs.stat(full).catch(() => null)
        dirs.push({ relPath: e.name, name: e.name, mtime: st?.mtimeMs ?? Date.now() })
        await walk(e.name, files)
      } else if (e.isFile()) {
        const st = await fs.stat(full).catch(() => null)
        files.push({
          relPath: e.name,
          name: e.name,
          kind: kindOf(e.name),
          mtime: st?.mtimeMs ?? Date.now(),
          size: st?.size ?? 0,
          hostPath: full,
        })
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
    files.sort((a, b) => b.mtime - a.mtime)
    return { root: localRoot, dirs, files }
  }

  /** 递归收集子目录内文件（追加到 files）。 */
  async function walk(relDir: string, files: KnowledgeDirFile[]): Promise<void> {
    const full = join(localRoot, relDir)
    let entries: import('node:fs').Dirent[] = []
    try {
      entries = await fs.readdir(full, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const rel = relDir + '/' + e.name
      const ef = join(full, e.name)
      if (e.isDirectory()) {
        await walk(rel, files)
      } else if (e.isFile()) {
        const st = await fs.stat(ef).catch(() => null)
        files.push({
          relPath: rel,
          name: e.name,
          kind: kindOf(e.name),
          mtime: st?.mtimeMs ?? Date.now(),
          size: st?.size ?? 0,
          hostPath: ef,
        })
      }
    }
  }

  /** 新建：folder / doc / sheet（在 parentRel 目录下创建）。 */
  async function create(
    parentRel: string,
    name: string,
    type: 'folder' | 'doc' | 'sheet',
  ): Promise<{ relPath: string }> {
    const base = parentRel ? join(localRoot, parentRel) : localRoot
    ensureInside(localRoot, base)
    const clean = sanitize(name)
    let target = join(base, clean)
    ensureInside(localRoot, target)
    if (type === 'folder') {
      await fs.mkdir(target, { recursive: false })
    } else {
      const want = type === 'sheet' ? '.csv' : '.md'
      if (extname(clean).toLowerCase() === '') target = join(base, clean + want)
      ensureInside(localRoot, target)
      await fs.writeFile(target, '', 'utf8')
    }
    const rel = posixRel(localRoot, target)
    log().info(`新建：${type} ${rel}`, { op: 'dir.create', fields: { type, relPath: rel } })
    return { relPath: rel }
  }

  /** 重命名文件/文件夹（文件同步更新 sqlite source_path）。 */
  async function rename(
    relPath: string,
    isDir: boolean,
    newName: string,
  ): Promise<{ relPath: string }> {
    const src = join(localRoot, relPath)
    ensureInside(localRoot, src)
    const clean = sanitize(newName)
    let dst = join(dirname(src), clean)
    ensureInside(localRoot, dst)
    if (!isDir) {
      const srcExt = extname(src).toLowerCase()
      if (srcExt && extname(clean) === '') dst = join(dirname(src), clean + srcExt)
      ensureInside(localRoot, dst)
    }
    if (src === dst) throw new Error('名称未变化')
    await fs.rename(src, dst)
    if (!isDir) {
      const item = await store.findItemBySource(src)
      if (item) await store.updateSourcePath(item.itemId, dst)
    }
    const rel = posixRel(localRoot, dst)
    log().info(`重命名：${relPath} → ${rel}`, { op: 'dir.rename', fields: { from: relPath, to: rel } })
    return { relPath: rel }
  }

  /** 删除文件/文件夹（文件夹递归删除并逐个清理索引）。 */
  async function remove(relPath: string, isDir: boolean): Promise<{ ok: true }> {
    const target = join(localRoot, relPath)
    ensureInside(localRoot, target)
    if (isDir) {
      const files: string[] = []
      await collect(target, files)
      for (const f of files) await dropIndex(f)
      await fs.rm(target, { recursive: true, force: true })
    } else {
      await dropIndex(target)
      await fs.rm(target, { force: true })
    }
    log().info(`删除：${relPath}（isDir=${isDir}）`, { op: 'dir.remove', fields: { relPath, isDir } })
    return { ok: true }
  }

  /** 递归收集某目录下所有文件绝对路径。 */
  async function collect(dir: string, files: string[]): Promise<string[]> {
    let entries: import('node:fs').Dirent[] = []
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return files
    }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDirectory()) await collect(p, files)
      else if (e.isFile()) files.push(p)
    }
    return files
  }

  /** 按源文件绝对路径清理 sqlite 检索索引（条目 + 切片）。 */
  async function dropIndex(abs: string): Promise<void> {
    const item = await store.findItemBySource(abs)
    if (item) await store.removeItem(item.itemId)
  }

  /** 读取单个文件内容（文本；md 在线编辑用）。复用 core 的文本读写 + 防穿越。 */
  async function readFile(relPath: string): Promise<{ relPath: string; name: string; mtime: number; content: string }> {
    const target = resolveInside(localRoot, relPath)
    const st = await statOf(target)
    if (!st || !st.isFile) throw new Error(`不是文件：${relPath}`)
    const content = await readTextFile(target)
    return { relPath, name: basename(relPath), mtime: st.mtimeMs, content }
  }

  /** 写回单个文件内容（文本；md 在线编辑保存）。返回新 mtime + 绝对路径。 */
  async function writeFile(relPath: string, content: string): Promise<{ relPath: string; name: string; mtime: number; hostPath: string }> {
    const target = resolveInside(localRoot, relPath)
    const st = await statOf(target)
    if (!st || !st.isFile) throw new Error(`不是文件：${relPath}`)
    await writeTextFile(target, content)
    const ns = await statOf(target)
    log().info(`保存内容：${relPath}（${content.length} 字节）`, { op: 'dir.writeFile', fields: { relPath, bytes: content.length } })
    return { relPath, name: basename(relPath), mtime: ns?.mtimeMs ?? Date.now(), hostPath: target }
  }

  /** 用系统默认程序打开文件（Windows start / macOS open / Linux xdg-open）。 */
  async function openExternal(relPath: string): Promise<{ ok: true; hostPath: string }> {
    const target = resolveInside(localRoot, relPath)
    const st = await statOf(target)
    if (!st || !st.isFile) throw new Error(`不是文件：${relPath}`)
    await openWithSystem(target)
    log().info(`系统打开：${relPath}`, { op: 'dir.openExternal', fields: { relPath, hostPath: target } })
    return { ok: true, hostPath: target }
  }

  /** 在系统文件管理器中定位该文件（Windows explorer /select、macOS open -R、Linux 打开父目录）。 */
  async function revealInFolder(relPath: string): Promise<{ ok: true; hostPath: string }> {
    const target = resolveInside(localRoot, relPath)
    const st = await statOf(target)
    if (!st || !st.isFile) throw new Error(`不是文件：${relPath}`)
    await revealWithSystem(target)
    log().info(`打开所在文件夹：${relPath}`, { op: 'dir.revealInFolder', fields: { relPath, hostPath: target } })
    return { ok: true, hostPath: target }
  }

  return { tree, create, rename, remove, readFile, writeFile, openExternal, revealInFolder }
}

export type KnowledgeDir = ReturnType<typeof createKnowledgeDir>
