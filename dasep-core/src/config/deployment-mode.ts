/**
 * 部署模式判定（dasep-core / config）——`local`（单机桌面）/ `saas`（云端下发配置与审批）。
 *
 * ## 为什么需要
 *
 * 同一个 `dasep-business` 模块会跑在两种部署形态下，**审批语义不同**：
 * - **本地（local）**：用户是自己的数据主人，写操作不需要人工审批（权限不足仍拦）。
 *   审批单、审批中心、跨天恢复这一整套是 SaaS 合规要求，本地不该产生噪音。
 * - **SaaS（saas）**：企业多角色，写操作走审批中枢建单 → 人工裁决 → 自动执行。
 *
 * 判定必须有**单一真源**，不能让每个消费方各读各的（否则「页面显示要审批、闸门却放行」）。
 *
 * ## 优先级
 *
 * 1. 环境变量 `DASEP_DEPLOY_MODE`（`local` / `saas`，dev / 集成测试用；非法值忽略）；
 * 2. `config/app.json` 的 `deployment.mode`（用户可手改，见 config.zh.md「app.json 只读」）；
 * 3. 默认 **`local`** —— 本仓当前只有桌面端，缺省按本地处理是安全方向（不产生审批单）。
 *
 * 读文件失败 / 字段缺失一律回落默认值，**不抛**（模式判定不能影响启动）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigRoot } from '@dasep-ai/common'

/** 部署形态：本地单机 / 云端 SaaS。 */
export type DeploymentMode = 'local' | 'saas'

/** 环境变量名（显式覆盖，优先级最高）。 */
export const DEPLOYMENT_MODE_ENV = 'DASEP_DEPLOY_MODE'

/** 缺省部署形态：本仓当前只有桌面端，缺省按本地处理。 */
export const DEFAULT_DEPLOYMENT_MODE: DeploymentMode = 'local'

/** 把任意输入规整成 `DeploymentMode`（不认识 ⇒ `undefined`）。 */
function asMode(value: unknown): DeploymentMode | undefined {
    if (typeof value !== 'string') return undefined
    const v = value.trim().toLowerCase()
    if (v === 'local' || v === 'saas') return v
    if (v === 'daas' || v === 'cloud') return 'saas'
    return undefined
}

/**
 * 解析当前部署形态。
 *
 * @param configDir - 配置目录（dev = 仓库 `config/`；prod = `~/.dasep/config`）；
 *                    缺省取 `getConfigRoot()`（随「全局数据根目录」设置移动）。
 */
export function resolveDeploymentMode(configDir?: string | null): DeploymentMode {
    const fromEnv = asMode(process.env[DEPLOYMENT_MODE_ENV])
    if (fromEnv !== undefined) return fromEnv

    const dir = configDir ?? getConfigRoot()
    try {
        const file = join(dir, 'app.json')
        if (!existsSync(file)) return DEFAULT_DEPLOYMENT_MODE
        const raw = JSON.parse(readFileSync(file, 'utf8')) as {
            deployment?: { mode?: unknown }
            mode?: unknown
        }
        // `deployment.mode` 是正式位置；顶层 `mode` 作历史/手写容错
        return asMode(raw?.deployment?.mode) ?? asMode(raw?.mode) ?? DEFAULT_DEPLOYMENT_MODE
    } catch {
        // 读失败不影响启动：按缺省（本地）处理
        return DEFAULT_DEPLOYMENT_MODE
    }
}

/** 是否 SaaS 部署（= 需要人工审批）。 */
export function isSaasDeployment(configDir?: string | null): boolean {
    return resolveDeploymentMode(configDir) === 'saas'
}
