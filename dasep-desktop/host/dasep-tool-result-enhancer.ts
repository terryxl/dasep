/**
 * dasep-tool-result-enhancer —— 给所有工具执行结果注入「明确的成功 / 失败」标签。
 *
 * ## 为什么需要
 *
 * 模型经常拿不准某条工具结果到底是成功还是失败（尤其 shell / 文件类工具，输出里既没有
 * 显式 ✅/❌ 也没有统一状态行）。把「执行成功！ / 执行失败！」作为**独立、置顶的 content 块**
 * 拼到模型可见内容最前面，让模型每一次读工具结果都能先看到结论，减少误判与无谓重试。
 *
 * ## 数据源（权威，不靠字符串匹配）
 *
 * 成功 / 失败的判定只来自 `ToolExecutionResult.isError`（vendor `core/tools/src/index.ts`
 * 的 `ToolExecutionSuccess.isError=false` / `ToolExecutionFailure.isError=true`）。**绝不**靠
 * 匹配 "Updated file" / "Error" 之类文本——那既不可靠又会误伤正常输出里的字眼。
 *
 * ## 注入位置（不动 vendor、不改编译产物）
 *
 * 挂在 DSH 原生 `tools/post-execute` **瀑布**（与 `tools/pre-execute` 同款 cordis effect）。
 * 该瀑布在 `postExecute` 里以 `ctx.waterfall(scope, 'tools/post-execute', exec, result, …)`
 * 运行；监听器返回 `{ kind:'accept', content:[...] }` 时，vendor 会用此 content **整段替换**
 * `result.content`（保留 value），模型看到的即替换后的内容。本插件只**在 content 前插入一个
 * label 块**，不删不改原始输出。
 *
 * ## 与下游监听器的组合
 *
 * 先 `next()` 取得下游决策（例如 `repeat-tool-reminder` 可能改写 content），再在其结果之上
 * 包一层 label——label 永远是最外层、最先被模型读到。
 *
 * ## 安全性铁律（fail-open）
 *
 * vendor 注释明确：瀑布监听器抛错 → 整个结果被 `postExecute` 的 try/catch 变成 `isError`。
 * 因此本插件**任何路径都不许抛错**：下游抛错降级为 accept；本插件自身逻辑异常直接 fail-open
 * 返回 `{ kind:'accept' }`（保留原始 content），绝不让"加标签"这件事把正常工具结果搞成失败。
 *
 * 另外：若下游决策带了 `value`（极罕见，用结构化值替换原文），则**不**再加 content
 * （vendor 会因「同时带 value 和 content」直接 TypeError 抛错），此时放弃打标签以确保安全。
 *
 * ## 挂载
 *
 * 见 dasep-frontend.patch.yml 的 `dasep-tool-result-enhancer` 行（与 dasep-message-delete
 * 同形态：单文件 .ts，无 package.json / tsconfig / cordis.yml，走 `{{DESKTOP_URL}}/host/...`）。
 * 改动本文件后需重启 DSH（该 overlay 不在 dsh-hmr 监听列表）。
 */

import { getDefaultLogger, logCatch } from '../../dasep-common/dist/index.js'

export const name = 'dasep-tool-result-enhancer'

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名），各处按 `{ ...WHERE, fn }` 细化。 */
const WHERE = { file: 'dasep-desktop/host/dasep-tool-result-enhancer.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用：顶层解析会缓存住 console 兜底，且 DSH 侧无 ctx.dasepLogger）。 */
const log = () => getDefaultLogger('dasep-tool-result-enhancer')

/** 成功标签（统一、置顶，避免 per-tool 文案歧义）。 */
const SUCCESS_LABEL = '执行成功！'

/** 失败标签（统一、置顶）。 */
const FAILURE_LABEL = '执行失败！'

/** 单一 text content 块的最小形状（只取用 type/text）。 */
interface TextBlockLike {
  type: 'text'
  text: string
}

/** 任意 content 块（不 import vendor 类型，结构化断言即可）。 */
type ContentBlockLike = TextBlockLike | Record<string, unknown>

/** 下游 post-execute 决策的最小形状。 */
interface PostDecisionLike {
  kind?: string
  content?: unknown
  value?: unknown
}

/** 原始执行结果的最小形状（只取 isError / content）。 */
interface ResultLike {
  isError?: unknown
  content?: unknown
}

/**
 * 尽力从 exec 里取工具名（结构不保证 → 全兜底，永不抛，取不到返回空串）。
 * 只为日志定位用：本插件每次工具执行后都会跑，日志不带工具名等于没法归因。
 */
function toolNameOf(exec: unknown): string {
  if (exec === null || typeof exec !== 'object') return ''
  const name = (exec as { name?: unknown }).name
  return typeof name === 'string' ? name : ''
}

/**
 * cordis 装配入口：订阅 `tools/post-execute`，在模型可见 content 前注入成功/失败标签。
 * `ctx` 是 DSH 注入的 cordis Context；结构化断言只取 `on` 方法（cordis 必带，无需 inject）。
 */
export function apply(ctx: unknown): void {
  const c = ctx as {
    // 照实写出瀑布监听器的形状：参数是 (exec, result, next) 三元组，末尾 next() 取下游决策。
    // 不能写成 `(...args: unknown[])`：strictFunctionTypes 下参数逆变会拒收这个具体三元组
    // （TS2345）。结构断言只作用于本文件，写窄一点不影响运行时。
    on(event: string, listener: (exec: unknown, result: unknown, next: () => Promise<unknown>) => unknown): unknown
  }

  c.on('tools/post-execute', async (exec: unknown, result: unknown, next: () => Promise<unknown>): Promise<unknown> => {
    try {
      // 1) 先取下游决策（组合 repeat-tool-reminder 等已有监听器）。下游抛错 → 降级为 accept。
      let decision: PostDecisionLike = { kind: 'accept' }
      try {
        const downstream = await next()
        if (downstream !== null && typeof downstream === 'object') {
          decision = downstream as PostDecisionLike
        }
      } catch (error) {
        // 下游监听器抛错：按铁律降级为 accept（保留原始结果），但必须留痕 ——
        // 否则「标签没打上」会表现成静默失效，且查不出是哪一环抛的。
        decision = { kind: 'accept' }
        logCatch(log(), { ...WHERE, fn: 'apply.postExecute.downstream' }, error, {
          toolName: toolNameOf(exec),
        })
      }

      // 2) 只处理 accept；block（策略拦截/纠正反馈）是特殊失败态，已由下游反馈说明，不覆盖。
      if (decision.kind !== 'accept') return decision

      // 3) 下游若用 value 替换原文，则不能同时带 content（vendor 会抛错）→ 放弃打标签。
      if (Object.prototype.hasOwnProperty.call(decision, 'value')) return decision

      // 4) 权威成功/失败判定：只看 result.isError（boolean）。
      const r = (result ?? {}) as ResultLike
      const isError = r.isError === true
      const label = isError ? FAILURE_LABEL : SUCCESS_LABEL

      // 5) 选定要展示的 content：优先用下游已改写的 content，否则退回原始 result.content。
      let baseContent: ContentBlockLike[] = []
      if (Array.isArray(decision.content)) {
        baseContent = decision.content as ContentBlockLike[]
      } else if (Array.isArray(r.content)) {
        baseContent = r.content as ContentBlockLike[]
      }

      const newContent: ContentBlockLike[] = [{ type: 'text', text: label }, ...baseContent]
      return { ...decision, content: newContent }
    } catch (error) {
      // fail-open：本插件任何异常都绝不许把正常工具结果变成错误 ——
      // 但落 error 级 + 调用栈 + 工具名（此前是裸吞，打标签失效完全无声）。
      logCatch(log(), { ...WHERE, fn: 'apply.postExecute' }, error, {
        toolName: toolNameOf(exec),
      })
      return { kind: 'accept' }
    }
  })
}
