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
 * 装进 **DSH 进程**，与下列三者同进程：
 *   - agent 循环 / `tools/pre-execute` 瀑布发射点（DSH 内核 core/tools）；
 *   - `sandbox-mode-store` 的写入方 `dasep-tools`（`dasep/sandbox/setMode` RPC 的 handler）；
 *   - `dasep-prompt`（系统提示里注入运行时上下文档位、按 `getSandboxMode()` 动态生成）。
 * 同进程 ⇒ 同 `dasep-common` 模块实例 ⇒ 档位「一处写入（UI 切档）、拦截处即读到」。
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
 * 只 import skill-guard 的 **src**（`.{ts}` 显式后缀，node 22 直接 strip 类型加载，
 * 与 dasep-host 的 loader「dist 优先、src 回退」同源；src 恒存在，dist 是 gitignore 的
 * 构建产物）。`dasep-common` 经仓库根 `node_modules` 软链可达（与 `dasep-models` 引
 * `@deepseek-ai/schemastery` 同理），不留任何相对路径假设。
 */
import { installSkillGuard } from '../../dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/guards.ts'

export const name = 'dasep-skill-guard'

/**
 * cordis 装配入口：订阅 `tools/pre-execute` 瀑布。
 * `ctx` 是 DSH 注入的 cordis Context（具备 `on`），结构化断言仅取用到的面。
 */
export function apply(ctx: unknown): void {
  installSkillGuard(ctx as never)
}
