/**
 * dasep-preference-inject —— DSH 进程偏好注入桥（真实装配点）。
 *
 * 背景：`ctx.dasepSystemPrompt` 的 service-bridge（docs/dasep/ctx-injections.zh.md N5）
 * 此前从未实现——dasep-input-gate 只跑在 dasep-host 进程（无 DSH 官方 systemPrompt），
 * 每次启动都记「未装配 DSH 系统提示词服务，跳过全部提示词段注入」，个人偏好从未真正
 * 进过系统提示词（CHECKLIST 2026-09 标注的「已完成」仅覆盖单元测试，运行链未通）。
 *
 * 本插件是 DSH 侧的最小桥（不动 DSH 源码、不建独立 service-bridge 包）：
 *   1) 经 cordis `ctx.get('systemPrompt')` 取 DSH 官方系统提示词注册服务
 *      （vendor/packages/boot/app-boot/src/index.ts 同款用法，官方注册名 `systemPrompt`）；
 *   2) 幂等装配 `ctx.dasepPreference`（createPreferenceStore → `~/.dasep/storage/PREFERENCE.md`，
 *      与桌面端设置页写入同一路径，跨进程共享同一文件）；
 *   3) 注册 `dasep:preference` 段：`text` 每次组装现取——热读 config.yml `preferenceEnabled`
 *      总开关（设置页「启用 / 禁用」，改配置即时生效、无需重启）+ `renderSync` 现取偏好内容
 *      （空偏好返回空串，DSH 渲染时空段自动消失）。
 *
 * 挂载点：dasep-frontend.patch.yml（DSH overlay）。
 * 失败容忍：任一步失败记日志，不阻断 DSH 启动。
 */
import { getDefaultLogger } from '@dasep-ai/common'
import { createPreferenceStore } from '@dasep-ai/storage'
import { readDesktopSwitches } from './dasep-preference-shared.ts'

const NAME = 'dasep-preference-inject'
/** cordis 插件 id，须与 dasep-frontend.patch.yml 中该项 id 一致。 */
export const name = NAME
const log = () => getDefaultLogger(NAME)

/** 与 dasep-input-gate preference.ts 同口径：注入段名、排序位、截断上限。 */
const SECTION_NAME = 'dasep:preference'
const SECTION_ORDER = 100
const DEFAULT_MAX_CHARS = 1375

/** 插件 apply 收到的 cordis 上下文（只声明用到的面）。 */
interface PluginContext {
  get?: (name: string, strict?: boolean) => unknown
  provide?: (name: string, value: unknown) => unknown
}

/** 取不到 systemPrompt 时的递增重试延迟（ms）：4 次覆盖约 4.9s，覆盖 DSH 核心服务装配窗口。 */
const RETRY_DELAYS = [300, 700, 1400, 2500]
/** 已成功注册注入段（防重试竞态重复注册）。 */
let registered = false
/** 已重试次数（进程生命周期内）。 */
let retryCount = 0

type GetFn = NonNullable<PluginContext['get']>
type ProvideFn = NonNullable<PluginContext['provide']>

export function apply(ctx?: PluginContext): void {
  if (ctx === undefined) return
  const self = ctx as unknown as PluginContext
  const get = self.get
  const provide = self.provide
  if (typeof get !== 'function') {
    log().warn(NAME + ': ctx.get 不可用，跳过偏好注入（不影响 DSH 其他能力）')
    return
  }

  const dispose = tryAttach(ctx, get, provide)
  if (dispose) {
    if (typeof dispose === 'function') return void dispose
    return
  }
  // apply 时未取到（插件装配顺序偶发早于 DSH 核心服务）→ 有限次递增延迟重试，不永久放弃。
  scheduleRetry(ctx, get, provide)
}

/** 取不到 systemPrompt / 注册失败时递增延迟重试（每次重试重走 tryAttach，成功即停）。 */
function scheduleRetry(ctx: PluginContext, get: GetFn, provide: ProvideFn | undefined): void {
  const delay = RETRY_DELAYS[retryCount]
  if (delay === undefined) {
    log().warn(NAME + ': 多次重试仍未取到 DSH 官方 systemPrompt 服务，放弃本次启动注入（重启后自动重试）')
    return
  }
  retryCount += 1
  setTimeout(() => {
    if (registered) return // 重试竞态：已成功注册则不再动作
    const dispose = tryAttach(ctx, get, provide)
    if (dispose) {
      log().info(NAME + ': 重试成功——已装配 dasep:preference 注入段（DSH 官方 systemPrompt）')
    } else {
      scheduleRetry(ctx, get, provide)
    }
  }, delay)
}

/** 幂等装配偏好存储 + 注册注入段；失败返回 undefined（由调用方决定放弃或重试）。 */
function tryAttach(
  ctx: PluginContext,
  get: GetFn,
  provide: ProvideFn | undefined,
): (() => void) | undefined {
  // 1) 取 DSH 官方系统提示词注册服务（官方注册名 systemPrompt）。
  let systemPrompt: { section?: (section: { name: string; order: number; text: string | (() => string); interpolate?: boolean; complete?: boolean }) => () => void } | undefined
  try {
    const found = get.call(ctx, 'systemPrompt')
    if (found && typeof (found as { section?: unknown }).section === 'function') {
      systemPrompt = found as typeof systemPrompt
    }
  } catch {
    systemPrompt = undefined
  }
  if (!systemPrompt) {
    log().warn(NAME + ': 未取到 DSH 官方 systemPrompt 服务，偏好注入不可用（不影响 DSH 其他能力）')
    return undefined
  }

  // 2) 幂等装配 ctx.dasepPreference（同一 PREFERENCE.md，与桌面端设置页跨进程共享）。
  let preference: ReturnType<typeof createPreferenceStore> | undefined
  try {
    const existing = get.call(ctx, 'dasepPreference')
    if (existing && typeof (existing as { renderSync?: unknown }).renderSync === 'function') {
      preference = existing as typeof preference
    }
  } catch {
    preference = undefined
  }
  if (!preference) {
    if (typeof provide !== 'function') {
      log().warn(NAME + ': ctx.provide 不可用，偏好存储未装配，注入不可用')
      return undefined
    }
    try {
      preference = createPreferenceStore({})
      provide.call(ctx, 'dasepPreference', preference)
    } catch (error) {
      log().warn(NAME + ': 偏好存储装配失败，注入不可用', { where: NAME + '#tryAttach', error: String(error) })
      return undefined
    }
  }

  // 3) 注册 dasep:preference 段：text 每次组装现取（热读开关 + 现取偏好内容）。
  try {
    const dispose = systemPrompt.section!({
      name: SECTION_NAME,
      order: SECTION_ORDER,
      text: () => {
        const sw = readDesktopSwitches()
        const enabled = sw.enabled ?? false
        if (!enabled) return ''
        try {
          return preference!.renderSync({ maxChars: DEFAULT_MAX_CHARS }).text
        } catch {
          return ''
        }
      },
    })
    registered = true
    // 记录装配事实，便于日志核验（与 host 侧 input-gate 的「跳过」日志区分）。
    log().info(NAME + ': 已装配 dasep:preference 注入段（DSH 官方 systemPrompt），偏好开关热读即时生效')
    if (typeof dispose === 'function') {
      // 返回注销函数：插件卸载时自动移除注入段（cordis 卸载时调用）。
      return dispose
    }
    return undefined
  } catch (error) {
    log().warn(NAME + ': 注入段注册失败，偏好不可用', { where: NAME + '#tryAttach', error: String(error) })
    return undefined
  }
}
