/**
 * dasep-skill-guard —— 只读档工具拦截的 **DSH 进程侧**装配（cordis 插件）。
 *
 * ## 为什么单独有这个文件（而不是只靠 dasep.patch.yml 里的 dasep-skill-guard）
 *
 * 只读拦截靠 DSH 原生 `tools/pre-execute` **瀑布**——它由 agent 循环在 **DSH 进程**
 * （`pnpm dsh`，即 dasep-dsh）里发射，`{ kind: 'deny' }` 返回值也**只有瀑布语义**才生效。
 * 而 `dasep.patch.yml` 里的插件挂在 **dasep-host**（`host/bin/start-host.ts` 的
 * MiniContext）——那是另一个进程：既没有 agent 循环、也没有 waterfall（MiniContext 只有
 * `emit`，且**直接丢弃监听器返回值**）。所以挂在 dasep-host 的 skill-guard 永远拦不到
 * agent 在 dasep-dsh 里执行的写操作（2026-10 只读仍写成功排查的根因）。
 *
 * 本文件把**同一套只读判定**（复用 dasep-skill-guard 的实现，见 `installSkillGuard`）
 * 装进 **DSH 进程**，与下列四者同进程：
 *   - agent 循环 / `tools/pre-execute` 瀑布发射点（DSH 内核 core/tools）；
 *   - `sandbox-mode-store` 的写入方 `dasep-tools`（`dasep/sandbox/setMode` RPC 的 handler）；
 *   - `dasep-prompt`（系统提示里注入运行时上下文档位、按 `getSandboxMode()` 动态生成）；
 *   - `dasep-approval` answerer + `approval-store`（回合级授权记忆 must 与拦截器同实例）。
 * 同进程 ⇒ 同 `dasep-common` 模块实例 ⇒ 档位「一处写入（UI 切档）、拦截处即读到」，
 * 授权「一处写入（用户点允许）、拦截处即放行」。
 *
 * ## 加载方式
 *
 * 由 profile `cordis.patch.yml` 的 insert 块挂载（见 `scripts/dev-all.js` 的
 * `DASEP_HOST_PLUGINS`）。改动本文件后经 `node scripts/dev-all.js --ensure-dsh-env`
 * 重写 profile patch，DSH 的 `@deepseek-ai/dsh-hmr` 监听 profile patch 即热重载 ——
 * 与 `dasep-prompt` / `dasep-models` 同款（**不要**搬进 dasep-frontend.patch.yml：那个
 * overlay 不在 dsh-hmr 监听列表里，改它必须重启进程）。
 *
 * ## 依赖口径
 *
 * skill-guard 走**包名**（`@dasep-plugins/dasep-skill-guard`，node_modules 软链解析到插件 dist 产物）；
 * `dasep-common` 走**包名**（`dasep-desktop` 直接依赖，`exports` → `dist`，
 * 由 `node_modules` 软链解析）—— 都不留相对产物路径假设。
 */
import { installSkillGuard, installLoopBreaker, installToolHiding, installTurnGrants } from '@dasep-plugins/skill-guard'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { getApprovalTaskStore } from './dasep-approval-store.ts'
import { buildGateSnapshot, setCloudLinked } from './asset-auth-store.ts'

export const name = 'dasep-skill-guard'

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名），各处按 `{ ...WHERE, fn }` 细化。 */
const WHERE = { file: 'dasep-desktop/host/dasep-skill-guard.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用：顶层解析会缓存住 console 兜底，且 DSH 侧无 ctx.dasepLogger）。 */
const log = () => getDefaultLogger('dasep-skill-guard')

/**
 * ⚠️ **刻意不写 `export const inject = ['tools']`**：那样会让整个插件等 `tools` 就绪才激活——
 * 万一该作用域拿不到 `tools`，连 `tools/pre-execute` 的硬拒（`guards.ts`）都一起失效。
 * 这里改成 `installSkillGuard` **无条件先装**，只有 `hide` 执行段（`tool-hiding.ts`）需要 `tools`
 * （`ctx.tools.schemas(agent)` 拿真实工具名）→ 按「当场试 → 等就绪 → 最后降级」三级处理。
 */
function mountToolHiding(ctx: unknown): void {
  const c = ctx as {
    inject?: (deps: string[], cb: (scoped: unknown) => void) => void
  }
  // ⚠️ 不能读 `c.tools` 做「是否已就绪」探测：cordis 的 ctx 是 Proxy，未 `inject` 时读取
  // `ctx.tools` 会直接抛 `cannot get property "tools" without inject`（本错误历史来源——每次
  // 启动都在这里抛，导致 hide 隐藏段永远装不上、退化成 guards 的硬拒）。
  // 改用 `c.inject`（cordis 必带的 ctx 方法，读取不会抛）等 `tools` 就绪后，由 cb 拿到的
  // `scoped`（已带 tools）挂载隐藏段——installToolHiding 内 `c.tools` 此时可读、不再抛。
  if (typeof c.inject === 'function') {
    // 服务晚就绪（patch insert 早于 base bundle）：等它就绪再挂隐藏段；此处不影响硬拒。
    c.inject(['tools'], (scoped) => installToolHiding(scoped))
    return
  }
  // 兜底（理论上 cordis ctx 必带 inject）：直接装，installToolHiding 内部会因 tools 缺失
  // warn 降级（hide → deny 兜底）；guards 的硬拒已先行装好，安全。吸收其潜在抛错。
  try {
    installToolHiding(ctx)
  } catch (error) {
    // hide 装不上只是退化成 guards 的硬拒（安全侧），但**不能无声**：
    // 裸吞异常会让「工具没被隐藏、只能靠硬拒兜底」这件事在日志里查不到。
    logCatch(log(), { ...WHERE, fn: 'mountToolHiding.fallback' }, error, {
      reason: '兜底路径（ctx.inject 不可用）下直接装 hide 段失败，已回落 guards 硬拒',
    })
  }
}

/**
 * cordis 装配入口：四条强制手段同进程装配——
 *   ① `tools/pre-execute` 瀑布（allow / ask / deny 的单次调用决策，见 guards.ts）；
 *   ② `agent/pre-step` + `agent/disposed`（循环护栏：回合边界重置 + 会话清理，见 loop-breaker.ts）；
 *   ③ `agent/created` + 档位订阅（`hide` 的真隐藏，见 tool-hiding.ts）；
 *   ④ `agent/pre-step` + `agent/disposed`（回合边界 → 回合级授权记忆的重置，见 turn-grants.ts）。
 * ① 内部（guards.ts）已内联调用 `checkLoop` 做周期检测与单回合硬顶，但**回合边界的记录
 * 与清理只由 loop-breaker 段负责**——此前装配漏掉了它，导致 `latestTurn` 恒为空、
 * `turn !== st.turn` 永不触发：计数变成**会话级累计**（50 次硬顶过早触发）、周期检测
 * 跨回合误判、`states` Map 随会话无界增长。2026-10-16 补装：`installLoopBreaker` 与 ③ ④
 * 同进程、复用同一实现，不碰云端仓库代码。
 * ②③④ 都按 `config/permission-matrix.json` 的当前档策略工作；`hide` 失败时回落 ① 的硬拒。
 * ① 与 ④ 必须同进程：它们共享 `approval-store`（回合记忆）这个模块单例。
 * `ctx` 是 DSH 注入的 cordis Context，结构化断言仅取用到的面。
 */
/**
 * 资产授权快照读取（本期 mock）。
 *
 * ⚠️ 故意不跟着「已连云」自动激活：用户平时就是已登录会话（cloud-link=connected），
 * 但那不等于「企业审核态已配置」。如果一见 connected 就开 mock 白名单，会把用户真实
 * 会话里的正常 skill/connector 全 fail-closed 拦掉（/mytest 之类不在 mock 白名单 → 卡死）。
 *
 * 所以 mock 闸门**只在显式开关下才开**：env `DASEP_ASSET_AUTH_MOCK=1`。
 * 设了开关即视为「主动进入 mock 审核态」，直接返回白名单，不再叠 cloud-link 新鲜度判断
 * （本地测试时根本没连云，叠那道检查会让闸门永远不激活）。
 * 云接通后：把这里换成读 asset-auth.json 公告板（真白名单），env 开关撤除。
 */
/**
 * 业务审批门的数据源（**默认开启**，不再是"要设 env 才开"）。
 *
 * 之前的实现：`DASEP_ASSET_AUTH_MOCK !== '1'` 就返回 null —— 于是默认全关，
 * 删除/修改永远走不到审批（日志里的 `env=DASEP_ASSET_AUTH_MOCK=undefined → 闸门关闭`）。
 *
 * 现在：**代码默认开闸**，快照由本地已部署的 forge 清单 + 本地资产仓构建（见 `buildGateSnapshot`）。
 * 保留一个**显式关闭**开关 `DASEP_ASSET_AUTH_MOCK=0`，只用于排障（想看"没有任何业务门"的行为时）。
 * 用户口径：不直接改配置文件，改的是代码里的默认值。
 */
function fetchAssetAuthSnapshot(): ReturnType<typeof buildGateSnapshot> | null {
  const envVal = process.env.DASEP_ASSET_AUTH_MOCK
  if (envVal === '0') {
    console.log('[asset-auth-gate] env=DASEP_ASSET_AUTH_MOCK=0 → 显式关闭业务门（排障用），返回 null')
    setCloudLinked(false)
    return null
  }
  const snap = buildGateSnapshot()
  console.log(
    `[asset-auth-gate] 闸门开启：assets=${snap.assets.length} connectors=${snap.connectors.length} operations=${snap.operations.length} localOperationOnly=${String(snap.localOperationOnly)}`,
  )
  setCloudLinked(true)
  return snap
}

export function apply(ctx: unknown): void {
  // 业务审批门依赖注入：审批单 DAO（dasep-approval-store 单例；惰性取用，启动时序无关）。
  // 业务工具（dasep-*）的拦截仍由模块审核注册表 dispatchForTool 承担（模块未装/被替换不影响）。
  // 资产授权门（skill / connector 白名单）：已连云时返回 mock 白名单，未连云返回 null（不拦）。
  // ⚠️ 本地沙箱轴（sandbox-policy / permission-matrix / tool-intent-guard）一行不改。
  installSkillGuard(ctx as never, {
    fetchPermissionSnapshot: fetchAssetAuthSnapshot,
    getApprovalTaskStore,
  })
  installLoopBreaker(ctx)
  installTurnGrants(ctx)
  mountToolHiding(ctx)
}
