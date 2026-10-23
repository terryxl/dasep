/**
 * 自动化模块 RPC channel（走 dasepRPC：自定义 channel，非 DSH 官方 @Remote）。
 *
 * channel 名 `dasep-automation` + 方法表 `<namespace>/<method>`（automation/create、list、get、
 * update、setEnabled、remove）。经 dasep-core 的 `registerModuleChannel` 挂到
 * `/api/dasep-automation/*`；前端用 dasep-common 的 `createDshRpc().call('dasep-automation/automation/create', …)`。
 *
 * ⚠️ 契约归属：channel/方法常量与 DTO **只在本模块**（backend 与 frontend 各一份，靠模块内
 * 约定对齐），**不放进 dasep-common**——自动化是完全独立的模块。recordRun 是运行期内部动作，
 * 不对外暴露（调度器在进程内直接调 store）。
 */
import type { ModuleRpcMethods } from '@dasep-ai/core'
import type { Automation, AutomationInput } from './automation.types.js'
import type { AutomationStore } from './automation-store.js'

/** 自动化 RPC channel（与 plugin.manifest.yml 的 backend.rpc.channel 同源）。 */
export const AUTOMATION_CHANNEL = 'dasep-automation' as const

/** 方法命名空间（信封 method 形如 `<channel>/<namespace>/<method>`）。 */
export const AUTOMATION_NS = 'automation' as const

/** 方法常量（前端 `createDshRpc().call(\`${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/create\`, …)` 同源）。 */
export const AUTOMATION_METHODS = {
  create: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/create`,
  list: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/list`,
  get: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/get`,
  update: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/update`,
  setEnabled: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/setEnabled`,
  remove: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/remove`,
  // 执行历史（dasep_automation_run）
  runList: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/runList`,
  runGet: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/runGet`,
  runRemove: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/runRemove`,
} as const

/** RPC 入参/出参的模块级 DTO（前端 useAutomationRpc 按同形状声明）。 */

export interface AutomationCreateArgs {
  name: string
  prompt: string
  workspace: string
  frequency: Automation['frequency']
  validity: Automation['validity']
}
export interface AutomationUpdateArgs {
  automationId: string
  patch: AutomationInput
  expectedRevision: number
}
export interface AutomationSetEnabledArgs {
  automationId: string
  enabled: boolean
  expectedRevision: number
}
export interface AutomationGetArgs {
  automationId: string
}
export interface AutomationRemoveArgs {
  automationId: string
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} 必须为非空字符串`)
  }
  return value.trim()
}

function requireAutomationId(value: unknown): string {
  return requireString(value, 'automationId')
}

function requireRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error('expectedRevision 必须为非负整数')
  }
  return value
}

/**
 * 组装自动化方法表（注入 store）。
 * handlers 全部为 RPC 信封里的 handler：入参 `payload.args`，返回任意 JSON 值。
 */
export function automationChannelMethods(store: AutomationStore): ModuleRpcMethods {
  return {
    'automation/create': async (args) => {
      const name = requireString(args.name, 'name')
      const prompt = requireString(args.prompt, 'prompt')
      const workspace = requireString(args.workspace, 'workspace')
      if (!args.frequency || typeof args.frequency !== 'object') throw new Error('frequency 缺失')
      if (!args.validity || typeof args.validity !== 'object') throw new Error('validity 缺失')
      const input: AutomationInput = {
        name,
        prompt,
        workspace,
        frequency: args.frequency as Automation['frequency'],
        validity: args.validity as Automation['validity'],
      }
      return store.create(input)
    },
    'automation/list': async () => store.list(),
    'automation/get': async (args) => {
      const automationId = requireAutomationId(args.automationId)
      const item = await store.get(automationId)
      if (!item) throw new Error(`自动化不存在：${automationId}`)
      return item
    },
    'automation/update': async (args) => {
      const automationId = requireAutomationId(args.automationId)
      const expectedRevision = requireRevision(args.expectedRevision)
      const patch = (args.patch ?? {}) as Partial<AutomationInput>
      // 只透传白名单可更新字段（name/prompt/workspace/frequency/validity），防注入
      const clean: Partial<AutomationInput> = {}
      if (patch.name !== undefined) clean.name = requireString(patch.name, 'name')
      if (patch.prompt !== undefined) clean.prompt = requireString(patch.prompt, 'prompt')
      if (patch.workspace !== undefined) clean.workspace = requireString(patch.workspace, 'workspace')
      if (patch.frequency !== undefined) clean.frequency = patch.frequency
      if (patch.validity !== undefined) clean.validity = patch.validity
      if (Object.keys(clean).length === 0) throw new Error('无可更新字段')
      const ok = await store.update(automationId, clean, expectedRevision)
      if (!ok) throw new Error(`自动化不存在或版本冲突：${automationId}`)
      return { ok: true }
    },
    'automation/setEnabled': async (args) => {
      const automationId = requireAutomationId(args.automationId)
      const enabled = args.enabled === true
      const expectedRevision = requireRevision(args.expectedRevision)
      const ok = await store.setEnabled(automationId, enabled, expectedRevision)
      if (!ok) throw new Error(`自动化不存在或版本冲突：${automationId}`)
      return { ok: true }
    },
    'automation/remove': async (args) => {
      const automationId = requireAutomationId(args.automationId)
      const ok = await store.remove(automationId)
      if (!ok) throw new Error(`自动化不存在：${automationId}`)
      return { ok: true }
    },
    // ---------- 执行历史（dasep_automation_run） ----------
    'automation/runList': async (args) => {
      const automationId = requireAutomationId(args.automationId)
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 100
      return store.listRuns(automationId, Math.min(limit, 500))
    },
    'automation/runGet': async (args) => {
      const runId = requireString(args.runId, 'runId')
      const run = await store.getRun(runId)
      if (!run) throw new Error(`执行记录不存在：${runId}`)
      return run
    },
    'automation/runRemove': async (args) => {
      const runId = requireString(args.runId, 'runId')
      const ok = await store.removeRun(runId)
      if (!ok) throw new Error(`执行记录不存在：${runId}`)
      return { ok: true }
    },
  }
}
