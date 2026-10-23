/**
 * CliKeychainBackend —— 通过各平台**自带命令行工具**访问系统钥匙串。
 *
 * 口径见 docs/dasep/crypto.zh.md §6。
 *
 * 选型理由：不引入原生模块。`keytar` 早已归档，且需要为每个平台准备编译工具链，
 * 对一个分发到客户机器上的桌面应用来说代价太高。三个平台的系统工具都是**预装**的：
 *
 *   | 平台   | 工具                  | 底层保护                            |
 *   |--------|-----------------------|-------------------------------------|
 *   | macOS  | `security`            | Keychain                            |
 *   | Linux  | `secret-tool`         | libsecret / Secret Service          |
 *   | Windows| PowerShell + DPAPI    | CurrentUser 作用域，绑账号+机器     |
 *
 * **铁律：不许降级。** 后端不可用就抛 `KEYCHAIN_UNAVAILABLE`，
 * 绝不悄悄改写成明文文件——那正是 Codex issue #14704 干的事，
 * 用户只留一条 warn 日志却以为自己是安全的（见 crypto.zh.md §6）。
 *
 * Windows 说明：系统没有"通用凭据"命令行工具（`cmdkey` 只管网络凭据且读不回来），
 * 所以走 DPAPI —— 用 `ProtectedData` 把值加密成 base64 存进数据根目录下的单个文件。
 * DPAPI 的 CurrentUser 作用域意味着**只有本机本账号能解**，保护强度与凭据管理器等价。
 * 这是"库里存密文、密文由系统密钥包着"的混合形态，不是明文落盘。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
    APP_DATA_NAME,
    type IKeychainBackend,
    KeychainError,
    getDataRoot,
} from '@dasep-ai/common'

/** 钥匙串不可用时 isAvailable() 报的名字 */
export const UNAVAILABLE_BACKEND_NAME = 'unavailable'

/** CliKeychainBackend 的入参 */
export interface ICliKeychainBackendOptions {
    /**
     * Windows DPAPI 落盘路径。默认 `<dataRoot>/secret-dpapi.enc`。
     * macOS / Linux 忽略此项（值进的是系统钥匙串，不落我们的文件）。
     */
    storeFile?: string
    /** 覆盖平台判定，测试用 */
    platform?: NodeJS.Platform
}

const UNAVAILABLE_MSG =
    '当前环境没有可用的系统钥匙串。' +
    '**不会降级为明文文件**——请让用户显式选择其它登录方式，或安装 secret-tool（Linux）。'

/** macOS `security` 找不到条目时的退出码 */
const MACOS_ITEM_NOT_FOUND = 44

/** 跑一个命令，同步拿结果。抛 KeychainError 由调用处决定 */
function run(
    cmd: string,
    args: string[],
    opts: { input?: string; backend: string; code: 'KEYCHAIN_READ_FAILED' | 'KEYCHAIN_WRITE_FAILED' | 'KEYCHAIN_DELETE_FAILED' },
): { status: number | null; stdout: string; stderr: string } {
    const r = spawnSync(cmd, args, {
        encoding: 'utf8',
        input: opts.input,
        // 不继承 stdio：绝不能让密钥出现在控制台或被宿主重定向到日志
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
    })
    if (r.error) {
        throw new KeychainError(opts.code, `调用 ${cmd} 失败：${r.error.message}`, opts.backend)
    }
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

export class CliKeychainBackend implements IKeychainBackend {
    private readonly platform: NodeJS.Platform
    private readonly storeFile: string

    constructor(opts?: ICliKeychainBackendOptions) {
        this.platform = opts?.platform ?? process.platform
        this.storeFile = opts?.storeFile ?? join(getDataRoot(), 'secret-dpapi.enc')
    }

    get name(): string {
        switch (this.platform) {
            case 'darwin':
                return 'macos-security'
            case 'linux':
                return 'linux-secret-tool'
            case 'win32':
                return 'windows-dpapi'
            default:
                return UNAVAILABLE_BACKEND_NAME
        }
    }

    isAvailable(): boolean {
        switch (this.platform) {
            case 'darwin':
                // security 在所有 macOS 上都有
                return existsSync('/usr/bin/security')
            case 'linux':
                return this.which('secret-tool') !== null
            case 'win32':
                return this.which('powershell') !== null
            default:
                return false
        }
    }

    // ---------- 读 ----------

    async read(service: string, account: string): Promise<string | undefined> {
        this.assertAvailable('KEYCHAIN_READ_FAILED')
        switch (this.platform) {
            case 'darwin':
                return this.macosRead(service, account)
            case 'linux':
                return this.linuxRead(service, account)
            default:
                return this.windowsRead(service, account)
        }
    }

    // ---------- 写 ----------

    async write(service: string, account: string, secret: string): Promise<void> {
        this.assertAvailable('KEYCHAIN_WRITE_FAILED')
        switch (this.platform) {
            case 'darwin':
                return this.macosWrite(service, account, secret)
            case 'linux':
                return this.linuxWrite(service, account, secret)
            default:
                return this.windowsWrite(service, account, secret)
        }
    }

    // ---------- 删 ----------

    async remove(service: string, account: string): Promise<void> {
        this.assertAvailable('KEYCHAIN_DELETE_FAILED')
        switch (this.platform) {
            case 'darwin':
                return this.macosRemove(service, account)
            case 'linux':
                return this.linuxRemove(service, account)
            default:
                return this.windowsRemove(service, account)
        }
    }

    // ---------- 内部 ----------

    private assertAvailable(code: KeychainErrorCode): void {
        if (!this.isAvailable()) {
            throw new KeychainError('KEYCHAIN_UNAVAILABLE', UNAVAILABLE_MSG, this.name)
        }
        void code
    }

    private which(cmd: string): string | null {
        const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
            encoding: 'utf8',
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        })
        if (r.status !== 0) return null
        return r.stdout.split(/\r?\n/)[0]?.trim() || null
    }

    // ---------- macOS：security ----------

    private macosRead(service: string, account: string): string | undefined {
        const { status, stdout, stderr } = run(
            'security',
            ['find-generic-password', '-s', service, '-a', account, '-w'],
            { backend: this.name, code: 'KEYCHAIN_READ_FAILED' },
        )
        if (status === MACOS_ITEM_NOT_FOUND) return undefined
        if (status !== 0) {
            throw new KeychainError('KEYCHAIN_READ_FAILED', `security 读取失败：${stderr.trim()}`, this.name)
        }
        return stdout.replace(/\r?\n$/, '')
    }

    private macosWrite(service: string, account: string, secret: string): void {
        // -U = 已存在则更新。密码走 stdin，不进 argv —— argv 会出现在 `ps` 里
        const { status, stderr } = run(
            'security',
            ['add-generic-password', '-U', '-s', service, '-a', account, '-w'],
            { input: secret, backend: this.name, code: 'KEYCHAIN_WRITE_FAILED' },
        )
        if (status !== 0) {
            throw new KeychainError('KEYCHAIN_WRITE_FAILED', `security 写入失败：${stderr.trim()}`, this.name)
        }
    }

    private macosRemove(service: string, account: string): void {
        const { status, stderr } = run(
            'security',
            ['delete-generic-password', '-s', service, '-a', account],
            { backend: this.name, code: 'KEYCHAIN_DELETE_FAILED' },
        )
        if (status === MACOS_ITEM_NOT_FOUND) return // 幂等
        if (status !== 0) {
            throw new KeychainError('KEYCHAIN_DELETE_FAILED', `security 删除失败：${stderr.trim()}`, this.name)
        }
    }

    // ---------- Linux：secret-tool ----------

    private linuxRead(service: string, account: string): string | undefined {
        const { status, stdout, stderr } = run('secret-tool', ['lookup', 'service', service, 'account', account], {
            backend: this.name,
            code: 'KEYCHAIN_READ_FAILED',
        })
        if (status === 1) return undefined // secret-tool 用 1 表示没找到
        if (status !== 0) {
            throw new KeychainError('KEYCHAIN_READ_FAILED', `secret-tool 读取失败：${stderr.trim()}`, this.name)
        }
        return stdout.replace(/\r?\n$/, '')
    }

    private linuxWrite(service: string, account: string, secret: string): void {
        const { status, stderr } = run(
            'secret-tool',
            ['store', '--label', `${APP_DATA_NAME} ${account}`, 'service', service, 'account', account],
            { input: secret, backend: this.name, code: 'KEYCHAIN_WRITE_FAILED' },
        )
        if (status !== 0) {
            throw new KeychainError('KEYCHAIN_WRITE_FAILED', `secret-tool 写入失败：${stderr.trim()}`, this.name)
        }
    }

    private linuxRemove(service: string, account: string): void {
        const { status, stderr } = run('secret-tool', ['clear', 'service', service, 'account', account], {
            backend: this.name,
            code: 'KEYCHAIN_DELETE_FAILED',
        })
        if (status === 1) return // 幂等
        if (status !== 0) {
            throw new KeychainError('KEYCHAIN_DELETE_FAILED', `secret-tool 删除失败：${stderr.trim()}`, this.name)
        }
    }

    // ---------- Windows：DPAPI ----------

    /**
     * PowerShell 脚本。参数一律从**环境变量**读，不做字符串插值 ——
     * service/account 来自调用方，插进脚本就是注入面。
     */
    private windowsScript(op: 'protect' | 'unprotect'): string {
        const dir = dirname(this.storeFile)
        if (op === 'protect') {
            return [
                `$ErrorActionPreference='Stop'`,
                `$dir=[System.IO.Path]::GetDirectoryName($env:DASEP_DPAPI_FILE)`,
                `[System.IO.Directory]::CreateDirectory($dir) | Out-Null`,
                `$plain=[System.Text.Encoding]::UTF8.GetBytes($env:DASEP_SECRET)`,
                `$enc=[System.Security.Cryptography.ProtectedData]::Protect($plain,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
                `[System.IO.File]::WriteAllText($env:DASEP_DPAPI_FILE,[System.Convert]::ToBase64String($enc))`,
            ].join(';')
        }
        return [
            `$ErrorActionPreference='Stop'`,
            `if(-not [System.IO.File]::Exists($env:DASEP_DPAPI_FILE)){exit 3}`,
            `$enc=[System.Convert]::FromBase64String([System.IO.File]::ReadAllText($env:DASEP_DPAPI_FILE))`,
            `$dec=[System.Security.Cryptography.ProtectedData]::Unprotect($enc,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
            `[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($dec))`,
        ].join(';')
    }

    private windowsRun(
        op: 'protect' | 'unprotect',
        code: 'KEYCHAIN_READ_FAILED' | 'KEYCHAIN_WRITE_FAILED' | 'KEYCHAIN_DELETE_FAILED',
        payload?: string,
    ): { status: number | null; stdout: string; stderr: string } {
        const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', this.windowsScript(op)], {
            encoding: 'utf8',
            env: { ...process.env, DASEP_DPAPI_FILE: this.storeFile, DASEP_SECRET: payload ?? '' },
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        })
        if (r.error) {
            throw new KeychainError(code, `调用 powershell 失败：${r.error.message}`, this.name)
        }
        return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
    }

    private windowsRead(service: string, account: string): string | undefined {
        const { status, stdout, stderr } = this.windowsRun('unprotect', 'KEYCHAIN_READ_FAILED')
        if (status === 3) return undefined // 文件不存在 = 从没存过
        if (status !== 0) {
            throw new KeychainError(
                'KEYCHAIN_READ_FAILED',
                `DPAPI 解密失败：${stderr.trim()}（该文件可能由别的 Windows 账号写入）`,
                this.name,
            )
        }
        // DPAPI 只能护一个值，所以 service/account 得跟着值一起存，读回时核对，
        // 否则这个文件会变成"什么都往里塞"的盲盒。
        let parsed: { service?: string; account?: string; secret?: string }
        try {
            parsed = JSON.parse(stdout)
        } catch {
            throw new KeychainError('KEYCHAIN_READ_FAILED', 'DPAPI 内容不是合法 JSON，疑似被手工改过', this.name)
        }
        if (parsed.service !== service || parsed.account !== account) return undefined
        return typeof parsed.secret === 'string' && parsed.secret.length > 0 ? parsed.secret : undefined
    }

    private windowsWrite(service: string, account: string, secret: string): void {
        const payload = JSON.stringify({ service, account, secret })
        const { status, stderr } = this.windowsRun('protect', 'KEYCHAIN_WRITE_FAILED', payload)
        if (status !== 0) {
            throw new KeychainError('KEYCHAIN_WRITE_FAILED', `DPAPI 加密写入失败：${stderr.trim()}`, this.name)
        }
    }

    private windowsRemove(_service: string, _account: string): void {
        if (!existsSync(this.storeFile)) return // 幂等
        try {
            rmSync(this.storeFile, { force: true })
        } catch (e) {
            throw new KeychainError(
                'KEYCHAIN_DELETE_FAILED',
                `删除 DPAPI 文件失败：${(e as Error).message}`,
                this.name,
            )
        }
    }
}

/** 读一次文件内容，供测试与诊断使用（不含解密） */
export function readDpapiBlobRaw(storeFile: string): string | undefined {
    return existsSync(storeFile) ? readFileSync(storeFile, 'utf8') : undefined
}

/** 把一段文本原样写成"未加密"文件——**仅供测试构造损坏数据**，禁止在产品代码里调用 */
export function __writeRawForTest(storeFile: string, content: string): void {
    mkdirSync(dirname(storeFile), { recursive: true })
    writeFileSync(storeFile, content, 'utf8')
}

type KeychainErrorCode = ConstructorParameters<typeof KeychainError>[0]
