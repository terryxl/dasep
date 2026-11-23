/**
 * openapi-forge 部署清单持久化（dasep-storage / forge）。
 *
 * 「已部署的本地连接器」需要跨 DSH 重启存活：重启后模块 backend 要根据这份清单
 * 把每个 op 重新注册成 DSH 工具（桌面版靠 syncMcpPatchFile + 子进程，模块版改为直接注册）。
 * 清单落在 ~/.dasep/openapi-forge/deployments/<serverName>.json（与凭据库同级，属 .dasep 存储）。
 *
 * 这里只存「重新注册需要的必要信息」：serverName / systemId / baseUrl / credRef + 编译好的 ops。
 * ops 在部署期由 deriveFromOpenApiDocument 编译一次，落盘后重启直接复用，避免重启时再依赖工作区契约。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { forgeRoot } from './forge-paths.ts'

const WHERE = { file: 'dasep-storage/src/forge/forge-deploy.ts', fn: 'readDeployment' }
const log = () => getDefaultLogger('forge-deploy')

/** 单个 op 的编译结果（与 tools/openapi-forge 的 op 同口径；JSON 后仍可被 call-tool 直接消费）。 */
export interface ForgeOpSpec {
  kind: string
  method: string
  path: string
  paramIn?: Record<string, string>
  resultPath?: string
  idField?: string
  pagination?: unknown
  /**
   * 该 op 自己的服务器 origin（如 `http://localhost:7011`）。
   * 一个系统可能前后端分端口（MES：页面 3000 / API 7011），此时不能共用一个 baseUrl，
   * 否则全部打到前端页面上 → 404 HTML。缺省时才回落到 deployment 的 baseUrl。
   */
  baseUrl?: string
}

/** 一个编译好的 op 工具（落盘形态：不含 execute 闭包）。 */
export interface StoredOp {
  name: string
  description: string
  parameters: Record<string, unknown>
  op: ForgeOpSpec
  /**
   * 能力 id：`<system>.<resource>.<kind>`（见 backend `openapi-forge/capability-id.ts`）。
   *
   * 三套 id 里的**唯一换算枢纽**：物理工具名（`name`，DSH 要的短名）、契约里的
   * `x-mcp-tool-name`、表单能力（按钮/审批资产）都从这里对过来。
   * 老清单（本次改动之前落的盘）没有这个字段 → 读取时按 op.kind 现算（见 `ensureCapabilityId`）。
   */
  capabilityId?: string
  /**
   * 契约声明的风险等级，**已归一化**成 `low | medium | high`（契约原值 `read|write|danger`
   * 由 `contractRiskOf` 换算后再落盘）。
   *
   * 为什么落盘：桌面侧的审批目录只读得到部署清单，读不到契约文件；不把这个值运输过来，
   * 桌面就只能按 `op.kind` 猜风险 —— 同一个 toolId 会在页面按钮与对话窗口显示两个风险等级。
   * 老清单没有这个字段 → 读取时走 `resolveOperationRisk` 的配置/内置兜底（不报错、不猜高）。
   */
  risk?: string
}

/** 一份连接器部署清单。 */
export interface ForgeDeployment {
  serverName: string
  systemId: string
  baseUrl: string
  credRef: string
  ops: StoredOp[]
}

function deploymentsDir(): string {
  return join(forgeRoot(), 'deployments')
}

function fileOf(serverName: string): string {
  return join(deploymentsDir(), `${serverName}.json`)
}

/** 读取一份部署清单；不存在 / 损坏 → null。 */
export function readDeployment(serverName: string): ForgeDeployment | null {
  const path = fileOf(serverName)
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as ForgeDeployment
  } catch (error) {
    logCatch(log(), WHERE, error, { serverName, path, note: '损坏回落 null' })
    return null
  }
}

/** 写一份部署清单（整体覆盖）。 */
export function writeDeployment(d: ForgeDeployment): void {
  const path = fileOf(d.serverName)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(d, null, 2), 'utf8')
}

/** 删除一份部署清单；不存在也静默成功。 */
export function removeDeployment(serverName: string): void {
  const path = fileOf(serverName)
  if (existsSync(path)) {
    try {
      unlinkSync(path)
    } catch (error) {
      logCatch(log(), WHERE, error, { serverName, path })
    }
  }
}

/** 列出所有已部署清单（读目录，逐个解析；单个损坏跳过）。 */
export function listDeployments(): ForgeDeployment[] {
  const dir = deploymentsDir()
  if (!existsSync(dir)) return []
  const out: ForgeDeployment[] = []
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue
    const full = join(dir, file)
    try {
      const d = JSON.parse(readFileSync(full, 'utf8')) as ForgeDeployment
      if (typeof d.serverName === 'string' && d.serverName !== '') out.push(d)
    } catch (error) {
      logCatch(log(), WHERE, error, { file, note: '损坏跳过' })
    }
  }
  return out
}
