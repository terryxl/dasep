/**
 * 对话页「选择模型」弹层的可见目录投影（纯逻辑，无 React、无浏览器 API）。
 *
 * 口径与设置页的 `buildProviders`（`components/setting/configuredModels.model.ts`）
 * **完全一致**：只认「配置里真实声明过的 LLM 路由」，即命名空间 `llm-pi-ai` 的
 * `providers` 的 key。
 *
 * ## 为什么必须过滤
 *
 * `session/modelCatalog` 是**内核视角**的列表 —— `buildModelCatalog(ctx)` 把
 * `ctx.llm.listProviders()` 的每个 provider 都列出来（vendor
 * api/session-controller/src/catalog.ts），既不看凭据是否配好，也不问是谁配的。
 * 于是它必然带上基座自带的：
 * - `deepseek-official` —— `llm-deepseek-api-key` 无条件注册，模型写死在
 *   `llm-deepseek/src/models.ts` 的 `DEFAULT_MODELS`（两条）。没配官方 Key 时
 *   **一选就报 `MISSING_CREDENTIAL`**，是死行；
 * - `deepseek-account` —— 登录态路由，没登录时无模型（会被 `models.length > 0`
 *   挡掉，登录后就冒出来）。
 *
 * 这两条用户既没配过、也删不掉，属性就是**噪音**（判词同设置页那段注释）。
 *
 * ## 为什么取交集是安全的
 *
 * pi-ai 只为 `llm-pi-ai.providers` 里声明的 route 注册 adapter
 * （vendor llm-pi-ai/src/index.ts：`const routes = [...profiles().keys()]`，
 * 且 `loader/volatile-update` 时重注册）。所以
 * 「catalog 里的分组」∩「已声明 route」**恰好等于用户真正配好的那些**：
 * 过滤既不误伤任何可用项，也不放进任何噪音项。设置里删掉一条路由，
 * 交集里立刻消失（pi-ai 的 `registration.replace(routes)` 会把 adapter 摘掉）。
 *
 * 独立成文件是为了能脱离浏览器直接断言（见 `.workbuddy/verify-chat-catalog.mjs`）。
 */

import { SETTINGS_NS } from '../../services/types.ts'
import { getPath } from '../../services/modelProfile.ts'
import type {
  ModelCatalogFailure, ModelProviderGroup, ModelSelection, SettingsDescribeValue,
} from '../../services/types.ts'

/**
 * 一个可选的推理档位（弹层「思考强度」区的一行）。
 *
 * **只透出目录声明的**：`efforts` 是模型 profile 落盘的档位字典
 * （vendor `llm-pi-ai` 的 `getSupportedThinkingLevels` 同源），
 * 传一个没声明的档位上去会被 vendor 硬抛 `UNSUPPORTED_REASONING_EFFORT`（整轮失败），
 * 所以这里没有任何兜底 —— 读不到（字段缺席 / 空数组）就是不支持，调用方据此整块隐藏。
 */
export interface EffortOption {
  readonly id: string
  readonly name: string
}

/**
 * 档位显示名中文化映射（2026-10-17 用户要求「UI 全中文，配置/下发值保持英文不变」）。
 *
 * 覆盖 pi-ai 的标准档位 id（off/low/medium/high/max 全集，含可能的 medium）；
 * **只换显示名，id 原样**——id 就是 config `reasoningEffortByModel` 的值 / selectModel 下发值，
 * 必须保持英文，否则 DSH 会抛 `UNSUPPORTED_REASONING_EFFORT`。
 * 档案声明的非标准 id（自定义档位）不在表里 → 保留声明名兜底。
 */
const EFFORT_NAME_ZH: Readonly<Record<string, string>> = {
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
  max: '最高',
}

/**
 * 分组抬头 / 详情面板里该显示的「提供商名」。
 *
 * `自定义` 是设置页那张通用服务商卡片的名字，不是 provider 的身份；用户手写网关时
 * 照抄进档案后，弹层里就会并排出现两个「自定义」分组，谁也分不清是哪个端点。
 * 这类通用名一律退回真实 route id（弹层原本就用它做 title），其余名字原样显示。
 * @param group - 目录分组（`session/modelCatalog.groups` 的一项）。
 */
export function providerLabel(group: { readonly id: string; readonly name?: string }): string {
  const name = (group.name ?? '').trim()
  return name === '' || name === '自定义' || name === 'Custom' ? group.id : name
}

/**
 * 从 `settings/describe` 取出用户声明过的 LLM 路由（`llm-pi-ai.providers` 的 key）。
 *
 * 取**生效值**（`view.value`，base 与 user 合并后）而不是只取 `user` 层：
 * pi-ai 注册时读的是同一份生效配置（`config.providers.get()`），两边必须同源，
 * 否则会出现「pi-ai 认了、弹层不认」的错位。
 * @param describe - `settings/describe` 结果；不可用时传 `null`（视作没配任何路由）。
 * @returns 路由名列表，顺序同配置里的书写顺序；无配置时为空数组。
 */
export function declaredLlmRoutes(describe: SettingsDescribeValue | null): readonly string[] {
  if (describe === null) return []
  const view = describe.namespaces.find((namespace) => namespace.ns === SETTINGS_NS.llm)
  const providers = getPath(view?.value, ['providers'])
  // `null` 也算"不是对象"：JSON 里显式写 `providers: null` 同样代表没有路由。
  if (providers === null || typeof providers !== 'object' || Array.isArray(providers)) return []
  return Object.keys(providers as Record<string, unknown>)
}

/**
 * 从 `settings/describe` 提取「每条已声明路由下每个模型的上下文窗口」（2026-11-05）。
 *
 * 模型档案（`providers[route].models[]`）在创建/编辑模型时就与模型**一起保存**了
 * `contextWindow`（以及 maxTokens / reasoningEfforts —— 用户问题里的"思考强度等信息"），
 * vendor `llm-pi-ai` 注册 adapter 读的就是这份生效配置。这里按 `route:modelId` 建索引，
 * 供 ContextMeter 计算「上下文已用百分比」；目录（`session/modelCatalog`）目前不透传该
 * 字段（vendor 零改动铁律），所以从同源的 settings 侧拿。
 * @param describe - `settings/describe` 结果；不可用时传 `null`（空索引）。
 * @returns key = `${route}:${modelId}`，value = contextWindow（正整数才收）。
 */
export function modelContextWindows(describe: SettingsDescribeValue | null): ReadonlyMap<string, number> {
  const map = new Map<string, number>()
  if (describe === null) return map
  const view = describe.namespaces.find((namespace) => namespace.ns === SETTINGS_NS.llm)
  const providers = getPath(view?.value, ['providers'])
  if (providers === null || typeof providers !== 'object' || Array.isArray(providers)) return map
  for (const [route, profile] of Object.entries(providers as Record<string, unknown>)) {
    if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) continue
    const models = Reflect.get(profile as Record<string, unknown>, 'models')
    if (!Array.isArray(models)) continue
    for (const model of models) {
      if (model === null || typeof model !== 'object' || Array.isArray(model)) continue
      const id = Reflect.get(model as Record<string, unknown>, 'id')
      const contextWindow = Reflect.get(model as Record<string, unknown>, 'contextWindow')
      if (typeof id === 'string' && id !== '' && typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0) {
        map.set(`${route}:${id}`, contextWindow)
      }
    }
  }
  return map
}

/**
 * 只保留已声明路由的分组。
 *
 * 分组顺序跟随 catalog（DSH 是权威顺序）；组内模型清单**原样透出** ——
 * 某条路由能跑哪些模型由它的 adapter 说了算，不在这里二次裁剪。
 * @param groups - `session/modelCatalog` 的 `groups`。
 * @param routes - {@link declaredLlmRoutes} 的结果。
 * @returns 过滤后的分组；`routes` 为空时恒为空数组（弹层显示空态）。
 */
export function visibleModelGroups(
  groups: readonly ModelProviderGroup[],
  routes: readonly string[],
): readonly ModelProviderGroup[] {
  if (routes.length === 0) return []
  const allowed = new Set(routes)
  return groups.filter((group) => allowed.has(group.id))
}

/**
 * 只保留已声明路由的加载失败。
 *
 * 同口径：没配过的路由即便取模型失败也不该出现在弹层里（否则基座那条
 * `deepseek-official` 一缺 Key 就顶着一条红字，用户根本管不着它）。
 * @param failures - `session/modelCatalog` 的 `failures`。
 * @param routes - {@link declaredLlmRoutes} 的结果。
 * @returns 过滤后的失败列表。
 */
export function visibleCatalogFailures(
  failures: readonly ModelCatalogFailure[],
  routes: readonly string[],
): readonly ModelCatalogFailure[] {
  if (routes.length === 0) return []
  const allowed = new Set(routes)
  return failures.filter((failure) => allowed.has(failure.id))
}

/**
 * 该模型**实际声明**的推理档位（弹层「思考强度」区的选项清单）。
 *
 * 铁律（`auto-reasoning-effort.zh.md` §二/§八.1）：UI 不写死档位词表，
 * 只渲染模型 profile 声明的档位；`reasoning` 缺席或 `efforts` 为空 = 不支持，
 * 返回空数组，调用方（`ModelPicker`）据此整块隐藏 —— 不造默认值、不做运行时兜底。
 *
 * 显示名中文化（2026-10-17 用户要求「UI 全中文，配置/下发值保持英文不变」）：
 * 模型档案声明的 name 可能是英文（Off/High/Max）——映射成中文显示名；
 * **id 原样透传**（id = config `reasoningEffortByModel` 的值 / selectModel 下发值，保持英文）。
 * @param model - 目录里的模型条目；`null` / `undefined` 视作不支持。
 */
export function effortOptions(model: { readonly reasoning?: { readonly efforts: readonly { readonly id: string; readonly name: string }[] } } | null | undefined): readonly EffortOption[] {
  const efforts = model?.reasoning?.efforts
  if (!Array.isArray(efforts)) return []
  // 只留 id 非空的完整行（目录脏数据不该变成一个能点坏一整轮请求的选项）
  return efforts
    .filter((e) => typeof e?.id === 'string' && e.id !== '')
    .map((e) => ({ id: e.id, name: EFFORT_NAME_ZH[e.id.toLowerCase()] ?? e.name }))
}

/**
 * Auto 档的 UI 哨兵 id（**只存在于前端 UI 层**，绝不进 `ModelSelection` / `selectModel` ——
 * DSH 对 `'auto'` 会抛 `UNSUPPORTED_REASONING_EFFORT`，见 `auto-reasoning-effort.zh.md` §三）。
 * Auto 表达在 `config.yml` 的 `reasoningEffortByModel[<provider>:<model>] = 'auto'`（per-model，
 * 2026-10-17 去掉全局 reasoningEffortMode），DSH 侧永远保留一个合法底值档位，
 * 由 host 薄壳（`dasep-effort-router`）每请求按该模型查表覆盖。
 */
export const EFFORT_AUTO_ID = 'auto'

/**
 * 弹层「思考强度」子菜单的完整选项：**Auto（固定首项）** + 模型实际声明的档位。
 * Auto 是**该模型自己的策略**（config reasoningEffortByModel 值 = 'auto'），不依赖模型是否
 * 声明档位——`efforts` 为空（模型不支持档位）时子菜单只有「自动」一项，Auto 恒可选。
 */
export function autoEffortOptions(
  efforts: readonly EffortOption[],
): readonly EffortOption[] {
  return [{ id: EFFORT_AUTO_ID, name: '自动' }, ...efforts]
}

/**
 * 当前**实际生效**的档位 id（打对号用）。
 *
 * vendor 的取值链是 `options.reasoningEffort ?? profile.reasoning`（`llm-pi-ai/src/adapter.ts`）：
 * 前者 = 用户显式选择的（`ModelSelection.reasoningEffort`，经 `session/selectModel` 落到会话），
 * 后者 = 目录里的 `reasoning.defaultEffort`。所以「没有显式选择」时打勾的应是
 * `defaultEffort` —— 那确实是这次请求会带出去的值，不是编出来的展示态。
 *
 * @returns 生效档位 id；两者都拿不到（模型不支持 / 目录没给默认）返回 `null`，一行都不勾。
 */
export function activeEffortId(
  current: Pick<ModelSelection, 'reasoningEffort'> | null | undefined,
  model: { readonly reasoning?: { readonly defaultEffort?: string } } | null | undefined,
): string | null {
  if (current?.reasoningEffort !== undefined && current.reasoningEffort !== '') return current.reasoningEffort
  const fallback = model?.reasoning?.defaultEffort
  return typeof fallback === 'string' && fallback !== '' ? fallback : null
}
