/**
 * modelProfile —— **DSH 原生「设置 → 模型」页存储逻辑的逐条移植**（纯函数，无浏览器 API）。
 *
 * 为什么单独一个文件：DASEP 的模型配置页要求与 DeepSeek Harness 原生页**同一套存储语义**
 * —— 同一批 RPC、同一套路径、同一套凭证引用规则。把这份规则收在一处，既让它能脱离浏览器
 * 直接跑断言（见 `.workbuddy/verify-model-profile.mjs`），也避免散在组件里各写一份。
 *
 * 逐条对照（vendor/deepseek-harness/packages/client/ui-settings-models/src/client/）：
 *  - {@link deriveKeyRef}          ← `store.ts` 的同名函数（`<ROUTE>_API_KEY`）
 *  - {@link ROUTE_PATTERN}         ← `CustomProviderCard.tsx` 的 `ROUTE_PATTERN`
 *  - {@link apiKeyFailure}         ← `apiKey.ts` 的同名函数（可打印 ASCII、去首尾空白、
 *                                    拒 `NAME=value` 形与带引号形）
 *  - {@link pathOps}               ← `ProviderEditor.tsx` 的同名函数（只对**看得见的字段**
 *                                    发 ops：变了就 `set`、原本有而现在没有才 `unset`）
 *  - {@link managedCredentialRef}  ← `ModelsSection.tsx` 的 `targetOf`（只删「本页自己派生
 *                                    的那个引用」的凭据，用户自定义引用名不动）
 *  - {@link profilePath}           ← 可配置目录给的 `settingsPath`（`['providers', <route>]`）
 *
 * 一句话说清写入语义（决定了为什么要用 `settings/mutate`）：
 * 档案按**路径**逐字段写，而不是把整段配置从一份「部分可见」的视图重建出来。原生页的注释写
 * 得很直白 —— "Profile edits land as minimal `settings.mutate` path ops against the stored
 * section — the card names only the fields it can see instead of rebuilding the whole subtree
 * from a partial descriptor."
 */

import type { CredentialInfo, SettingsPathOpView, SettingsJsonValue } from './types.ts'
import { getDefaultLogger, sanitizeValue } from '@dasep-ai/common'

const log = getDefaultLogger('dasep-ui.model-profile')

/** LLM 的 settings 命名空间（原生页 `NS` 常量）。 */
export const LLM_PI_AI_NS = 'llm-pi-ai'

/** 一条 route 在 `llm-pi-ai` 里的档案路径（原生页 `settingsPath` 同形）。 */
export function profilePath(route: string): string[] {
  return ['providers', route]
}

/**
 * route id 的合法形式（移植自 `CustomProviderCard.tsx`）。
 *
 * 首字母必须是小写字母：`deriveKeyRef` 会把它大写化并替换非字母数字，而凭证引用名是
 * POSIX shell 标识符、不能以数字开头 —— 数字开头的 id 能过前两道检查，最后在凭证那一关
 * 报一个用户看不懂的正则错。
 */
export const ROUTE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/**
 * catalog 里没有的 route 必须自报的线协议。
 *
 * DSH 的原生创建卡片让用户从 schema 的协议联合里选（`protocolChoices`）；我们这边
 * 「添加自定义模型」面向的都是 OpenAI 兼容网关（智谱 / 通义 / 硅基流动 / 火山方舟 / Ollama /
 * LM Studio / vLLM），统一按 OpenAI chat-completions 协议写。catalog 路由不写这个字段。
 */
export const DEFAULT_PROTOCOL = 'openai-completions'

/**
 * 由 route 派生约定俗成的凭证引用名（移植自 `store.ts` 的 `deriveKeyRef`）。
 *
 * 原生页从不问用户「环境变量叫什么」，用户填的 Key 就存在这个派生引用下、并把引用名记进
 * 档案的 `apiKeyEnv` 字段。
 * @param provider - route id（如 `anthropic`、`minimax-cn`）。
 * @returns 派生引用名（如 `MINIMAX_CN_API_KEY`）。
 */
export function deriveKeyRef(provider: string): string {
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

/**
 * Embedding / Rerank 的凭证引用名 —— 派生规则与 {@link deriveKeyRef} 相同，只是词干换成
 * `dasep-<kind>-<provider>`。
 *
 * 为什么不直接用 `<PROVIDER>_API_KEY`：DSH 没有 embedding/rerank 模型面，`dasep-models`
 * 是我们自建命名空间、没有原生约定可对齐；而同一家厂商（如 `zhipu`）可能同时被配成 LLM 路由
 * 与 embedding 供应商，共用引用名会互相覆盖 Key。加上 `dasep-` 前缀还有一个好处：
 * **能否归本页管理可以只看前缀**（{@link isDasepManagedRef}），不必回推词干。
 * @param kind - `embedding` / `rerank`。
 * @param provider - 供应商的稳定 id（如 `zhipu`，不是展示名）。
 * @returns 如 `DASEP_EMBEDDING_ZHIPU_API_KEY`。
 */
export function deriveDasepKeyRef(kind: 'embedding' | 'rerank', provider: string): string {
  return deriveKeyRef(`dasep-${kind}-${provider}`)
}

/** 是否本页为 Embedding / Rerank 管理的凭证引用（见 {@link deriveDasepKeyRef}）。 */
export function isDasepManagedRef(ref: string | undefined): boolean {
  return typeof ref === 'string' && /^DASEP_(?:EMBEDDING|RERANK)_[A-Z0-9_]+_API_KEY$/.test(ref)
}

/** 可打印 ASCII（不含空格）—— `apiKey.ts` 的字符集规则。 */
const LEGAL_API_KEY = /^[\x21-\x7E]+$/
/**
 * 形如 `NAME=value` 的环境变量行。两条收窄规则让真 Key 不会撞上来：名字必须全大写（于是
 * `sk-` 形在连字符处就断了），且 `=` 后面不能紧跟另一个 `=`（于是全大写 Key 的 base64 padding
 * `ABCD==` 不会被误判成赋值）。
 */
const ENV_LINE = /^[A-Z][A-Z0-9_]*=[^=]/

/** Key 输入框的字段级失败原因（文案键与原生页一致）。 */
export type ApiKeyFailureKey = 'keyBlank' | 'keyIllegalCharacters'

/** 是否被一对匹配的引号包起来。 */
function isQuoted(value: string): boolean {
  const first = value[0]
  if (first !== '"' && first !== "'" && first !== '`') return false
  return value.length > 1 && value.endsWith(first)
}

/**
 * 判断 Key 输入框的当前值（移植自 `apiKey.ts` 的 `apiKeyFailure`）。
 *
 * **空输入不是失败**：每张卡片打开时都是空的，即使已有 Key 存着 —— 此时「空」表示保留原值。
 * 只由空白组成的输入算失败而不是空，免得用户敲进去的东西被静默丢掉。
 * @param draft - 输入框当前值（未 trim）。
 * @returns 字段级失败的原因，或 `undefined` 表示可以提交。
 */
export function apiKeyFailure(draft: string): ApiKeyFailureKey | undefined {
  if (draft.length === 0) return undefined
  const value = draft.trim()
  let reason: ApiKeyFailureKey | undefined
  if (value.length === 0) reason = 'keyBlank'
  else if (ENV_LINE.test(value) || isQuoted(value) || !LEGAL_API_KEY.test(value)) reason = 'keyIllegalCharacters'
  if (reason) {
    log.debug('API Key 输入框校验失败', {
      op: 'validate',
      where: 'services/modelProfile.ts#apiKeyFailure',
      fields: { reason, draft: sanitizeValue(draft) },
    })
  }
  return reason
}

/** 取 JSON 子树（等价于原生页 `schema.getPath`，只按对象/数组走，不做 schema 校验）。 */
export function getPath(source: unknown, path: readonly string[]): unknown {
  let node: unknown = source
  for (const key of path) {
    if (node === null || typeof node !== 'object') return undefined
    node = (node as Record<string, unknown>)[key]
  }
  return node
}

/** 该路径在给定层里是否存在（等价于原生页 `schema.hasPath`）。 */
export function hasPath(source: unknown, path: readonly string[]): boolean {
  if (path.length === 0) return source !== undefined
  const parent = getPath(source, path.slice(0, -1))
  if (parent === null || typeof parent !== 'object') return false
  const last = path[path.length - 1]
  // 用 hasOwnProperty.call 而不是 Object.hasOwn：dasep-desktop 的 lib 目标是 ES2021。
  return Object.prototype.hasOwnProperty.call(parent, last)
}

/** 非空字符串，否则 `undefined`（对应原生页的 `stringAt`）。 */
export function stringAt(source: unknown, path: readonly string[]): string | undefined {
  const value = getPath(source, path)
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

/** 把值规约成普通对象（数组 / null / 非对象一律 → `{}`）。 */
export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {}
}

/**
 * 把 `before` 变成 `after` 所需的最小 path ops（移植自 `ProviderEditor.tsx` 的 `pathOps`）。
 *
 * 只命名**卡片看得见**的键：两侧都缺的字段不产生 op —— 这正是编辑走路径寻址、而不是从一份
 * 部分可见的描述重建整段的原因（重建会把卡片外的字段删掉）。
 * @param base - 被编辑子树在命名空间内的路径（如 `['providers','deepseek']`）。
 * @param before - 装载时的子树（用户层），或 `undefined` 表示新建。
 * @param after - 编辑后的子树。
 * @returns 有序的 set/unset ops；无变化时为空数组。
 */
export function pathOps(
  base: readonly string[],
  before: unknown,
  after: Record<string, unknown>,
): SettingsPathOpView[] {
  const previous = asRecord(before)
  const ops: SettingsPathOpView[] = []
  for (const [key, value] of Object.entries(after)) {
    if (JSON.stringify(previous[key]) === JSON.stringify(value)) continue
    ops.push({ op: 'set', path: [...base, key], value: value as SettingsJsonValue })
  }
  for (const key of Object.keys(previous)) {
    if (!(key in after)) ops.push({ op: 'unset', path: [...base, key] })
  }
  log.debug('生成模型档案 path ops', {
    op: 'mutate',
    where: 'services/modelProfile.ts#pathOps',
    fields: {
      base,
      setCount: ops.filter((o) => o.op === 'set').length,
      unsetCount: ops.filter((o) => o.op === 'unset').length,
      paths: sanitizeValue(ops.map((o) => o.path)),
    },
  })
  return ops
}

/**
 * 本页该不该连带删掉这条路由的凭据（移植自 `ModelsSection.tsx` 的 `targetOf`）。
 *
 * 原生页只删「本页自己派生的那个引用」（档案里 `apiKeyEnv` 恰好等于 `<ROUTE>_API_KEY`，且该
 * 引用已配置、可写）。档案指向别的引用名（例如企业下发的 `DASEP_CLOUD_LLM_*`）时不动凭据 ——
 * 那不是本页建的，也不该由本页删。
 * @param apiKeyEnv - 档案（生效值）里记的引用名。
 * @param route - route id。
 * @param credential - 该引用的凭证状态（未查到时传 `undefined`）。
 * @returns 可安全删除的引用名，或 `undefined` 表示不该动凭据。
 */
export function managedCredentialRef(
  apiKeyEnv: string | undefined,
  route: string,
  credential: CredentialInfo | undefined,
): string | undefined {
  const managed = deriveKeyRef(route)
  const ref = apiKeyEnv === managed && credential?.configured === true && credential.writable
    ? managed
    : undefined
  log.debug('判断本页是否接管删除凭据', {
    op: 'delete-credential',
    where: 'services/modelProfile.ts#managedCredentialRef',
    fields: { route, apiKeyEnv, willDelete: ref !== undefined },
  })
  return ref
}

/** 已知错误码 → 用户可读描述（message 缺失/不可读时的兜底语义）。 */
const MODEL_ERROR_CODE_ZH: Readonly<Record<string, string>> = Object.freeze({
  RATE_LIMIT: '模型限流，请稍后重试或更换模型',
  SERVER: '模型服务端错误，请稍后重试',
  TIMEOUT: '连接模型超时，请重试',
  TRANSPORT: '与模型的连接中断，请重试',
  AUTH: '模型认证失败，请检查 API Key',
  UNAUTHORIZED: '模型认证失败，请检查 API Key',
  INVALID_REQUEST: '模型请求参数有误，请检查模型配置',
  MODEL_NOT_FOUND: '模型不存在或不可用，请更换模型',
  EMPTY_RESPONSE: '模型返回了空回复，请重试',
})

/** 模型调用类错误的通用兜底文案（无法解析出任何明确原因时使用）。 */
export const MODEL_ERROR_FALLBACK = '模型请求失败，请稍后重试；若持续出现请更换模型或检查网络'

/**
 * 从一条原始错误文本里提取「内嵌 JSON 的 message 字段」和状态码前缀。
 * DSH/供应商的 message 常是 `'429: {"code":"1305","message":"该模型当前访问量过大…"}'`
 * 形态 —— 直接上屏就是一坨 JSON（用户实报）。这里剥掉 `NNN: ` 前缀、解析出 JSON 里的
 * 人类可读 message；解析不出就返回剥前缀后的原文。
 * @returns `{ desc, status }`：desc 为剥离后的候选描述（可能仍不可读），status 为状态码或 null。
 */
function extractModelErrorMessage(s: string): { desc: string; status: string | null } {
  let rest = s.trim()
  const m = /^(?:error\s*[:：]\s*)?(\d{3})\s*(?:[:：]\s*|\s+)/i.exec(rest)
  const status = m ? (m[1] ?? null) : null
  if (m) rest = rest.slice(m[0].length).trim()
  // 内嵌 JSON：取第一个 { 到最后一个 }，parse 成功且有非空 string message（顶层或
  // OpenAI 风格的 error.message 嵌套）→ 用它。
  const l = rest.indexOf('{')
  const r = rest.lastIndexOf('}')
  if (l >= 0 && r > l) {
    try {
      const obj = JSON.parse(rest.slice(l, r + 1)) as Record<string, unknown>
      const inner =
        typeof obj?.message === 'string' && obj.message.trim() !== ''
          ? obj.message
          : (() => {
              const e = obj?.error
              if (e && typeof e === 'object' && !Array.isArray(e)) {
                const em = (e as Record<string, unknown>).message
                if (typeof em === 'string' && em.trim() !== '') return em
              }
              return null
            })()
      if (inner) return { desc: inner.trim(), status }
    } catch {
      /* 不是合法 JSON → 走原文 */
    }
  }
  return { desc: rest, status }
}

/**
 * 模型调用链错误的**统一用户可读描述**（2026-11-05）：
 * - 明确的错误（内嵌 JSON message / 已知错误模式 / 已知错误码）→ 直接返回错误描述；
 * - 不明确的 → 返回通用错误信息（`MODEL_ERROR_FALLBACK` 或调用方指定）。
 * 绝不把原始 JSON / 英文诊断直接上屏。供聊天 turn 错误、限流终态、投影 endMessage 共用。
 * @param raw - 原始 message（Error / 字符串 / 任意值）。
 * @param code - 事件里的错误码（如 RATE_LIMIT），message 不可读时按码给语义。
 * @param fallback - 兜底文案；省略用 `MODEL_ERROR_FALLBACK`。
 */
export function describeModelError(raw: unknown, code?: string | null, fallback?: string): string {
  const s = raw instanceof Error ? raw.message : String(raw ?? '')
  const { desc, status } = extractModelErrorMessage(s)
  const t = desc.toLowerCase()
  // 1) 内嵌 JSON / 原文剥前缀后已是可读描述：中文供应商文案不含下方英文关键词 → 原样透出；
  //    英文诊断则按已知模式归一（下方规则），归一不了且原文非空也视为明确描述透出。
  //    注意顺序：限流/欠费类先判（命中 429/1305 等词），避免被泛化规则抢先。
  let result: string
  if (desc === '') {
    result =
      (code != null && MODEL_ERROR_CODE_ZH[code]) ||
      (status != null ? `模型请求失败（HTTP ${status}）` : '') ||
      (fallback ?? MODEL_ERROR_FALLBACK)
  } else if (t.includes('429') || t.includes('rate limit') || t.includes('访问量过大') || t.includes('频率')) {
    // 描述本身已可读（如「该模型当前访问量过大，请您稍后再试」）→ 直接用；纯英文才归一。
    result = /[\u4e00-\u9fff]/.test(desc) ? desc : '模型限流，请稍后重试或更换模型'
  } else if (
    t.includes('unsupported_reasoning_effort') ||
    t.includes('does not support reasoning effort')
  )
    result = '当前模型不支持所选推理强度（reasoning effort），请换一个强度或改用其他模型'
  else if (t.includes('401') || t.includes('unauthorized') || t.includes('invalid api key') || t.includes('authentication'))
    result = 'API Key 无效或未配置，请检查后重试'
  else if (t.includes('404') || t.includes('not found'))
    result = /[\u4e00-\u9fff]/.test(desc) ? desc : '接口地址不存在（404），请检查 Base URL'
  else if (t.includes('insufficient') || t.includes('quota') || t.includes('balance') || t.includes('欠费') || t.includes('余额'))
    result = '模型账户额度不足或已欠费，请充值后重试'
  else if (t.includes('503') || t.includes('502') || t.includes('service unavailable') || t.includes('bad gateway') || t.includes('internal server error') || t.includes('server error'))
    result = '模型服务端暂时不可用，请稍后重试'
  else if (t.includes('timeout') || t.includes('timed out') || t.includes('econnrefused') || t.includes('enotfound') || t.includes('fetch failed') || t.includes('network') || t.includes('connection'))
    result = '无法连接到模型服务，请检查网络后重试'
  else if (t.includes('cors')) result = '接口存在跨域限制，请检查服务地址'
  // 2) 剩余文本若非空且含中文（供应商原生描述）→ 视为明确描述；纯英文残句归为不明确。
  else if (/[\u4e00-\u9fff]/.test(desc)) result = desc
  else if (desc.length > 0 && desc.length <= 120 && !/[{}<>]/.test(desc)) result = desc
  // 3) 全部解析失败 → code 语义 / 通用兜底。
  else result = (code != null && MODEL_ERROR_CODE_ZH[code]) || (fallback ?? MODEL_ERROR_FALLBACK)
  log.debug('模型错误映射为用户可读描述', {
    op: 'describe-model-error',
    where: 'services/modelProfile.ts#describeModelError',
    fields: { code: code ?? null, raw: sanitizeValue(s), result },
  })
  return result
}

/**
 * 把宿主的模型探测错误（多为英文诊断）映射为一条稳定的中文文案，
 * 避免把原始英文错误直接展示给用户。匹配不到已知模式时也给标准中文兜底。
 * @param raw - 抛出的 Error / 宿主返回的 message / 任意值。
 */
export function friendlyModelError(raw: unknown): string {
  // 探测（连接测试）语境的兜底强调「地址/Key」，与调用链语境的通用兜底分开。
  return describeModelError(raw, null, '连接失败，请检查接口地址与 API Key 后重试')
}
