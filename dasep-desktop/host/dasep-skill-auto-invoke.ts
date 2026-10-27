/**
 * dasep-skill-auto-invoke —— 「技能自动调用」总开关的 DSH 进程侧执行（cordis 插件）。
 *
 * 为什么需要：
 *   设置·通用 里有个「技能自动调用」开关（config.yml 顶层键 skillAutoInvoke，默认 false =
 *   关闭）。它的语义与用户要求一致：
 *    - ON  = 走 DSH 默认逻辑：技能名 + 描述进 <available_skills> 目录，模型按匹配自动调用；
 *    - OFF = 禁止任何自动使用 —— 连名字和描述都不进上下文；只有用户手敲 /foo 引用才加载。
 *
 * 机制（与 dasep-skill-guard 同进程、同 profile patch 插入块）：
 *   - agent/pre-step（prepend：永远跑在 tool-skill 的两个 pre-step 监听器之前）：
 *     先 await next()（让 tool-skill 把目录加进 decision.messages），再当 OFF 时把
 *     source.kind === 'skill-catalog' 的消息整条剥掉 → 模型上下文里完全不留技能目录。
 *     ⚠️ 必须 prepend：tool-skill 的第二个监听器会读注册表重新发布目录（即便历史里已有），
 *        若本监听器跑在它之后，剥掉的会是它重新发布之前的空决策，目录会漏进来。prepend
 *        保证本监听器在 tool-skill 之前执行，先让它加、再整条剥，每步必中。
 *   - tools/pre-execute（prepend）：当 OFF 时，对 skill 工具直接 deny（兜底硬拦：即便目录
 *     因历史残留而可见，模型也调不动技能工具）。
 *
 *   ⚠️ 两者都不影响 / 引用：/foo 走 tool-skill 第一个 pre-step 监听器（按 isUserInvocable
 *     把正文直接注入成用户消息，见 vendor tool-skill/src/index.ts:177），根本不碰 skill 工具，
 *     故 OFF 下 / 引用照常可用。本插件只拦「模型经 skill 工具自动加载」这一条路径。
 *
 * 配置真源：~/.dasep/dasep-desktop/config.yml 的 skillAutoInvoke（经 @dasep-ai/storage 的
 *   readDesktopConfig 读，mtime 热重载：用户切开关立即生效，不必重启 DSH）。
 *
 * 加载方式：scripts/dev-all.js 的 DASEP_HOST_PLUGINS（insert 块，排在 preset 的 tool-skill
 *   之前；prepend 再强制本插件 pre-step 先于 tool-skill）。改本文件后
 *   `node scripts/dev-all.js --ensure-dsh-env` 重写 profile patch，dsh-hmr 热重载。
 */

import { homedir } from 'node:os'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { readDesktopConfig } from '@dasep-ai/storage'

const NAME = 'dasep-skill-auto-invoke'

/** cordis 插件 id，须与 scripts/dev-all.js 的 DASEP_HOST_PLUGINS 中该项 id 一致。 */
export const name = NAME

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名），各处按 `{ ...WHERE, fn }` 细化。 */
const WHERE = { file: 'dasep-desktop/host/dasep-skill-auto-invoke.ts', fn: 'apply' }

/** 进程级默认 logger（⚠️ 惰性取用：DSH 进程侧 ctx.dasepLogger 从未被 provide，见 dasep-config.ts 文件头）。 */
const log = () => getDefaultLogger(NAME)

/* ────────────────────────────────────────────────────────────────────────────
 * config.yml 热读（mtime 缓存，对齐 task-center/gate.ts）：用户切开关立即生效，不必重启。
 * ──────────────────────────────────────────────────────────────────────────── */

let cacheMtime = -1
let cacheEnabled: boolean | null = null

/** config.yml 绝对路径（与 dasep-preference-shared / dasep-config 同口径：env 优先）。 */
function desktopConfigPath(): string {
  const fromEnv = process.env.DASEP_DESKTOP_CONFIG
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return join(homedir(), '.dasep', 'dasep-desktop', 'config.yml')
}

/**
 * 技能自动调用是否开启（默认 false = 关闭 = 禁止自动使用，仅 / 引用可用）。
 * config.yml 缺键 / 文件缺失 / 读坏 → 回落 false。mtime 未变则直接用缓存。
 */
function isAutoInvokeEnabled(): boolean {
  try {
    const path = desktopConfigPath()
    if (!existsSync(path)) {
      cacheMtime = 0
      cacheEnabled = false
      return false
    }
    const mtime = statSync(path).mtimeMs
    if (mtime !== cacheMtime || cacheEnabled === null) {
      cacheMtime = mtime
      const cfg = readDesktopConfig(path)
      cacheEnabled = cfg.skillAutoInvoke === true
    }
    return cacheEnabled
  } catch (error) {
    // 读坏不阻断：回落「关闭」语义（最严档），记日志排查。
    logCatch(log(), { ...WHERE, fn: 'isAutoInvokeEnabled' }, error, {})
    return false
  }
}

/** cordis 事件监听器的最小形状（不 import DSH 类型，避免类型/运行时错位）。 */
interface PreStepDecision {
  kind: string
  messages?: readonly unknown[]
}

/**
 * cordis 装配入口：挂两个监听器（都 prepend，保证先于 tool-skill）。
 * 不写 export const inject —— 避免整个插件等依赖就绪才激活（见 dasep-skill-guard 同款说明），
 * listeners 在 agent 作用域发射，DSH 进程侧 ctx.on 即可接收（与 skill-guard 同口径）。
 */
export function apply(ctx?: unknown): void {
  if (ctx === undefined) return
  const c = ctx as {
    on?: (
      event: string,
      listener: (...args: unknown[]) => unknown,
      options?: { prepend?: boolean; global?: boolean },
    ) => unknown
  }
  if (typeof c.on !== 'function') {
    log().warn('ctx.on 不可用，技能自动调用开关未挂载', { where: WHERE.file })
    return
  }

  // 启动时日志一次当前开关状态（失败容忍：读坏也不影响挂载）。
  log().info(`技能自动调用开关：初始状态 = ${isAutoInvokeEnabled() ? '开启' : '关闭（禁止自动调用，仅 / 引用可用）'}`, {
    where: `${WHERE.file}#apply`,
  })

  // ① agent/pre-step：OFF 时剥掉技能目录消息。prepend 强制跑到 tool-skill 之前。
  // 监听器参数用 (...args: unknown[]) 以匹配 cordis 的 ctx.on 签名（next 始终是末位实参）。
  c.on(
    'agent/pre-step',
    async (...args: unknown[]) => {
      const next = args[args.length - 1] as () => Promise<PreStepDecision>
      const decision = await next()
      if (decision?.kind === 'reject') return decision
      if (isAutoInvokeEnabled()) return decision
      const msgs = decision?.messages
      if (!Array.isArray(msgs)) return decision
      const filtered = (msgs as unknown[]).filter(
        (m) => (m as { source?: { kind?: unknown } } | undefined)?.source?.kind !== 'skill-catalog',
      )
      if (filtered.length === msgs.length) return decision
      return { ...decision, messages: filtered }
    },
    { prepend: true },
  )

  // ② tools/pre-execute：OFF 时对 skill 工具硬拒（兜底；/ 引用不走 skill 工具，不受影响）。
  c.on(
    'tools/pre-execute',
    async (...args: unknown[]) => {
      const next = args[args.length - 1] as () => Promise<unknown>
      const execRaw = args[0] as { name?: unknown; agent?: { id?: unknown } }
      const name = typeof execRaw?.name === 'string' ? execRaw.name : ''
      if (name === 'skill' && !isAutoInvokeEnabled()) {
        log().debug('技能自动调用关闭：拒绝 skill 工具调用', {
          where: `${WHERE.file}#pre-execute`,
          sessionId: typeof execRaw?.agent?.id === 'string' ? execRaw.agent.id : '',
        })
        return { kind: 'deny', reason: '技能自动调用已关闭：技能不会被自动调用，仅可通过 / 显式引用。' }
      }
      return next()
    },
    { prepend: true },
  )
}
