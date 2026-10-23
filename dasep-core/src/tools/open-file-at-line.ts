/**
 * openFileAtLine —— 打开本地文件（可选定位到行）的后端能力。
 *
 * 本地文件链接 `#L24` / `#L24-L30` 的语义：优先用 VS Code CLI `code --goto <path>:<line>`
 * 精确定位到行；未安装编辑器则 fallback 系统默认应用打开（`cmd /c start`），此时无法定位行，
 * 在结果 `error` 里如实说明。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { OpenFileAtLineArgs, OpenFileAtLineResult } from '@dasep-ai/common'

/** 运行一条命令并等退出，返回 stdout；非 0 退出 / spawn 错误 → reject。 */
function runCmd(command: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { windowsHide: true, shell: false })
        let out = ''
        child.stdout?.on('data', (d: Buffer) => { out += String(d) })
        child.stderr?.on('data', () => { /* 忽略 */ })
        child.on('error', reject)
        child.on('close', (code) => {
            if (code === 0) resolve(out.trim())
            else reject(new Error(`命令退出码 ${code}`))
        })
    })
}

/** VS Code CLI 常见安装路径（bin/code.cmd）。 */
function codeCliCandidates(): string[] {
    const local = process.env.LOCALAPPDATA ?? ''
    const pf = process.env.ProgramFiles ?? ''
    return [
        join(local, 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
        join(pf, 'Microsoft VS Code', 'bin', 'code.cmd'),
        join(local, 'Programs', 'VSCodium', 'bin', 'codium.cmd'),
    ]
}

function findEditorCli(): string | null {
    for (const p of codeCliCandidates()) {
        if (existsSync(p)) return p
    }
    return null
}

/**
 * 打开本地文件（可选定位到行）。**不抛**：`ok:false` 时 `error` 带原因。
 * @param args - 目标绝对路径 + 可选行号（≥1）。
 */
export async function openFileAtLine(args: OpenFileAtLineArgs): Promise<OpenFileAtLineResult> {
    const path = typeof args?.path === 'string' ? args.path.trim() : ''
    const line = typeof args?.line === 'number' && Number.isInteger(args.line) && args.line >= 1 ? args.line : undefined
    if (!path) return { ok: false, opened: false, viaEditor: false, path, error: 'path 为空' }
    if (!existsSync(path)) return { ok: false, opened: false, viaEditor: false, path, line, error: `文件不存在：${path}` }

    // 1) 优先编辑器定位到行
    if (line) {
        const cli = findEditorCli()
        if (cli) {
            try {
                const goto = `${path}:${line}`
                await runCmd(cli, ['--goto', goto])
                return { ok: true, opened: true, viaEditor: true, path, line, command: `"${cli}" --goto "${goto}"` }
            } catch {
                /* fallthrough：默认应用打开 */
            }
        }
    }

    // 2) fallback：系统默认应用打开（无法定位到行）
    try {
        await runCmd('cmd.exe', ['/c', 'start', '', path])
        return {
            ok: true, opened: true, viaEditor: false, path, line,
            error: line ? '未检测到 VS Code，已用默认应用打开（无法定位到指定行）' : undefined,
        }
    } catch (error) {
        return {
            ok: false, opened: false, viaEditor: false, path, line,
            error: error instanceof Error ? error.message : String(error),
        }
    }
}
