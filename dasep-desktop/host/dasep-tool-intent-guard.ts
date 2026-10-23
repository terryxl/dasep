/**
 * dasep-tool-intent-guard —— 「副作用门」的 DSH 进程侧装配（cordis 插件）。
 *
 * ## 它解决什么
 * 模型会擅作主张调用副作用工具（用户只让提取网页标题，模型却 write extracted_info.txt）。
 * 提示词约束（dasep-prompt 第 7 条）是软的；权限矩阵里 write 在 workspace-write 是
 * allow（用户要求可写状态不弹窗）。本插件在 **`tools/pre-execute` 瀑布**（与
 * dasep-skill-guard 同一强制点、同一进程）对**写类工具**（write / edit /
 * str_replace_editor）做「用户意图背书」校验：用户本轮消息没有保存/写文件意图、
 * 且目标是默认产物名文件 → **静默拒绝**（不弹窗、不给授权，reason 固定英文回给模型，
 * 模型自然改为在回复中直接给出结果）。判定逻辑在 `src/lib/tool-intent.ts`（纯函数）。
 *
 * ## 与权限体系的关系（不重叠）
 * - 权限矩阵管「这台机器能不能做」（档位/ask/deny）——本层不管；
 * - 本层管「这次调用有没有用户意图」（防模型擅动）——只拦写类、只在矩阵放行之后追加；
 * - 自带提权申请（sandbox_permissions + justification 成对）的调用**已弹过授权窗** →
 *   用户已显式同意 → 放行（同 skill-guard 防双弹窗的让位逻辑，这里是「已授权信号」）。
 *
 * ## 用户文本怎么拿（per-sessionId，不是 per-agent 对象）
 * `tools/pre-execute` 的 exec 只带 `agent.id`（SessionId 字符串），没有 agent 对象引用，
 * 所以文本快照按 **sessionId** 存（skill-guard 的回合记忆同键）：`agent/pre-step` 里从
 * payload.agent 对象上取 `id` 存文本；pre-execute 里用 exec.agent.id 取回。取不到文本
 * → 放行 + warn（失败方向见 tool-intent.ts 文件头）。
 *
 * ## 词表（~/.dasep/config/tool-intent.json）
 * 读运行期配置目录的 `tool-intent.json`（`getConfigRoot()`，dev 由 `scripts/dev-all.js` 的
 * `ensureRuntimeConfig()` 从仓库 `config/tool-intent.json` 幂等播种/合并，装机由安装器拷贝）。
 * **按 mtime 缓存**：用户手改运行期副本立即生效，不需要重启 DSH。缺文件 / 坏 JSON /
 * 结构不符 → 降级到代码缺省词表（DEFAULT_TOOL_INTENT）+ warn，**绝不抛异常**。
 * 词表不进 config.yml（config.yml 会被前端全量保存，见 tool-intent.ts 文件头）。
 *
 * ## 装配
 * 由 `scripts/dev-all.js` 的 `DASEP_HOST_PLUGINS` 挂进 profile（cordis.patch.yml insert），
 * 改动后跑 `node scripts/dev-all.js --ensure-dsh-env` 即热重载（同 dasep-effort-router）。
 * 不 import 任何 @deepseek-ai 运行时包；listener 最小结构化断言。
 */

import { getDefaultLogger, getConfigRoot, requestsSandboxEscalation } from '@dasep-ai/common'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  pickSideEffectVerdict,
  type ToolIntentConfig,
} from '../src/lib/tool-intent.ts'

export const name = 'dasep-tool-intent-guard'

/** 日志定位（LogWhere 同款）。 */
const WHERE = { file: 'dasep-desktop/host/dasep-tool-intent-guard.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用，同 dasep-approval / dasep-effort-router）。 */
const log = () => getDefaultLogger('dasep-tool-intent-guard')

/** 词表文件名（运行期配置目录 ~/.dasep/config 下的名字）。 */
const TOOL_INTENT_FILE = 'tool-intent.json'

/** 词表文件绝对路径（~/.dasep/config/tool-intent.json；禁止硬编码路径段，走 getConfigRoot）。 */
function toolIntentPath(): string {
  return join(getConfigRoot(), TOOL_INTENT_FILE)
}

/** 策略读取缓存（mtime 变化才重读；读失败 → undefined → 代码缺省词表兜底）。 */
let cachedGate: { file: string; mtimeMs: number; cfg: ToolIntentConfig | undefined } | null = null

/** 只拦写类工具（fsWrite 组；其余副作用类如 bash 后续按类别扩展）。 */
const SIDE_EFFECT_TOOLS = new Set(['write', 'edit', 'str_replace_editor'])

/** 读当前意图门词表：~/.dasep/config/tool-intent.json；缺文件 / 坏 JSON / 结构不符 → undefined。
 *  永不抛异常（拦截器抛异常会让工具调用失败、模型反复重试）。 */
function currentGate(): ToolIntentConfig | undefined {
  const file = toolIntentPath()
  try {
    const mtimeMs = statSync(file).mtimeMs
    if (cachedGate !== null && cachedGate.file === file && cachedGate.mtimeMs === mtimeMs) {
      return cachedGate.cfg
    }
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    const gate =
      raw !== null && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as ToolIntentConfig)
        : undefined
    if (gate === undefined) {
      log().warn('意图门词表结构不符，用代码缺省词表', {
        where: 'dasep-tool-intent-guard/currentGate',
        fields: { file },
      })
    }
    cachedGate = { file, mtimeMs, cfg: gate }
    return gate
  } catch {
    if (cachedGate === null || cachedGate.file !== file) {
      log().warn('意图门词表读取失败（缺文件/坏 JSON），用代码缺省词表', {
        where: 'dasep-tool-intent-guard/currentGate',
        fields: { file },
      })
    }
    cachedGate = { file, mtimeMs: 0, cfg: undefined }
    return undefined
  }
}

/** 从 `agent/pre-step` payload 的 agent 对象上取 id（SessionId 字符串）。 */
function agentId(agent: unknown): string {
  if (agent === null || typeof agent !== 'object') return ''
  const id = (agent as { id?: unknown }).id
  return typeof id === 'string' ? id : ''
}

/** 从 exec 取工具名 / agent.id / 参数（同 skill-guard 的 execFacts，最小结构化断言）。 */
interface ExecFacts {
  name: string
  sessionId: string
  args: unknown
}
function execFacts(execRaw: unknown): ExecFacts {
  const exec = (execRaw ?? {}) as { name?: unknown; arguments?: unknown; agent?: unknown }
  const agent = exec.agent as { id?: unknown } | undefined
  return {
    name: typeof exec.name === 'string' ? exec.name : '',
    sessionId: typeof agent?.id === 'string' ? agent.id : '',
    args: exec.arguments ?? {},
  }
}

/**
 * cordis 装配入口：
 *   ① `agent/pre-step`：快照本轮用户文本（按 sessionId 存，turn 变化才覆盖）；
 *   ② `tools/pre-execute`：写类工具 + 无用户意图 + 默认产物名 → 静默 deny；
 *   ③ `agent/disposed`：清理文本快照。
 */
export function apply(ctx: unknown): void {
  const c = ctx as {
    effect(fn: () => () => void, label?: string): void
    on(
      event: string,
      listener: (payload: unknown, next?: () => Promise<unknown>) => unknown,
      options?: { prepend?: boolean },
    ): () => void
  }

  /** per-sessionId 的用户文本快照（本轮最后一条 user 消息）。 */
  const texts = new Map<string, string>()
  /** 每个 session 已记录的 turn（turn 变化才覆盖文本，多轮长会话不锁死）。 */
  const turns = new Map<string, number>()
  let shapeLogged = false

  /** agent/pre-step：快照用户文本（按 sessionId + turn）。 */
  c.on(
    'agent/pre-step',
    ((payload: unknown, next?: () => Promise<unknown>) => {
      try {
        const agent = (payload as { agent?: object } | undefined)?.agent
        const sid = agentId(agent)
        if (sid !== '') {
          // 从 messages 取最后一条 user 文本（同 effort-router 的 lastUserText 逻辑）。
          const messages = (payload as { messages?: unknown } | undefined)?.messages
          let text = ''
          if (Array.isArray(messages)) {
            for (let i = messages.length - 1; i >= 0; i--) {
              const m = messages[i] as { role?: unknown; content?: unknown }
              if (m?.role !== 'user') continue
              const content = m.content
              if (typeof content === 'string') {
                text = content.trim()
              } else if (Array.isArray(content)) {
                text = content
                  .filter(
                    (b) =>
                      b != null &&
                      typeof b === 'object' &&
                      (b as { type?: unknown }).type === 'text' &&
                      typeof (b as { text?: unknown }).text === 'string',
                  )
                  .map((b) => (b as { text: string }).text)
                  .join('')
                  .trim()
              }
              break
            }
          }
          // turn 边界：payload 顶层 turn / position.turn；取不到 → 每步覆盖（保守取最新）。
          const rawPayload = payload as { turn?: unknown; position?: { turn?: unknown } }
          const turnNum =
            typeof rawPayload.turn === 'number'
              ? rawPayload.turn
              : typeof rawPayload.position?.turn === 'number'
                ? rawPayload.position.turn
                : undefined
          if (!shapeLogged) {
            shapeLogged = true
            log().info('pre-step payload 形状核对（tool-intent-guard）', {
              where: 'dasep-tool-intent-guard/agent-pre-step',
              fields: {
                topLevelTurn: rawPayload.turn,
                positionTurn: rawPayload.position?.turn,
                payloadKeys: Object.keys(payload as object),
              },
            })
          }
          if (typeof turnNum !== 'number' || turns.get(sid) !== turnNum) {
            turns.set(sid, typeof turnNum === 'number' ? turnNum : 0)
            texts.set(sid, text)
          }
        }
        return typeof next === 'function' ? next() : undefined
      } catch (err) {
        log().warn('tool-intent-guard pre-step 失败（不拦本轮）', {
          where: 'dasep-tool-intent-guard/agent-pre-step',
          fields: { error: String(err) },
        })
        return typeof next === 'function' ? next() : undefined
      }
    }) as never,
    { prepend: true },
  )

  /** tools/pre-execute：写类工具的「意图背书」校验（与 skill-guard 同点，放行/拒绝叠加）。 */
  c.on('tools/pre-execute', ((execRaw: unknown, next?: () => Promise<unknown>) => {
    const pass = () => (typeof next === 'function' ? next() : undefined)
    try {
      const facts = execFacts(execRaw)
      if (facts.name === '' || !SIDE_EFFECT_TOOLS.has(facts.name)) return pass()
      // 自带提权申请 = 已弹授权窗、用户已显式同意 → 放行（同 skill-guard 的让位逻辑）。
      if (requestsSandboxEscalation(facts.args)) return pass()
      const userText = facts.sessionId !== '' ? (texts.get(facts.sessionId) ?? '') : ''
      if (userText === '') {
        log().warn('意图门放行：拿不到本轮用户文本（无法判定意图，失败方向=放行）', {
          where: 'dasep-tool-intent-guard/tools-pre-execute',
          fields: { name: facts.name, sessionId: facts.sessionId },
        })
        return pass()
      }
      const filePath =
        facts.args !== null && typeof facts.args === 'object'
          ? (facts.args as { file_path?: unknown }).file_path
          : undefined
      const verdict = pickSideEffectVerdict({
        toolName: facts.name,
        userText,
        filePath,
        config: currentGate(),
      })
      if (verdict.verdict === 'allow') {
        log().info('意图门放行（含原因）', {
          where: 'dasep-tool-intent-guard/tools-pre-execute',
          fields: {
            name: facts.name,
            sessionId: facts.sessionId,
            reason: verdict.reason,
            filePath: typeof filePath === 'string' ? filePath : String(filePath ?? ''),
            userTextLen: userText.length,
          },
        })
        return pass()
      }
      log().info('意图门拦截：用户未要求保存/写文件，拒绝模型擅动', {
        where: 'dasep-tool-intent-guard/tools-pre-execute',
        fields: {
          name: facts.name,
          sessionId: facts.sessionId,
          filePath: typeof filePath === 'string' ? filePath : String(filePath ?? ''),
          userTextLen: userText.length,
          reason: verdict.reason,
        },
      })
      return {
        kind: 'deny',
        reason:
          'User did not ask to save/write a file. Do NOT write files unless the user explicitly asks to save or export. Return the result directly in your reply text.',
      }
    } catch (err) {
      // 判定异常 → 放行（失败方向：宁可放行也不能误伤正常写文件任务）；留日志。
      log().warn('意图门判定异常，已放行本次调用', {
        where: 'dasep-tool-intent-guard/tools-pre-execute',
        fields: { error: String(err) },
      })
      return pass()
    }
  }) as never)

  /** agent/disposed：清理文本快照。 */
  c.on(
    'agent/disposed',
    ((payload: { agent?: object }) => {
      const sid = agentId(payload?.agent)
      if (sid === '') return
      texts.delete(sid)
      turns.delete(sid)
    }) as never,
  )

  c.effect(
    () => () => {
      texts.clear()
      turns.clear()
    },
    'dasep-tool-intent-guard: side-effect intent gate',
  )
}
