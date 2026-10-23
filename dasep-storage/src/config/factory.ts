/**
 * 配置工厂（dasep-storage / config）
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getConfigRoot, type IAppConfigStore, type IConfigService } from '@dasep-ai/common'
import { JsonConfigStore } from './json-config-store.ts'
import { JsonConfigStoreAdapter } from './json-config-store-adapter.ts'
import { FileConfigService } from './file-config-service.ts'

export type { IAppConfigStore, IConfigService }

/** 配置工厂的可选项 */
export interface ConfigFactoryOptions {
    /**
     * 配置目录。省略则取 `getConfigRoot()`，即 `~/.dasep/config`。
     *
     * 两种用法：
     *   - **生产**：不传 → `~/.dasep/config`
     *     （Windows `C:\Users\<u>\.dasep\config`、macOS `/Users/<u>/.dasep/config`、
     *     Linux `/home/<u>/.dasep/config`）
     *   - **开发**：传 {@link getRepoConfigDir} → 直接用仓库里的 `config/`，
     *     不碰用户家目录
     *
     * 只覆盖 config 而不重定向 dataRoot，是为了让开发模式的改动范围锁在
     * `config/` 一个目录里——storage/cache/logs 仍走 `~/.dasep`，git status 干净。
     */
    configDir?: string
}

/** 创建配置存储实例。默认 `~/.dasep/config`，可用 `opts.configDir` 覆盖。 */
export function createConfigStore(opts?: ConfigFactoryOptions): IAppConfigStore {
    return new JsonConfigStore(opts?.configDir ?? getConfigRoot())
}

/**
 * 创建配置服务（config.zh.md）。
 * - readGlobal：读 `config/app.json`，**系统只读**（用户可手改文件）
 * - readPlugin / writePluginOverride：读写 `config/plugins/{pluginId}.json`（稀疏覆盖）
 * - forPlugin：给插件的自助改配置句柄
 *
 * 首次落盘调一次 `ensureConfigFiles()`：app.json 无则按模板建，已存在则**合并覆盖**
 * （用户已有值优先、新默认键补入 —— 见 `merge-config.ts` / CHECKLIST.md §B）。
 *
 * 写入前需先 forPlugin() 或 registerSchemas() 注册该插件 schema，否则写入被拒绝。
 */
export function createConfigService(opts?: ConfigFactoryOptions & { env?: DasEnv }): IConfigService {
    const configDir = resolveConfigDir(opts)
    return new FileConfigService(configDir, new JsonConfigStoreAdapter(new JsonConfigStore(configDir)))
}

/**
 * 仓库内 `config/` 目录。**仅开发模式使用**。
 *
 * 从本文件位置反推（`dasep-storage/src/config/` 上溯三级到仓库根），
 * 不写死绝对路径，Windows / macOS / Linux 通用。
 *
 * 打包发布时由安装器把这份目录复制到 `~/.dasep/config`（见 CHECKLIST.md）。
 */
export function getRepoConfigDir(): string {
    return fileURLToPath(new URL('../../../config', import.meta.url))
}

/** 运行环境 */
export type DasEnv = 'dev' | 'prod'

/**
 * 判定 dev / prod。
 *
 * **只有环境变量能切到 dev**，没有「目录存在即 dev」这种自动推断：
 * 打包后的桌面版如果误判成 dev，会去读安装目录旁的 `config/`——那里可能
 * 是只读的、也可能是上一次安装残留，写进去等于改用户看不到的地方。
 * 猜错的代价不对称，所以宁可默认 prod。
 *
 * 打开方式（两处任选，建议第一处）：
 *   1. `DASEP_ENV=dev`  ← 推荐，意图明确
 *   2. `NODE_ENV=development`  ← 通用习惯，pnpm dev 脚本里通常已经有了
 */
export function resolveDasEnv(): DasEnv {
    if (process.env.DASEP_ENV === 'dev') return 'dev'
    if (process.env.NODE_ENV === 'development') return 'dev'
    return 'prod'
}

/**
 * 按环境解析配置目录。
 *
 * | 环境 | 配置目录 |
 * | --- | --- |
 * | dev  | `~/.dasep/config`（dev-all 已把仓库 `config/` 幂等拷贝到此；不存在时回落仓库 `config/`） |
 * | prod | `~/.dasep/config` |
 *
 * 三平台的用户目录由 `os.homedir()` 给出，不用自己拼：
 *   Windows `C:\Users\<user>\.dasep\config`
 *   macOS   `/Users/<user>/.dasep/config`
 *   Linux   `/home/<user>/.dasep/config`
 *
 * dev 优先读 `~/.dasep/config`（运行时目录），而非仓库 `config/`：
 *   - 让运行时写入（如 `writePluginOverride` 落到 `plugins/*.json`）不污染仓库 git 树；
 *   - 与 dev-all 注入的 `DASEP_CONFIG_DIR`、DSH 插件读取口径一致（config.zh.md §1.1）。
 * 仅当 `~/.dasep/config/app.json` 尚未播种（dev-all 未跑过）时回落仓库 `config/`，
 * 保证直接跑单测 / 库调试也能拿到配置。
 */
export function resolveConfigDir(opts?: ConfigFactoryOptions & { env?: DasEnv }): string {
    if (opts?.configDir) return opts.configDir
    const env = opts?.env ?? resolveDasEnv()
    if (env === 'dev') {
        // 运行时目录：dev-all 会把仓库 config/ 幂等拷入此处（见 scripts/dev-all.js）
        if (existsSync(join(getConfigRoot(), 'app.json'))) return getConfigRoot()
        // 兜底：dev-all 尚未播种时直接用仓库 config/
        const repoDir = getRepoConfigDir()
        if (existsSync(join(repoDir, 'app.json'))) return repoDir
    }
    return getConfigRoot()
}

