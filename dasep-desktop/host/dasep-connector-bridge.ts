/**
 * dasep-connector-bridge —— 把 connector-core 的「action → DSH Agent 工具」桥接挂进 DSH profile。
 *
 * ## 为什么需要这一层（而非让 connector-core 直接进 DSH profile）
 *
 * DSH profile（`cordis.patch.yml`）的 include 行由 `scripts/dev-all.js#buildCordisPatch`
 * 从 `DASEP_HOST_PLUGINS` 生成，每个条目**必须**落在 `dasep-desktop/host/<file>.ts`
 * （`file://` 直载、Node 22 type-strip、无构建，与 dasep-models/prompt/skill-guard/approval
 * 同款 host 桥约定）。connector-core 是独立的 `dasep-plugins` 包，不在该目录；用一个薄桥
 * 把它 `apply` 透传进来，保持 host 桥的物理位置约定。
 *
 * 同时 connector-core 仍挂在 host 的 `dasep.patch.yml`（MiniContext，**无 `ctx.tools`**）：
 * 那里 `registerConnectorTools` 因 `ctx.tools` 不存在而安全 no-op（见 tool-bridge 的守卫），
 * 工具注册只在 DSH 进程发生 —— 双进程靠「`ctx.tools` 是否存在」天然分流，无需额外开关。
 *
 * ## 运行时约定
 *
 * 桥本身只 re-export connector-core 的 `name` + `apply`；proof-of-life action 与 T1/T7/T8
 * 接线全在 connector-core 的 `tool-bridge.ts`（单一机制层）。桥 import 的是 connector-core 的
 * **已构建** `dist/index.js` —— 这里**必须**用相对路径：connector-core 是仓库内目录（不是
 * `node_modules` 依赖，无法用包名），且它是要构建的 TS 包，用 dist 可避免 DSH 去 type-strip
 * 它的整张 TS 模块图。
 */
export { apply, name } from '../../dasep-plugins/connectors/dasep-connector-core'
