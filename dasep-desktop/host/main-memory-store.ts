/**
 * main-memory-store —— 主程序 MAIN.md（~/.dasep/storage/MAIN.md）蒸馏段与「手动锁定」
 * 的共享读写层（P1-4 记忆管理）。
 *
 * 两个消费方共用本模块：
 *   - dasep-main-memory-distill.ts：蒸馏写段前查锁；锁定则跳过整段替换（人改优先）；
 *   - dasep-main-memory-govern.ts：设置页「记忆管理」RPC（list/add/edit/remove/clear/
 *     lockStatus/unlock）。
 *
 * 蒸馏段格式（与员工侧 employee-state-store.ts 同算法）：`## 自动蒸馏` 二级标题下，
 * Markdown 无序列表，一行一条、以 `- ` 开头（runDistill 的 DISTILL_SYSTEM 契约）。
 *
 * 手动锁定（tombstone，人改优先于蒸馏重写）：
 *   - 落点 = MAIN.md **相邻独立小文件** `MAIN.md.lock.json`（绝不写进 MAIN.md 段内
 *     → 蒸馏整段替换不会破坏锁，设置页治理也不会被蒸馏覆盖）；
 *   - 任何治理操作（add/edit/remove/clear）成功后置 locked=true；
 *   - 蒸馏写段遇 locked=true → 跳过整段替换（记日志），被删 / 被改条目不复活；
 *   - 用户在设置页「解锁」→ 删除锁文件，此后蒸馏可正常整段替换。
 *
 * fail-open：本模块所有读失败一律回落「未锁 / 空段」，绝不影响蒸馏与对话主链路。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { getDbRoot } from '@dasep-ai/common'

/** 蒸馏段标题（与员工侧 DISTILL_HEADING 同格式）。 */
export const DISTILL_HEADING = '## 自动蒸馏'

/** MAIN.md 落位：与 PREFERENCE.md 同目录同约定（~/.dasep/storage/MAIN.md）。 */
export function mainMdPath(): string {
  return join(getDbRoot(), 'MAIN.md')
}

/** 手动锁定文件落点：MAIN.md 相邻独立小文件（不参与蒸馏段替换，最不易被整段重写破坏）。 */
export function mainLockPath(): string {
  return join(getDbRoot(), 'MAIN.md.lock.json')
}

/** 手动锁定快照（治理后写入；解锁 = 删文件）。 */
export interface MainDistillLock {
  /** true = 蒸馏段已被人治理过，自动蒸馏不得整段替换。 */
  locked: boolean
  /** 触发锁定的最近一次治理操作：edit / remove / clear。 */
  op: string
  reason: string
  updatedAt: number
  /** 被手动编辑过的条目正文集合（设置页来源标注【手动】用）；清空段后清空。 */
  manual: string[]
}

const UNLOCKED: MainDistillLock = { locked: false, op: '', reason: '', updatedAt: 0, manual: [] }

/** 读 MAIN.md（不存在 / 不可读 → 空串）。 */
export function readMainMd(): string {
  try {
    const p = mainMdPath()
    if (!existsSync(p)) return ''
    return readFileSync(p, 'utf8')
  } catch {
    return ''
  }
}

/** 通用段抽取（按 `## 标题` 行定位，取到下一个二级标题为止；与员工侧同算法）。 */
export function extractSection(md: string, heading: string): string | undefined {
  let inSection = false
  const out: string[] = []
  for (const line of md.split('\n')) {
    if (/^##\s+\S/.test(line)) {
      if (inSection) break
      if (line.trim() === heading.trim()) {
        inSection = true
        continue
      }
    }
    if (!inSection) continue
    out.push(line)
  }
  while (out.length > 0 && out[0].trim() === '') out.shift()
  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()
  return out.length > 0 ? out.join('\n') : undefined
}

/**
 * 把蒸馏笔记（任意 markdown 文本，通常是 `- ` 无序列表）写入 MAIN.md 的 `## 自动蒸馏` 段。
 * 文件无此段 → 新建；已有 → 整段替换（保留其它内容）；空文本 → 不写（调用方决定）。
 * 失败抛错（调用方负责 fail-open 兜底）。原子写：同目录 tmp 再 rename。
 */
export function writeDistillNotesAtomic(notes: string): void {
  const norm = notes.trim()
  if (norm === '') return
  const filePath = mainMdPath()
  const prev = readMainMd()
  let next: string
  if (prev.trim() === '') {
    next = `${DISTILL_HEADING}\n\n${norm}\n`
  } else {
    const lines = prev.split('\n')
    const idx = lines.findIndex((l) => l.trim() === DISTILL_HEADING.trim())
    if (idx === -1) {
      next = `${prev.replace(/\s*$/, '')}\n\n${DISTILL_HEADING}\n\n${norm}\n`
    } else {
      const before = lines.slice(0, idx)
      let afterIdx = lines.length
      for (let i = idx + 1; i < lines.length; i++) {
        if (/^##\s+\S/.test(lines[i])) {
          afterIdx = i
          break
        }
      }
      const after = lines.slice(afterIdx)
      next = [...before, DISTILL_HEADING, '', ...norm.split('\n'), '', ...after]
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/\s*$/, '') + '\n'
    }
  }
  writeAtomic(filePath, next)
}

/** 清空 MAIN.md 的 `## 自动蒸馏` 整段（连同标题一起移除；无段则空操作）。 */
export function clearDistillSection(): void {
  const prev = readMainMd()
  if (prev.trim() === '') return
  const lines = prev.split('\n')
  const idx = lines.findIndex((l) => l.trim() === DISTILL_HEADING.trim())
  if (idx === -1) return
  let afterIdx = lines.length
  for (let i = idx + 1; i < lines.length; i++) {
    if (/^##\s+\S/.test(lines[i])) {
      afterIdx = i
      break
    }
  }
  const before = lines.slice(0, idx)
  const after = lines.slice(afterIdx)
  const next = [...before, ...after]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\s*$/, '') + '\n'
  writeAtomic(mainMdPath(), next)
}

/** 解析蒸馏段为条目列表（只认 `- ` / `* ` 开头的无序列表行；其它行忽略）。 */
export function parseDistillEntries(md: string): string[] {
  const section = extractSection(md, DISTILL_HEADING)
  if (section === undefined) return []
  const out: string[] = []
  for (const line of section.split('\n')) {
    const m = /^\s*(?:-|\*)\s+(.*)$/.exec(line)
    if (m !== null && m[1]!.trim() !== '') out.push(m[1]!.trim())
  }
  return out
}

/**
 * 条目正文规范化：蒸馏段是「一行一条」的无序列表，正文里的换行 / 连续空白必须折叠成
 * 单空格，否则一条记忆会被拆成多行、甚至被解析成两条（写入前一律先过这里）。
 */
export function normalizeEntryText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * 追加一条**人手写**的记忆条目到蒸馏段（P1-4 记忆管理「新增」）。
 *
 * 只追加不改动已有条目；段不存在则新建。调用方负责置锁（人写优先：此后自动蒸馏
 * 不再整段替换，直到用户点解锁）。正文先过 {@link normalizeEntryText}。
 *
 * @param text - 条目正文（调用方已校验非空 / 长度）。
 * @returns 追加后的完整条目列表（前端直接刷新，无需二次拉取）。
 */
export function appendDistillEntry(text: string): string[] {
  const norm = normalizeEntryText(text)
  const entries = parseDistillEntries(readMainMd())
  if (norm === '') return entries
  const next = entries.concat(norm)
  writeDistillNotesAtomic(next.map((e) => `- ${e}`).join('\n'))
  return next
}

/** 读手动锁定文件（不存在 / 坏文件 → 未锁，fail-open）。 */
export function readLock(): MainDistillLock {
  try {
    const p = mainLockPath()
    if (!existsSync(p)) return { ...UNLOCKED, manual: [] }
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>
    if (parsed === null || typeof parsed !== 'object' || parsed.locked !== true) return { ...UNLOCKED, manual: [] }
    const manual = Array.isArray(parsed.manual)
      ? parsed.manual.filter((v): v is string => typeof v === 'string')
      : []
    return {
      locked: true,
      op: typeof parsed.op === 'string' ? parsed.op : 'manual',
      reason: typeof parsed.reason === 'string' ? parsed.reason : 'manual-govern',
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
      manual,
    }
  } catch {
    return { ...UNLOCKED, manual: [] }
  }
}

/** 蒸馏段是否已被手动锁定（true = 蒸馏写段必须跳过整段替换）。 */
export function isMainDistillLocked(): boolean {
  return readLock().locked
}

/**
 * 治理操作后置锁定（edit/remove/clear/add 成功后调）。
 * @param op      治理操作名（add = 人手写新增一条）。
 * @param manual  被手动编辑过的条目正文集合（来源标注【手动】）；缺省沿用旧锁集合。
 */
export function markLocked(op: 'edit' | 'remove' | 'clear' | 'add', manual?: string[]): void {
  const prev = readLock()
  const next: MainDistillLock = {
    locked: true,
    op,
    reason: 'manual-govern',
    updatedAt: Date.now(),
    manual: manual !== undefined ? manual : prev.manual,
  }
  writeAtomic(mainLockPath(), JSON.stringify(next, null, 2))
}

/** 解锁（删锁文件；幂等）。解锁后蒸馏可正常整段替换。 */
export function unlockMainDistill(): void {
  try {
    const p = mainLockPath()
    if (existsSync(p)) unlinkSync(p)
  } catch {
    // 删不掉不影响解锁语义（下次写会覆盖）；fail-open。
  }
}

/** 原子写：同目录写 tmp 再 rename（崩溃不写坏原文件；与 dasep-config writePreferenceAtomic 同款）。 */
function writeAtomic(target: string, content: string): void {
  const dirEnd = Math.max(target.lastIndexOf('\\'), target.lastIndexOf('/'))
  mkdirSync(dirEnd <= 0 ? '.' : target.slice(0, dirEnd), { recursive: true })
  const tmp = `${target}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, target)
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      /* 清不掉就算了 */
    }
    throw err
  }
}
