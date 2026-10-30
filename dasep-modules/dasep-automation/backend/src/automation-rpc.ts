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
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import type { Automation, AutomationInput, AutomationRun } from './automation.types.js'
import type { AutomationStore } from './automation-store.js'
import { translateAutomationInput, type TranslationModelPort } from './automation-translator.js'

/** 进程级默认 logger（模块 backend 无 cordis ctx logger）。 */
const log = () => getDefaultLogger('dasep-automation')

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
  // 翻译：几句话 → AutomationInput（结构化抽取）
  translate: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/translate`,
  // 立即运行 / 停止
  run: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/run`,
  runCancel: `${AUTOMATION_CHANNEL}/${AUTOMATION_NS}/runCancel`,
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
 * 组装自动化方法表（注入 store 与翻译 port 工厂）。
 * handlers 全部为 RPC 信封里的 handler：入参 `payload.args`，返回任意 JSON 值。
 *
 * @param makeTranslatePort - 按请求里前端传入的 provider/model 构造翻译 port
 *   （与聊天历史「翻译/摘要」一致：前端 `getModelSelection()` 取模型后随请求传入）。
 */
export function automationChannelMethods(
    store: AutomationStore,
    makeTranslatePort: (args: { provider?: unknown; model?: unknown }) => TranslationModelPort,
    runnerService: {
        run(automation: Automation, opts: { provider?: string; model?: string }): Promise<AutomationRun>
        cancel(runId: string): boolean
    },
): ModuleRpcMethods {
  return {
    'automation/create': async (args) => {
      const name = requireString(args.name, 'name')
      const prompt = requireString(args.prompt, 'prompt')
      const workspace = requireString(args.workspace, 'workspace')
      // frequency 可为 null（未设置：创建后由模型生成，生成前保持停止）；有值则须为对象
      if (args.frequency !== null && args.frequency !== undefined) {
        if (typeof args.frequency !== 'object') throw new Error('frequency 非法')
      }
      if (!args.validity || typeof args.validity !== 'object') throw new Error('validity 缺失')
      const input: AutomationInput = {
        name,
        prompt,
        workspace,
        frequency: (args.frequency as AutomationInput['frequency']) ?? null,
        validity: args.validity as Automation['validity'],
        ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
      }
      try {
        const created = await store.create(input)
        log().info('自动化创建成功', {
          where: 'dasep-modules/dasep-automation/backend/src/automation-rpc.ts#create',
          fields: { automationId: created.automationId, name: created.name, frequency: created.frequency },
        })
        return created
      } catch (error) {
        log().error('自动化创建失败', {
          where: 'dasep-modules/dasep-automation/backend/src/automation-rpc.ts#create',
          fields: { name: input.name, error: error instanceof Error ? error.message : String(error) },
        })
        throw error
      }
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
      // 只透传白名单可更新字段（name/prompt/workspace/frequency/validity/enabled），防注入
      const clean: Partial<AutomationInput> = {}
      if (patch.name !== undefined) clean.name = requireString(patch.name, 'name')
      if (patch.prompt !== undefined) clean.prompt = requireString(patch.prompt, 'prompt')
      if (patch.workspace !== undefined) clean.workspace = requireString(patch.workspace, 'workspace')
      if (patch.frequency !== undefined) clean.frequency = patch.frequency
      if (patch.validity !== undefined) clean.validity = patch.validity
      if (typeof patch.enabled === 'boolean') clean.enabled = patch.enabled
      if (Object.keys(clean).length === 0) throw new Error('无可更新字段')
      const ok = await store.update(automationId, clean, expectedRevision)
      if (!ok) throw new Error(`自动化不存在或版本冲突：${automationId}`)
      log().info('自动化更新成功', {
        where: 'dasep-modules/dasep-automation/backend/src/automation-rpc.ts#update',
        fields: { automationId, updatedFields: Object.keys(clean) },
      })
      return { ok: true }
    },
    'automation/setEnabled': async (args) => {
      const automationId = requireAutomationId(args.automationId)
      const enabled = args.enabled === true
      const expectedRevision = requireRevision(args.expectedRevision)
      const ok = await store.setEnabled(automationId, enabled, expectedRevision)
      if (!ok) throw new Error(`自动化不存在或版本冲突：${automationId}`)
      log().info('自动化启停成功', {
        where: 'dasep-modules/dasep-automation/backend/src/automation-rpc.ts#setEnabled',
        fields: { automationId, enabled, expectedRevision },
      })
      return { ok: true }
    },
    'automation/remove': async (args) => {
      const automationId = requireAutomationId(args.automationId)
      // 删除前取消该自动化所有运行中的 run（防止「已删除仍继续执行/显示运行中」）。
      const runningRunIds = await store.listRunningRuns(automationId)
      for (const runId of runningRunIds) runnerService.cancel(runId)
      const ok = await store.remove(automationId)
      if (!ok) throw new Error(`自动化不存在：${automationId}`)
      log().info('自动化删除成功', {
        where: 'dasep-modules/dasep-automation/backend/src/automation-rpc.ts#remove',
        fields: { automationId, cancelledRuns: runningRunIds.length },
      })
      return { ok: true }
    },
    // ---------- 翻译：几句话 → AutomationInput ----------
    'automation/translate': async (args) => {
      const text = requireString(args.text, 'text')
      // provider/model 由前端 getModelSelection() 传入（与聊天历史翻译/摘要一致）；缺省后端递进回落。
      const result = await translateAutomationInput(makeTranslatePort(args), text)
      if (!result.ok) {
        // 失败必记日志：前端 UI 把真实 error 透传给用户，这里保留证据链（路由 + 错误）。
        log().warn('automation/translate 失败', {
          where: 'dasep-modules/dasep-automation/backend/src/automation-rpc.ts#translate',
          fields: {
            kind: result.kind,
            error: result.error,
            chars: text.length,
            provider: typeof args.provider === 'string' ? args.provider : undefined,
            model: typeof args.model === 'string' ? args.model : undefined,
          },
        })
      }
      return result
    },
    // ---------- 立即运行 / 停止 ----------
    'automation/run': async (args) => {
      const automationId = requireAutomationId(args.automationId)
      const automation = await store.get(automationId)
      if (!automation) {
        log().warn('立即运行失败：自动化不存在', {
          where: 'dasep-modules/dasep-automation/backend/src/automation-rpc.ts#run',
          fields: { automationId },
        })
        throw new Error(`自动化不存在：${automationId}`)
      }
      const provider = typeof args.provider === 'string' ? args.provider : undefined
      const model = typeof args.model === 'string' ? args.model : undefined
      log().info('自动化立即运行', {
        where: 'dasep-modules/dasep-automation/backend/src/automation-rpc.ts#run',
        fields: { automationId, name: automation.name, provider, model, workspace: automation.workspace || undefined },
      })
      try {
        const run = await runnerService.run(automation, { provider, model })
        log().info('自动化立即运行已受理', {
          where: 'dasep-modules/dasep-automation/backend/src/automation-rpc.ts#run',
          fields: { automationId, runId: run.runId, status: run.status },
        })
        return run
      } catch (error) {
        logCatch(log(), { file: 'dasep-modules/dasep-automation/backend/src/automation-rpc.ts', fn: 'automation/run' }, error, { automationId, provider, model })
        throw error
      }
    },
    'automation/runCancel': async (args) => {
      const runId = requireString(args.runId, 'runId')
      const cancelled = runnerService.cancel(runId)
      log().info('自动化停止运行', {
        where: 'dasep-modules/dasep-automation/backend/src/automation-rpc.ts#runCancel',
        fields: { runId, cancelled },
      })
      return { ok: cancelled, cancelled }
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
