/**
 * E2E 专用 · config.yml 的最小 YAML 工具（只处理「纯缩进 + 标量」的常见形状）
 *
 * 为什么要有它：模块设置的真源就是 `~/.dasep/dasep-desktop/config.yml`，
 * 而 `employee-settings-store.ts#getEmployeeModuleSettings()` 每次调用都 `readDesktopConfig()` **现读**，
 * 所以用例可以「改文件 → 立刻验证生效值」，不必重启 DSH。
 *
 * 边界（刻意不做的）：不引第三方 yaml 依赖、不处理锚点/多行块/数组、不做语法校验。
 * 只提供「定位段落 → 替换/读取某个标量」两件事；找不到就抛错，绝不静默改错地方。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const CONFIG_PATH = process.env.DASEP_DESKTOP_CONFIG ?? join(homedir(), '.dasep', 'dasep-desktop', 'config.yml')

export const leadingSpaces = (line: string): number => line.length - line.trimStart().length

/**
 * 按「缩进栈」定位段落，返回最后一段所在行号。
 * 第一层必须是**真·顶层（缩进 0）**，否则 `['longConversation']` 会误命中
 * `employeeModule` 下缩进 2 的同名子段，双端断言就变成自己跟自己对。
 */
export function findSectionLine(lines: string[], path: string[]): number {
  let floor = -1
  let from = 0
  for (const [depth, seg] of path.entries()) {
    const re = new RegExp(`^(\\s*)${seg}:\\s*$`)
    let hit = -1
    for (let i = from; i < lines.length; i++) {
      const line = lines[i] ?? ''
      if (line.trim() === '') continue
      if (leadingSpaces(line) <= floor) break // 已走出父段
      const m = re.exec(line)
      if (m !== null && (depth > 0 || leadingSpaces(line) === 0)) {
        hit = i
        break
      }
    }
    if (hit < 0) throw new Error(`config.yml 里找不到段落 ${path.join('.')}（第 ${depth + 1} 层 ${seg}）`)
    floor = leadingSpaces(lines[hit] ?? '')
    from = hit + 1
  }
  return from - 1
}

/** 把段落下的某个标量改成新值（保留原缩进；找不到该键抛错）。 */
export function setScalar(text: string, path: string[], key: string, value: string): string {
  const lines = text.split('\n')
  const secLine = findSectionLine(lines, path)
  const secIndent = leadingSpaces(lines[secLine] ?? '')
  let found = -1
  let foundIndent = Number.MAX_SAFE_INTEGER
  for (let i = secLine + 1; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (line.trim() === '') continue
    const ind = leadingSpaces(line)
    if (ind <= secIndent) break
    if (new RegExp(`^\\s*${key}\\s*:`).test(line) && ind < foundIndent) {
      found = i
      foundIndent = ind
    }
  }
  if (found < 0) throw new Error(`config.yml 段落 ${path.join('.')} 下找不到键 ${key}`)
  lines[found] = `${' '.repeat(foundIndent)}${key}: ${value}`
  return lines.join('\n')
}

/** 读段落下的标量原值（段落不存在 / 键不存在返回 undefined）。 */
export function readScalar(text: string, path: string[], key: string): string | undefined {
  const lines = text.split('\n')
  let secLine: number
  try {
    secLine = findSectionLine(lines, path)
  } catch {
    return undefined
  }
  const secIndent = leadingSpaces(lines[secLine] ?? '')
  let foundIndent = Number.MAX_SAFE_INTEGER
  let value: string | undefined
  for (let i = secLine + 1; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (line.trim() === '') continue
    const ind = leadingSpaces(line)
    if (ind <= secIndent) break
    const m = /^\s*([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(line)
    if (m !== null && m[1] === key && ind < foundIndent) {
      foundIndent = ind
      value = (m[2] ?? '').trim()
    }
  }
  return value
}

/** 在文件最前面插入顶层 `longConversation` 段（模拟主程序「设置-通用」写的那一份）。 */
export function insertTopLevelLongConversation(text: string, chatMessageMaxChars: number): string {
  return `longConversation:\n  dialog:\n    chatMessageMaxChars: ${chatMessageMaxChars}\n${text}`
}

/** 读整份配置文件（用例开头备份用）。 */
export function readConfig(): string {
  return readFileSync(CONFIG_PATH, 'utf8')
}

/** 写整份配置文件。 */
export function writeConfig(text: string): void {
  writeFileSync(CONFIG_PATH, text, 'utf8')
}

/** 读当前文件并取某个标量（便捷版）。 */
export function readScalarNow(path: string[], key: string): string | undefined {
  return readScalar(readConfig(), path, key)
}
