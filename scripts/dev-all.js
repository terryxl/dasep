/**
 * dev-all —— 一键启动当前项目全套开发环境（带进程守卫）。
 *
 * 启动内容（并行）：
 *  1. dasep 宿主：`node host/bin/start-host.ts` —— 装配 ctx 服务 + 挂载
 *     `dasep.patch.yml` 全部 dasep 插件 + 初始化编排（崩溃自动重启）
 *  2. DSH 托管进程：`pnpm dsh --profile dasep --patch <运行时 overlay>`（首选端口 18818，
 *     被占用自动顺延探测空闲端口；该 overlay 由 dev-all 按实际端口生成，见 {@link writeRuntimePatch}）
 *     （DSH_HOME=~/.dasep/dsh；若首选端口已有 DSH 在监听且 last-url 指向它，则复用，避免与手动实例冲突）
 *  3. dasep-desktop 壳：`pnpm dev`（Tauri dev：Vite + Rust 窗口）
 *
 * 进程守卫（dasep-core/process/ProcessGuard）：
 *  - 宿主 / DSH：崩溃自动重启（退避 + 上限），连续失败超限后放弃并提示；
 *  - 桌面壳不自动重启（Rust 重编译代价大），退出即整体收尾；
 *  - Ctrl+C / kill 时对每个子进程做优雅停止（Windows 下清进程树）。
 *
 * 日志：全部经 dasep-common/dasep-storage 日志体系落盘
 * （~/.dasep/logs/<日期>/app.log，scope=dev-all / dev-all.dasep-host / dev-all.dasep-dsh /
 * dev-all.dasep-desktop），控制台同步输出。
 *
 * 用法：仓库根 `pnpm dev:all`（或 `node ./scripts/dev-all.js`）。
 */
import { spawnSync, execSync } from 'node:child_process'
import net from 'node:net'
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createLogger, getLogRoot, initDefaultLogger } from '@dasep-ai/common'
import { createFileLogStore, mergeConfigDefaults } from '@dasep-ai/storage'
import { patchPiAiReplay } from './patch-pi-ai-replay.mjs'
import { patchPiAiEffort } from './patch-pi-ai-effort.mjs'
import { patchShellTrash } from './patch-shell-trash.mjs'
import { patchFsAutoEscalate } from './patch-fs-auto-escalate.mjs'
import { ProcessGuard } from '@dasep-ai/core'
import { load, dump } from 'js-yaml'
import {
  readCompactionSettingsFile,
  buildCompactionOverrideRows,
  COMPACTION_MANAGED_IDS,
} from './compaction-override.mjs'
import { ensureProfilePnpmLayout } from './dsh-profile-pnpm.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DSH_ROOT = join(ROOT, 'vendor', 'deepseek-harness')
const DESKTOP_DIR = join(ROOT, 'dasep-desktop')
/**
 * DSH 数据目录。默认 `~/.dasep/dsh`；可用 `DASEP_DSH_HOME` 覆盖 —— 探针借此把 last-url /
 * 运行时 overlay 隔离到临时目录，既不碰真实文件，也能确定性地验证「端口复用 vs 顺延」。
 */
const DSH_HOME = process.env.DASEP_DSH_HOME ?? join(homedir(), '.dasep', 'dsh')
/** dasep 自建 Agent preset 声明（脱离 vendor，dev-all 装配进 dasep profile）。 */
const PRESET_DASEP_FILE = join(dirname(fileURLToPath(import.meta.url)), 'preset-dasep.yml')
const DSH_PATCH = join(ROOT, 'dasep-desktop', 'host', 'dasep-frontend.patch.yml')
/**
 * DSH webserver 首选端口（可用 `DASEP_DSH_PORT` 覆盖，便于同时跑多套 / 探针挑空闲基址）。
 * **保持稳定很重要**：浏览器登录 cookie 绑定 authority `127.0.0.1:<port>`（30 天有效），
 * 端口一变 cookie 立即失效、需重新用 token URL 登录。
 */
const DSH_PORT_PREFERRED = Number(process.env.DASEP_DSH_PORT ?? 18818)
/** 首选端口被占用时，从首选起顺延探测空闲端口的最大步数（耗尽即报错）。 */
const DSH_PORT_PROBE_LIMIT = 50
/**
 * 「运行时 overlay」：把 repo overlay 的 webserver 端口替换成本次实际可用端口后再传给 DSH。
 * DSH 的 webserver 只有「固定端口 / 端口 0（系统分配）」两种，**没有「首选 + 顺延」**，
 * 故由本编排脚本补上。文件落 `~/.dasep/dsh/runtime/`（不在仓库 git 树内），
 * 避免为改一个端口而污染 repo 文件。
 */
const DSH_RUNTIME_PATCH = join(DSH_HOME, 'runtime', 'dasep-frontend.patch.yml')
/** 本次实际使用的 DSH 端口：启动时经 {@link resolveDshPort} 解析后赋值。 */
let DSH_PORT = DSH_PORT_PREFERRED
/** dev-all 捕获 DSH 访问地址（含 token）的落盘位置；Tauri/Vite 代理读取同路径。 */
const LAST_URL_FILE = join(DSH_HOME, 'last-url.txt')

/** 启动时发现的目标端口已有外部实例（非本会话拉起的进程），退出时一并清理（保证「关桌面 = 全部退出」）。 */
const externalPids = []

/** 用 netstat 解析某端口上 LISTENING 的进程 pid；无则返回 null。 */
function findPidOnPort(port) {
  try {
    const out = execSync('netstat -ano', { encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
    const re = new RegExp(`\\b127\\.0\\.0\\.1:${port}\\b\\s+.*\\bLISTENING\\s+(\\d+)`)
    const m = out.match(re)
    return m !== null ? Number(m[1]) : null
  } catch (error) {
    modError(`解析端口 ${port} 的进程失败（${error instanceof Error ? error.message : String(error)}）`)
    return null
  }
}

/**
 * 从官方 web-app/cordis.patch.yml 的 insert 块解析「包名 → patch 行 id」映射。
 * include 行的 id 不能从包名推导（如 @deepseek-ai/dsh-api-session-controller → id=session-controller、
 * dsh-host-webserver → webserver），必须与官方行 id 一致，避免与 overlay/base 冲突。
 */
function collectOfficialInsertIds() {
  const map = new Map()
  const f = join(DSH_ROOT, 'packages', 'bundle', 'web-app', 'cordis.patch.yml')
  if (!existsSync(f)) return map
  try {
    let inInsert = false
    let currentId = null
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (/^- insert:/.test(line)) { inInsert = true; continue }
      if (!inInsert) continue
      const idMatch = line.match(/^    - id: (\S+)/)
      if (idMatch !== null) { currentId = idMatch[1]; continue }
      const nameMatch = line.match(/^      name: ['"](@deepseek-ai\/[^'"]+)['"]/)
      if (nameMatch !== null && currentId !== null) map.set(nameMatch[1], currentId)
    }
  } catch (error) {
    modError(`解析官方 insert 映射失败（${error instanceof Error ? error.message : String(error)}）`)
  }
  return map
}

/**
 * 2026-11-06 方案 B：滑动窗口 / 压缩配置注入已整体移到
 * {@link ./compaction-override.mjs}（纯函数，带单测守护）。
 *
 * 旧实现（`injectSlidingWindowIntoPreset`）把 thresholdRatio / retainRatio 文本插值进
 * preset-dasep.yml 内的 compaction-basic 子行。该前提已被实测推翻：preset-dasep
 * 自 11-05 13:02 起每次启动都 `pending (waiting for service: agentPresets)`、
 * **从未激活**，preset 内的压缩插件一次都没实例化；而 preset 里还有一份写死的
 * intern-s1 `modelPolicies`，其优先级高于界面值 —— 结果界面开关是假的、
 * 压缩从未发生（会话 jsonl 里 `compaction/*` 事件 0 条）。
 *
 * 现改为：preset 内不再放 compaction；由 buildCordisPatch 在 profile patch
 * **顶层**生成三条 id-targeted 覆盖行（disabled:false + config），参数全部来自
 * 「设置 · 通用 · 长会话」，装配链独立于 preset。详见 compaction-override.mjs 头注释。
 */

/**
 * 生成 profile "dasep" 的 cordis.patch.yml（每次装配按 config/dsh-web-pkgs.json 的
 * active-packages 重写 dev-all 自己管理的两块；其余顶层行原样保留，见 {@link readUnmanagedRows}）：
 *  - agent-default-model：首页「设置模型」的默认模型（provider/model/reasoningEffort）；
 *  - insert 块：active-packages 对应的 include 行（实例化控制器、挂端点），id 来自官方映射。
 *    必须用 insert 块（顶层条目是 id-targeted 覆盖，新增会 "entry not found" 警告）。
 *
 * ⚠️ 这里是 settings（原生「设置 → 模型」页）的落盘文件：用户增删的模型档案会被 settings 写成
 * 额外的顶层行（`- id: llm-pi-ai` / `- id: dasep-models` 带 config）。整文件重写会删掉它们 ——
 * 故必须经 {@link readUnmanagedRows} 读回并保留，否则「模型加完、重启就没了」。
 *
 * 除 active-packages 外，insert 块末尾固定追加 DASEP_HOST_PLUGINS（dasep 自有 host 插件，
 * 以 file:// 直接加载 .ts 源码）。**不要**把它们搬进 dasep-frontend.patch.yml：那个 overlay
 * 不在 dsh-hmr 的监听列表里（HMR 只监听 profile 的 cordis.patch.yml 与 home 的
 * cordis.patch.yml），改它必须重启进程；写在这里则跑 --ensure-dsh-env 即可热重载。
 */
const DASEP_HOST_PLUGINS = [
  // 三类模型中 Embedding / Rerank 的 settings 命名空间（LLM 走 llm-pi-ai.providers）。
  { id: 'dasep-models', file: 'dasep-models.ts' },
  // 把 DSH 默认注入的 runtime-context 快照整体替换成一段「DASEP Runtime Permissions」：
  // **三档（read-only / workspace-write / danger-full-access）共用同一段**，其中两个动态位在生成时
  // 替换 —— 档位名取 getSandboxMode()，工作区路径用 DSH 提示变量 {{cwd}}（装配时插值成会话 cwd）；
  // 文本不落 config.yml。见 dasep-desktop/host/dasep-prompt.ts 的 `buildRuntimeContextText()`。
  { id: 'dasep-prompt', file: 'dasep-prompt.ts' },
  // 只读档工具拦截（DSH `tools/pre-execute` 瀑布）。**必须**与 agent 循环同进程（DSH）：
  // dasep.patch.yml 里那份挂在 dasep-host（MiniContext，既无 agent 也无 waterfall，emit 还
  // 直接丢弃返回值），拦不到 agent 在 DSH 里执行的写操作。见 dasep-desktop/host/dasep-skill-guard.ts。
  { id: 'dasep-skill-guard', file: 'dasep-skill-guard.ts' },
  // 基础办公技能包（9 技能）skill provider：把 dasep-desktop/assets 里的 SKILL.md 注册进 DSH 的
  // `ctx.skills`。**必须**与 skill 注册表同进程（DSH）——dasep.patch.yml 那份挂在 dasep-host
  // （MiniContext 无 skills 服务），注册不到。统一 modelInvocable=false / userInvocable=true
  // （默认不注入，仅用户 /xxx 引用才加载）。见 dasep-desktop/host/dasep-skill-pack.ts。
  { id: 'dasep-skill-pack', file: 'dasep-skill-pack.ts' },
  // 技能安装/管理桥（dasep_skill 表 + dasep-skills RPC）：本地安装包安全解压 → frontmatter 校验 →
  // 落盘用户技能根（DSH watch 自动发现）→ 写 DB（管理真相源）；内置技能 seed + 市场页 DB 列表。
  // 库 = ~/.dasep/storage/dasep.db（与 dasep_approval_task 同库）。见
  // dasep-desktop/host/dasep-skill-installer.ts。
  { id: 'dasep-skill-installer', file: 'dasep-skill-installer.ts' },
  // 提示词创建/管理桥（dasep_prompt 表 + dasep-prompts RPC）：创建/列表/删除提示词模板，
  // DB 即唯一真相源（提示词无执行层，不落盘文件）。库 = ~/.dasep/storage/dasep.db
  // （与 dasep_skill / dasep_approval_task 同库）。见 dasep-desktop/host/dasep-prompt-market.ts。
  { id: 'dasep-prompt-market', file: 'dasep-prompt-market.ts' },
  // 连接器管理桥（dasep_connector_profile/instance 表 + dasep-connectors RPC）：DSH MCP
  // server 配置的可视化管理 —— enabled 实例生成 @deepseek-ai/dsh-mcp-client 条目写入
  // profile cordis.patch.yml（HMR 生效），不自研连接器运行时。预置 seed：mcp-memory（记忆测试）。
  // 库 = ~/.dasep/storage/dasep.db。SaaS 权限拦截预留（permission_policy），本期本地直接生效。
  // 见 dasep-desktop/host/dasep-connector-market.ts。
  { id: 'dasep-connector-market', file: 'dasep-connector-market.ts' },
  // 插件管理桥（dasep-plugins RPC）：透传 DSH pluginManager（listBundles/listPlugins/inspect/
  // install/setBundleEnabled/setPluginEnabled/remove/registries/cancelInstall），市场「插件」
  // tab 数据源。安装/加载/启停/卸载全走 DSH 内置闭环（pnpm add → manifest → HMR）。
  // 见 dasep-desktop/host/dasep-plugins.ts。
  { id: 'dasep-plugins', file: 'dasep-plugins.ts' },
  // 模块技能 provider（通用）：把 dasep-modules/<id>/skills/*/SKILL.md 注册进 DSH ctx.skills，
  // modelInvocable=true（供模型在执行 /视频摘要 等命令时调用）。未来任何模块往自己 skills 目录
  // 放 SKILL.md 即自动可用，无需改桌面代码。见 dasep-desktop/host/dasep-module-skills.ts。
  { id: 'dasep-module-skills', file: 'dasep-module-skills.ts' },
  // 基础办公技能包的工具后端（9 技能 → 45 个 DSH Agent 工具，tools/office/*）。**必须**与
  // ctx.tools 同进程（DSH）；dasep.patch.yml 那份在 dasep-host（MiniContext 无 ctx.tools）会
  // 安全 no-op。工具名与各技能 SKILL.md 的 allow_tools 一一对应，供 skill-guard 过滤。
  // 见 dasep-desktop/tools/office/ + dasep-desktop/host/dasep-office-tools.ts。
  { id: 'dasep-office-tools', file: 'dasep-office-tools.ts' },
  // 契约生产端工具后端（6 工具 → tools/openapi-forge/*）：探测原生规范 / 录制抓包 / 编译 /
  // 覆盖报告 / 落 draft。**必须**与 ctx.tools 同进程（DSH），理由同上。技能在
  // assets/openapi-forge/SKILL.md（/openapi，disable-model-invocation=true：只允许用户手动触发，
  // 因为 openapi_record_start 会起浏览器并以用户身份旁观抓包）。
  // 见 dasep-desktop/tools/openapi-forge/ + dasep-desktop/host/dasep-openapi-forge-tools.ts。
  { id: 'dasep-openapi-forge-tools', file: 'dasep-openapi-forge-tools.ts' },
  // 只读档授权问答 answerer（`approval/request` 瀑布 → approval-store pending → 前端授权条）。
  // 与 skill-guard 同进程（carrier 是 agent scope），见 dasep-desktop/host/dasep-approval.ts。
  { id: 'dasep-approval', file: 'dasep-approval.ts' },
  // 业务审核单存储（dasep_approval_task 表 + DAO 单例）：与 dasep-meta 同库（~/.dasep/dsh/
  // storages/sqlite/main.db），只建 dasep_ 前缀表。不挂 RPC —— dasep-tools（frontend overlay）
  // 经 approval/ticket-list 惰性读它（getApprovalTaskStore()，每次调用时取，不依赖激活顺序）。
  { id: 'dasep-approval-store', file: 'dasep-approval-store.ts' },
  // 模型中途问询（ask_user_question）的 answerer：与 dasep-approval 同款，订阅
  // user-questions/request 瀑布 → 挂同进程 pending 表 → dasep/user-question/* RPC → 前端弹层。
  // 必须与 agent 循环 / dasep-tools 同进程（carrier 是 agent scope，pending 是同进程单例）。
  { id: 'dasep-user-questions', file: 'dasep-user-questions.ts' },
  // 连接器 tool bridge：把 connector-core 的「action → DSH Agent 工具」挂进 DSH（T1/T7/T8 落地点）。
  // 薄桥（host/dasep-connector-bridge.ts）re-export connector-core 的 apply；host MiniContext 无
  // ctx.tools → 安全 no-op，工具注册只在 DSH 发生。见 dasep-connector-core/src/tool-bridge.ts。
  { id: 'dasep-connector-bridge', file: 'dasep-connector-bridge.ts' },
  // 业务表两级工具（查询 / 导出 / 修改 / 删除）：已随业务执行整体迁入
  // dasep-modules/dasep-business/backend（apply 内 registerConnectorTools 注册工具面，
  // 挂模块审核 channel dasep.business.approval，判定/执行/取数全在 backend；mock 真源在
  // dasep-business/data/，接云端整目录丢弃）。前端取数走 dasep-business/business/tableQuery。
  // 见 dasep-business 模块的 backend/src/tools/business-table-tools.ts。
  // 桌面不再挂业务工具（dasep-mock-connector.ts 已随迁移删除）。
  // 云链接状态只读桥：/api/dasep-cloud/*（channel=dasep-cloud，方法 status）。
  // 「连上 SaaS 了吗」的真源在 **dasep-host 进程**（登录态 + 全局 HTTP 客户端），
  // 而本 DSH 进程读不到那边内存 → 由 dasep-host 周期写公告板（host/cloud-link.ts →
  // ~/.dasep/storage/cloud-link.json），本桥读它并按 TTL 判新鲜度（过期即「未连云」）。
  // 见 dasep-desktop/host/dasep-cloud.ts。
  { id: 'dasep-cloud', file: 'dasep-cloud.ts' },
  // 资产授权态桥：/api/dasep-asset-auth/*（channel=dasep-asset-auth，list/resolve/submit）。
  // 已连云态下给市场页打标「审核中/可用/不可用」、mock 一键通过/拒审、自装提交审核；
  // 闸门（dasep-skill-guard）直接读同进程 asset-auth-store 内存仓。见
  // dasep-desktop/host/dasep-asset-auth.ts 与 host/asset-auth-store.ts。
  { id: 'dasep-asset-auth', file: 'dasep-asset-auth.ts' },
  // 推理档路由（per-model）：agent/pre-step 存用户文本 + 当前模型路由（agent.options），
  // agent/request 按 config reasoningEffortByModel 查表改写 reasoningEffort（auto=按文本判定、
  // 档位=手动、没写=放行目录 defaultEffort；2026-10-17 去掉全局 reasoningEffortMode）。
  // 判定纯函数 src/lib/reasoning-effort.ts。与 dasep-auto-tool-profile 的「工具档」mode 是两条独立轴。
  // 见 docs/dasep/auto-reasoning-effort.zh.md §四。
  { id: 'dasep-effort-router', file: 'dasep-effort-router.ts' },
  // 副作用门（执行前意图校验）：tools/pre-execute 瀑布里对写类工具（write/edit）校验
  // 「用户本轮消息是否有保存/写文件意图」——用户没提任何保存/文件意图、且目标是默认产物名
  // （extracted_info.txt 等）→ 静默 deny（不弹窗、reason 回给模型改为直接回复结果）。
  // 词表在 ~/.dasep/config/tool-intent.json（本文件 ensureRuntimeConfig 从仓库 config/ 播种；
  // 不进 config.yml，避免被前端全量保存冲掉），判定纯函数 src/lib/tool-intent.ts。
  // 业界对标：Claude PreToolUse hooks / Cursor Auto-review 分类器（docs/dasep/tool-intent-gate.zh.md）。
  { id: 'dasep-tool-intent-guard', file: 'dasep-tool-intent-guard.ts' },
  // 技能自动调用总开关（设置·通用）：OFF = 禁止任何自动使用（剥掉 <available_skills> 目录 +
  // deny skill 工具），仅 / 引用可用；ON = 走 DSH 默认逻辑。配置真源 config.yml 的
  // skillAutoInvoke（默认 false），前端切开关经 dasep-config 桥写回、本插件按 mtime 热读。
  // 两个监听器均 prepend，强制跑在 vendor tool-skill 之前。见 dasep-desktop/host/dasep-skill-auto-invoke.ts。
  { id: 'dasep-skill-auto-invoke', file: 'dasep-skill-auto-invoke.ts' },
]

/** 默认「首页设置模型」行 —— 仅当既有 profile 尚无该行时使用；已有则原样保留用户选择。 */
const DEFAULT_AGENT_MODEL_ROW = `- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: deepseek-official
    model: deepseek-v4-pro
    reasoningEffort: high`

/**
 * 按顶层序列项（列 0 的 `- `）把 profile patch 文本切成块：缩进的续行归入当前块，首个 `- `
 * 之前的注释/空行（dev-all 自己的文件头）丢弃。
 *
 * **刻意不做 YAML 解析** —— settings 写出的行可能带 `!<tag:yaml.org,2002:js>` 这类自定义 tag，
 * js-yaml 会直接抛错；而这里只需原样搬运文本，无需理解其语义。
 */
function splitProfileRows(text) {
  const blocks = []
  let current = null
  for (const line of text.split(/\r?\n/)) {
    if (/^-\s|^-$/.test(line)) {
      if (current !== null) blocks.push(current)
      current = [line]
    } else if (current !== null) {
      current.push(line)
    }
  }
  if (current !== null) blocks.push(current)
  return blocks.map((lines) => lines.join('\n').replace(/\s+$/, ''))
}

/** 去掉块尾的纯注释/空行（如 dev-all 自己的「激活组件」分隔注释），避免保留块重复携带它。 */
function stripTrailingComments(block) {
  const lines = block.split('\n')
  while (lines.length > 0 && /^\s*(?:#.*)?$/.test(lines[lines.length - 1])) lines.pop()
  return lines.join('\n')
}

/**
 * 从既有 profile patch 摘出 dev-all **不管理**的顶层行，重启时原样写回。
 *
 * 为什么必须保留：原生「设置 → 模型」页（settings 服务）把用户增删的模型档案写成额外顶层行
 * （如 `- id: llm-pi-ai` / `- id: dasep-models`，各带 `config:`）。dev-all 若整文件重写，这些行
 * 会被删掉 —— 表现就是「模型加完、重启就没了」。settings 落盘位置即本文件：
 * `configEditor.documentPath` = `profileContext.patchPath` = `<profile>/cordis.patch.yml`。
 *
 * dev-all 只管理两块：`- insert:` 行（按 active-packages 重生成）与 `agent-default-model` 行
 * （默认模型；已有则保留用户选择，缺失才用 {@link DEFAULT_AGENT_MODEL_ROW}）。
 * @param text - 既有 cordis.patch.yml 全文（不存在时传空串）。
 * @returns `{ agentRow, preserved }`：保留默认模型行原文 + 其余非托管顶层行原文。
 */
function readUnmanagedRows(text) {
  let agentRow = null
  const preserved = []
  for (const block of splitProfileRows(text)) {
    const head = block.split('\n', 1)[0]
    if (/^-\s*insert:/.test(head)) {
      // 连接器管理桥（dasep-connector-market）的**专属 insert 块**（块内全是 connector-mcp-
      // 子行）原样保留 —— 它是连接器实例 → DSH mcp-client 配置条目的落盘形态，DASEP 管理。
      // dev-all 自己的 insert 块（按 active-packages 重生成）跳过。
      if (block.split('\n').some((line) => /^\s+- id: connector-mcp-/.test(line))) {
        preserved.push(block)
      }
      continue
    }
    if (/^-\s*id:\s*agent-default-model\b/.test(head)) { agentRow = block; continue }
    // skill-filesystem / agent-preset-registry / sandbox-policy 由 presetRows /
    // registryDefaultRow 托管，旧 patch 里的残留（含历史上误写的 customSkillDirs:[]、
    // 旧的 danger-full-access 默认档）不再保留，否则会排在 presetRows 之后、按 id
    // 合并时把正确覆盖盖回去。
    if (/^-\s*id:\s*skill-filesystem\b/.test(head)) continue
    if (/^-\s*id:\s*agent-preset-registry\b/.test(head)) continue
    if (/^-\s*id:\s*sandbox-policy\b/.test(head)) continue
    // fs-sandbox 归 presetRows 托管（预设里**不再**禁用它；历史上曾「disabled + insert fs-local」，
    // P2/B1 已回退为保留 base 的 fs-sandbox 真围栏）。旧 patch 里残留的手动 fs-sandbox 覆盖行
    // 一律不保留，否则会按 id 盖回错误内容。
    // 压缩三件套由 buildCompactionOverrideRows 托管（2026-11-06 方案 B）：旧 patch 里
    // 若残留手工覆盖行必须跳过，否则会排在生成行之后按 id 盖回旧值 / 产生重复行。
    if (COMPACTION_MANAGED_IDS.some((id) => new RegExp(`^-\\s*id:\\s*${id}(?=\\s|$)`).test(head))) continue
    if (/^-\s*id:\s*fs-sandbox\b/.test(head)) continue
    // 同理：pwsh-sandbox / bash-sandbox 也归 presetRows 托管（base 自带，通常不动；但若在
    // preset 里显式 disable / 覆盖，旧 patch 里的残留行会被当「非托管行」原样保留 → 按 id
    // 盖回错误内容）。列进跳过表，避免以后在 preset 里开关 shell 后端时被残留行骗一次。
    if (/^-\s*id:\s*pwsh-sandbox\b/.test(head)) continue
    if (/^-\s*id:\s*bash-sandbox\b/.test(head)) continue
    preserved.push(block)
  }
  return { agentRow, preserved }
}

/** active-packages 里**预期不在官方 insert 映射**的包：insert 块本就支持无映射新条目
 * （loader 对无 id 的 `- insert:` 直接 data.push），这类包按约定用「去 @deepseek-ai/dsh- 前缀」
 * 作 id，不打 error（只 warn）。当前只有连接器运行时：mcp-client 由 dasep-connector-market
 * 以专属 insert 块装配服务器条目（connector-mcp-<server>），**不写 base insert 行**——
 * 其配置 schema 必填完整实例（serverName/transport/command|url/reconnect），空条目激活会让
 * cordis 以 undefined 调用 apply → DSH 启动崩溃（Cannot read properties of undefined
 * (reading 'reconnect')）；active-packages 保留它仅用于依赖 link + include 可解析。 */
const NO_INSERT_ID_MAP_EXPECTED = new Set(['@deepseek-ai/dsh-mcp-client'])

/** base insert 里需要整体跳过（不生成激活行）的包：目前只有 mcp-client（见上，无实例不激活）。 */
const SKIP_BASE_INSERT_PKGS = new Set(['@deepseek-ai/dsh-mcp-client'])

function buildCordisPatch(activePkgs, idMap, managed = { agentRow: null, preserved: [] }) {
  const rows = activePkgs
    .filter((name) => !SKIP_BASE_INSERT_PKGS.has(name))
    .map((name) => {
      const id = idMap.get(name) ?? name.slice('@deepseek-ai/dsh-'.length)
      if (!idMap.has(name)) {
        const message = `active-packages 中的 ${name} 未在官方 insert 映射中找到行 id，暂用 ${id}（若 DSH 启动报错请检查）`
        if (NO_INSERT_ID_MAP_EXPECTED.has(name)) modWarn(message)
        else modError(message)
      }
      return `    - id: ${id}\n      name: "${name}"`
    })
    .join('\n')
  const hostRows = DASEP_HOST_PLUGINS
    .map(({ id, file }) => `    - id: ${id}\n      name: "${pathToFileURL(join(DESKTOP_DIR, 'host', file)).href}"`)
    .join('\n')
  const agentRow = managed.agentRow !== null ? stripTrailingComments(managed.agentRow) : DEFAULT_AGENT_MODEL_ROW
  const preserved = managed.preserved.length > 0 ? `${managed.preserved.join('\n')}\n` : ''
  // dasep 自建 Agent preset：脱离 vendor（deepseek-harness 升级不影响）。基于 DSH 官方 standard 复制，
  // 唯一差异是 skill-filesystem 锁死技能扫描源（只扫 ~/.dasep/dsh/skills + DSH 预设内置技能）。
  // 2026-11-06 方案 B：preset 内不再放 compaction（它长期 pending 未激活），压缩三件套
  // 改由下面的顶层覆盖行装配，参数来自主程序「设置 · 通用 · 长会话」。
  const presetYml = existsSync(PRESET_DASEP_FILE) ? readFileSync(PRESET_DASEP_FILE, 'utf8') : ''
  const presetRows = presetYml.trim().length > 0 ? `${presetYml.trimEnd()}\n` : ''
  // 顶层 id-targeted 覆盖（不是 insert）：base 已有同名条目，覆盖才能就地改 disabled/config。
  // 拼接位置在 - insert: 之后 → 那时 entryMap 已建全，覆盖命中正确的 base 条目。
  const compactionSettings = readCompactionSettingsFile(join(homedir(), '.dasep', 'dasep-desktop', 'config.yml'))
  const compactionRows = `${buildCompactionOverrideRows(compactionSettings)}\n`
  // 把 DSH 默认 Agent preset 从官方 standard 指到 dasep（覆盖 web-app insert 的 agent-preset-registry config）。
  const registryDefaultRow = [
    '- id: agent-preset-registry',
    '  name: "@deepseek-ai/dsh-agent-preset-registry"',
    '  config:',
    '    default: dasep',
  ].join('\n')
  return `# dsh profile "dasep" —— DASEP 项目标准 profile（dev-all 自动生成）
# dev-all 重写「agent-default-model」「agent-preset-registry」「preset-dasep」「insert」「压缩三件套」五块；其余顶层行
# （settings 写入的模型档案等）一律原样保留 —— 手改这些保留行是安全的。改 config/dsh-web-pkgs.json 的
# active-packages 后重跑 \`node scripts/dev-all.js --ensure-dsh-env\`（或 pnpm dev:all）即生效。
${agentRow}
${registryDefaultRow}
# ── 激活组件（来自 config/dsh-web-pkgs.json → active-packages + dasep 自建 preset）──
- insert:
${rows}
${hostRows}
${presetRows}
${preserved}${compactionRows}`
}

/** DSH web 依赖闭包的「锚」：apps/cli 的 node_modules/@deepseek-ai（loader 的 installAnchor，
 *  createRuntimeResolution 从这里解析 include 行 import 的包）。缺的包 link 进来即可解析。 */
const WEB_PKGS_ANCHOR = join(DSH_ROOT, 'apps', 'cli', 'node_modules', '@deepseek-ai')

/** 扫描 vendor packages 下两层目录，建立 @deepseek-ai 包名 → 源码目录 索引（一次性，vendor 数百个包很快）。 */
function collectWorkspacePkgIndex() {
  const index = new Map()
  const base = join(DSH_ROOT, 'packages')
  if (!existsSync(base)) return index
  for (const layer of readdirSync(base, { withFileTypes: true })) {
    if (!layer.isDirectory() || layer.name === 'node_modules') continue
    const layerDir = join(base, layer.name)
    let entries
    try { entries = readdirSync(layerDir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      const pkgJson = join(layerDir, ent.name, 'package.json')
      if (!existsSync(pkgJson)) continue
      try {
        const name = JSON.parse(readFileSync(pkgJson, 'utf8')).name
        if (name && name.startsWith('@deepseek-ai/')) index.set(name, join(layerDir, ent.name))
      } catch { /* 单个包元数据损坏不阻断整体 */ }
    }
  }
  return index
}

/** 回退最小清单（session 三包），保证配置读取失败时 session/* 端点不 404。 */
const FALLBACK_WEB_PKGS = [
  '@deepseek-ai/dsh-workspace',
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-client-file-upload',
]

/**
 * 读 config/dsh-web-pkgs.json：
 *  - active-packages：当前要「激活」的包（写入 profile include 行）；
 *  - all-packages：全部候选（全部 link 到 node_modules，后续要用哪个就拷贝进 active）。
 * 读取失败回退三包（active=all=三包）。
 */
function readDshPkgConfig() {
  const cfgPath = join(ROOT, 'config', 'dsh-web-pkgs.json')
  try {
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
    const clean = (arr) => Array.isArray(arr)
      ? arr.filter((p) => typeof p === 'string' && p.startsWith('@deepseek-ai/'))
      : []
    const all = clean(cfg?.['all-packages'])
    const active = clean(cfg?.['active-packages'])
    if (all.length === 0 && active.length === 0) throw new Error('active/all 均为空')
    return {
      active: active.length > 0 ? active : FALLBACK_WEB_PKGS,
      all: all.length > 0 ? all : FALLBACK_WEB_PKGS,
    }
  } catch (error) {
    modError(`读取 ${cfgPath} 失败（${error instanceof Error ? error.message : String(error)}），回退最小清单（session 三包）`)
    return { active: FALLBACK_WEB_PKGS, all: FALLBACK_WEB_PKGS }
  }
}

/**
 * DSH 环境装配（幂等，可在 DSH 启动前反复执行）：
 *  A. profile "dasep"：package.json / pnpm-workspace.yaml 缺失才创建；
 *     cordis.patch.yml 每次按 active-packages 重写**自己管理的两块**（agent-default-model 行 +
 *     insert 行），其余顶层行（settings 写入的模型档案等）原样保留 —— 见 {@link readUnmanagedRows}；
 *  B. **依赖可解析层**：all-packages 全部 link 到 `apps/cli/node_modules/@deepseek-ai`
 *     （junction/symlink 指向 packages 源码，lib 已编译）。不 link 则对应 include 行 import 失败
 *     → 控制器不激活 → 端点 404（ui-impl §10.7）。
 * 失败逐条 catch 落日志（不阻断整体启动）。
 */
function ensureDshEnvironment() {
  const { active, all } = readDshPkgConfig()
  const idMap = collectOfficialInsertIds()

  // A) profile dasep
  const profileDir = join(DSH_HOME, 'profiles', 'dasep')
  const profilePkg = join(profileDir, 'package.json')
  try {
    const existed = existsSync(profilePkg)
    mkdirSync(profileDir, { recursive: true })
    if (!existed) {
      writeFileSync(profilePkg,
        JSON.stringify({ name: 'dsh-profile-dasep', private: true, dependencies: {},
          dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }, null, 2) + '\n', 'utf8')
      writeFileSync(join(profileDir, 'pnpm-workspace.yaml'),
        'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n', 'utf8')
      log(`DSH profile "dasep" 已创建：${profileDir}（bundles=dsh-base）`)
    } else {
      log(`DSH profile "dasep" 已存在：${profileDir}`)
    }
    const patchPath = join(profileDir, 'cordis.patch.yml')
    const managed = readUnmanagedRows(existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : '')
    writeFileSync(patchPath, buildCordisPatch(active, idMap, managed), 'utf8')
    log(`profile cordis.patch.yml 已同步 active-packages（${active.length} 个：${active.map((n) => idMap.get(n) ?? n).join(', ')}），保留 ${managed.preserved.length} 条非托管行`)

    // A2) pnpm 版本 / modules 布局对齐 —— 插件市场「安装插件」的前置条件。
    // DSH 的 pluginManager 在 profile 目录直接 spawn `pnpm add <spec>`；pnpm 启动先跑
    // validateModules()，把 .modules.yaml 的 maxLength / nodeLinker / hoistPattern 与本次配置
    // 逐项比对，不符就直接抛错（连依赖解析都不做），表现为「任何插件都装不上」。
    // 这里**以现有布局为准**写 pnpm-workspace.yaml（pnpm 10+ 只认这个文件，写 .npmrc 无效），
    // 老 profile 不动 node_modules；仅 node_modules 缺失时才用 pnpm install 从 lockfile 恢复，
    // 且失败会整体回滚。见 scripts/dsh-profile-pnpm.mjs；安装器落地后应复用同一个入口。
    try {
      const check = ensureProfilePnpmLayout({ profileDir, dshRoot: DSH_ROOT, log })
      if (check.writes.length > 0) log(`profile pnpm 配置已对齐：${check.writes.join('、')}（版本 ${check.version ?? '未声明'}）`)
      if (check.rebuilt) {
        log(check.rolledBack
          ? `profile node_modules 已回滚到原布局：${check.reason}`
          : `profile node_modules 已复核/恢复（nodeLinker=${check.config.nodeLinker}、maxLength=${check.config.maxLength}），插件安装闭环可用`)
      }
      if (check.warning !== null) modError(`DSH profile "dasep" 的 pnpm 布局复核告警：${check.warning}。输出：\n${check.output}`)
      if (!check.ok) modError(`DSH profile "dasep" 的 pnpm 布局无法自动修复，插件安装可能失败；请检查 pnpm 是否可用。输出：\n${check.output}`)
    } catch (error) {
      modError(`DSH profile "dasep" 的 pnpm 布局检查异常：${error instanceof Error ? (error.stack ?? error.message) : String(error)}（不阻断启动）`)
    }
  } catch (error) {
    modError(`DSH profile "dasep" 装配失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  }

  // B) 依赖可解析层（all-packages 全量 link）
  const index = collectWorkspacePkgIndex()
  const wanted = all
  try {
    mkdirSync(WEB_PKGS_ANCHOR, { recursive: true })
  } catch (error) {
    modError(`创建 web 包锚目录失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    return
  }
  let linked = 0
  let skipped = 0
  let missing = 0
  for (const name of wanted) {
    const short = name.slice('@deepseek-ai/'.length)
    const linkPath = join(WEB_PKGS_ANCHOR, short)
    try {
      if (existsSync(join(linkPath, 'package.json'))) {
        skipped++
        continue
      }
      const target = index.get(name)
      if (!target) {
        missing++
        modError(`workspace 索引未找到包：${name}（vendor packages 结构变化？后续功能引用会 404）`)
        continue
      }
      if (process.platform === 'win32') {
        execSync(`cmd /c mklink /J "${linkPath}" "${target}"`, { stdio: 'pipe' })
      } else {
        symlinkSync(target, linkPath, 'dir')
      }
      linked++
    } catch (error) {
      modError(`链接 web 依赖包失败：${name}（${error instanceof Error ? (error.stack ?? error.message) : String(error)}）`)
    }
  }
  log(`DSH web 依赖闭包装配：all-packages 候选 ${wanted.length} 个；已就位 ${skipped}、新链接 ${linked}、索引缺失 ${missing}`)
}

/**
 * dev 运行时配置目录：生产也是这个目录（~/.dasep/config）。
 * dev 通过「仓库 config/ → 此目录」幂等拷贝，让运行时写入（如 plugin override）
 * 落到用户目录、不污染仓库 git 树。
 */
const RUNTIME_CONFIG_DIR = join(homedir(), '.dasep', 'config')

/**
 * dev 运行时配置拷贝：把仓库 `config/` 的「平台全局配置」幂等拷贝到
 * {@link RUNTIME_CONFIG_DIR}（生产侧由安装器做同样拷贝，见 CHECKLIST.md §B）。
 *
 * 拷贝范围（与 IConfigService 读取范围一致）：
 *   - `config/app.json` —— 平台全局只读配置（saas.baseUrl 等）
 *   - `config/permission-matrix.json` —— 三档权限能力边界矩阵（平台策略，非插件私有；
 *     消费方是 DSH 进程内的 dasep-skill-guard 与 dasep-prompt，故不挂在任何插件 cordis.yml 下）
 *   - `config/tool-intent.json` —— 副作用门词表（dasep-tool-intent-guard 读运行期目录；
 *     用户可改运行期副本，改代码缺省时经本播种合并补入新键）
 *   - `config/plugins/*.json` —— 插件稀疏覆盖（运行时 writePluginOverride 写入此处）
 *
 * 排除项：
 *   - `*.example.json` —— 模板样例，不进入运行时
 *   - 非 `.json` 文件（README 等）
 *   - `dsh-web-pkgs.json` —— DSH 内部依赖清单，不属于 IConfigService，不拷
 *
 * 合并语义（**合并覆盖**，见 CHECKLIST.md §B）：
 *   - 目标不存在 → 直接播种；
 *   - 目标已存在 → 用 `mergeConfigDefaults` **深合并**（用户/运行期已有值优先、新增默认键补入），
 *     有变化才写回。这样重装 / 升级既能补进新配置项，又不会吃掉已有改动；
 *   - JSON 解析失败 / 非对象 → 跳过不碰（读取侧本就有降级）。
 * ⚠️ 例外：`tool-intent.json` 用**纯播种**（`seedOnce`：已存在 → 完全不动）。词表是用户地盘，
 *     仓库模板只是首次安装的默认值，升级/重装不得触碰用户改过的运行期副本。
 * 注意：prod 侧由安装器做同样拷贝（同一 `mergeConfigDefaults`）；库侧 `ensureConfigFiles()`
 * 亦采用同一合并语义，两处口径一致。
 */
function ensureRuntimeConfig() {
  try {
    mkdirSync(RUNTIME_CONFIG_DIR, { recursive: true })
    mkdirSync(join(RUNTIME_CONFIG_DIR, 'plugins'), { recursive: true })
  } catch (error) {
    modError(`创建运行时配置目录失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    return
  }

  const srcRoot = join(ROOT, 'config')
  if (!existsSync(srcRoot)) {
    log(`仓库 config/ 不存在，跳过运行时配置拷贝（${srcRoot}）`)
    return
  }

  let seeded = 0
  let merged = 0
  let unchanged = 0
  const seed = (rel) => {
    const src = join(srcRoot, rel)
    const dst = join(RUNTIME_CONFIG_DIR, rel)
    if (!existsSync(src)) return
    try {
      const template = readFileSync(src, 'utf8')
      if (!existsSync(dst)) { writeFileSync(dst, template, 'utf8'); seeded++; return }
      // 合并覆盖：新增默认键补入，用户/运行期已有值优先；解析不了就跳过（不碰）
      const before = readFileSync(dst, 'utf8')
      const mergedText = JSON.stringify(mergeConfigDefaults(JSON.parse(template), JSON.parse(before)), null, 2) + '\n'
      if (mergedText === before) { unchanged++; return }
      writeFileSync(dst, mergedText, 'utf8')
      merged++
    } catch {
      unchanged++ // 任一文件非 JSON / 不可读 → 保持原样，交给读取侧降级
    }
  }
  /**
   * 纯播种：目标不存在 → 写入模板；**已存在 → 完全不动**（不合并、不补键、不覆盖）。
   * 用户改过的运行期副本就是权威，仓库模板升级不触碰用户文件
   * （2026-10-17 用户明确要求：这些文件只要存在了就不要覆盖）。
   */
  const seedOnce = (rel) => {
    const src = join(srcRoot, rel)
    const dst = join(RUNTIME_CONFIG_DIR, rel)
    if (!existsSync(src)) return
    try {
      if (existsSync(dst)) { unchanged++; return }
      writeFileSync(dst, readFileSync(src, 'utf8'), 'utf8')
      seeded++
    } catch {
      unchanged++
    }
  }

  // app.json：平台全局只读配置（saas.baseUrl 等）
  seed('app.json')

  // permission-matrix.json：三档权限能力边界矩阵（平台策略）
  seed('permission-matrix.json')

  // tool-intent.json：副作用门词表（写类工具意图拦截，dasep-tool-intent-guard 读运行期副本）。
  // 纯播种：已存在绝不覆盖（用户改词表 = 改这份运行期副本，仓库模板只是首次安装的默认值）。
  seedOnce('tool-intent.json')

  // plugins/*.json：插件稀疏覆盖（运行时 writePluginOverride 写入目标目录）
  const pluginsSrc = join(srcRoot, 'plugins')
  if (existsSync(pluginsSrc)) {
    for (const name of readdirSync(pluginsSrc)) {
      if (!name.endsWith('.json')) continue
      if (name.endsWith('.example.json')) continue
      seed(join('plugins', name))
    }
  }

  // market/*.json：市场内置商品模板（dasep-employee 后端 seedMarketTemplatesFromConfig 读
  // 运行时目录 ~/.dasep/config/market/digital-employees.json；生产由安装器做同样拷贝）。
  // 不拷贝会静默跳过 seed，市场页「内置模板」一张卡都不显示。
  const marketSrc = join(srcRoot, 'market')
  if (existsSync(marketSrc)) {
    mkdirSync(join(RUNTIME_CONFIG_DIR, 'market'), { recursive: true })
    for (const name of readdirSync(marketSrc)) {
      if (!name.endsWith('.json')) continue
      if (name.endsWith('.example.json')) continue
      seed(join('market', name))
    }
  }

  log(`运行时配置合并：新播种 ${seeded}、合并覆盖 ${merged}、无变化 ${unchanged} → ${RUNTIME_CONFIG_DIR}`)
}

const guards = []

/** 模块级错误输出（装配阶段 logger 已就绪；独立模式/异常路径下 logger 可能为空）。 */
function modError(msg) {
  console.error(`[dev-all] ${msg}`)
  logger?.error(msg)
}

/** 模块级警告输出（预期内的装配提示，不视为失败）。 */
function modWarn(msg) {
  console.warn(`[dev-all] ${msg}`)
  logger?.warn(msg)
}

function log(msg) {
  console.log(`[dev-all] ${msg}`)
}

function runSync(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32', ...opts })
  if (res.status !== 0) {
    const detail = `${cmd} ${args.join(' ')} exit=${res.status} signal=${String(res.signal)} error=${res.error ? (res.error.stack ?? res.error.message) : 'none'}`
    if (logger) { console.error(`[dev-all] 命令失败：${detail}`); logger.error(`命令失败：${detail}`) }
    else console.error(`[dev-all] 命令失败（exit=${res.status}）: ${cmd} ${args.join(' ')}`)
    process.exit(1)
  }
}

/** 端口健康检查：返回 true 表示已有进程在监听（应跳过守护）。 */
function isPortListening(port, host = '127.0.0.1', timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = new net.Socket()
    const done = (ok, why = '') => {
      if (logger && !ok) logger.debug(`端口探测 ${host}:${port} 不可达（${why}）`)
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true, 'connected'))
    socket.once('timeout', () => done(false, 'timeout'))
    socket.once('error', (e) => done(false, e instanceof Error ? e.message : String(e)))
    socket.connect(port, host)
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 探测端口是否空闲（临时 server 试 listen；占用/出错返回 false）。 */
function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.once('error', () => resolve(false))
    probe.listen(port, host, () => probe.close(() => resolve(true)))
  })
}

/** 从 start 起顺延探测第一个空闲端口；耗尽抛错。 */
async function findFreePort(start, limit) {
  for (let p = start; p < start + limit; p++) {
    if (await isPortFree(p)) return p
  }
  throw new Error(`DSH 端口探测失败：${start}..${start + limit - 1} 均被占用`)
}

/**
 * 解析「是否已有可复用的 DSH 实例」：首选端口在监听，且 last-url.txt 指向的正是它
 * （⇒ 本机既有 DSH，而非别的程序占了端口）。命中返回该端口，否则 null。
 */
async function resolveReusableDshPort() {
  if (!(await isPortListening(DSH_PORT_PREFERRED))) return null
  const url = existsSync(LAST_URL_FILE) ? readFileSync(LAST_URL_FILE, 'utf8').trim() : ''
  try {
    const u = new URL(url)
    const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost'
    if (loopback && u.port !== '' && Number(u.port) === DSH_PORT_PREFERRED) return DSH_PORT_PREFERRED
  } catch { /* last-url 缺失/损坏 → 视为不可复用 */ }
  return null
}

/** 解析本次要用的 DSH 端口（可复用既有实例 → 否则从首选顺延探测空闲端口）。 */
async function resolveDshPort() {
  const reusable = await resolveReusableDshPort()
  if (reusable !== null) return reusable
  return findFreePort(DSH_PORT_PREFERRED, DSH_PORT_PROBE_LIMIT)
}

/**
 * 生成「运行时 overlay」：把 repo overlay 的 webserver `port:` 行换成实际端口后落盘，返回其路径。
 * 未匹配到 `port:` 行（或写入失败）时回退原路径并记错 —— 让 DSH 按 repo 值启动，而非静默跑错端口。
 */
function writeRuntimePatch(port) {
  const text = readFileSync(DSH_PATCH, 'utf8')
  // 用 test 判定「是否匹配」而非比较替换前后文本 —— 端口本就等于目标值时文本不变，
  // 用文本相等判失败会误报（曾经踩过）。
  const portLine = /^([ \t]*)port:[ \t]*\d+([ \t]*)$/m
  if (!portLine.test(text)) {
    modError(`运行时 overlay 生成失败：${DSH_PATCH} 未找到可替换的 \`port:\` 行，回退原 overlay`)
    return DSH_PATCH
  }
  const replaced = text.replace(portLine, `$1port: ${port}$2`)
    // 把 dasep-frontend.patch.yml 里的路径占位符换成实际项目路径（仓库文件不再写死绝对路径，
    // 换机器/clone 到别处也跟随 DESKTOP_DIR）。残留占位符会落到 overlay，DSH 加载即失败，
    // 故替换后校验。
    .replaceAll('{{DESKTOP_URL}}', pathToFileURL(DESKTOP_DIR).href)
    .replaceAll('{{DESKTOP_PATH}}', DESKTOP_DIR.replace(/\\/g, '/'))
  if (replaced.includes('{{DESKTOP')) {
    modError(`运行时 overlay 生成失败：${DSH_PATCH} 存在未替换的路径占位符，回退原 overlay`)
    return DSH_PATCH
  }
  try {
    mkdirSync(dirname(DSH_RUNTIME_PATCH), { recursive: true })
    writeFileSync(DSH_RUNTIME_PATCH, replaced, 'utf8')
  } catch (error) {
    modError(`写入运行时 overlay 失败（${error instanceof Error ? error.message : String(error)}），回退原 overlay`)
    return DSH_PATCH
  }
  return DSH_RUNTIME_PATCH
}

/**
 * 等待 DSH 就绪：① 实际端口（{@link DSH_PORT}）已监听；② last-url.txt 已捕获到新 token（非启动前旧值）。
 * DSH 冷启动（pnpm dsh + tsx 全量加载）约 20-40s；就绪前不拉起桌面壳，避免窗口打开即 502。
 */
async function waitForDshReady({ timeoutMs = 90_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  const prevUrl = existsSync(LAST_URL_FILE) ? readFileSync(LAST_URL_FILE, 'utf8').trim() : ''
  let sawPort = false
  while (Date.now() < deadline) {
    if (await isPortListening(DSH_PORT)) {
      sawPort = true
      const now = existsSync(LAST_URL_FILE) ? readFileSync(LAST_URL_FILE, 'utf8').trim() : ''
      if (now !== '' && now !== prevUrl) return { ok: true, reason: '' }
      if (now !== '') {
        // 端口就绪但 last-url 仍是旧 token（外部实例 / 捕获延迟）——不阻塞，代理会自行重试
        return { ok: true, reason: 'last-url 未更新（外部 DSH 或捕获延迟）' }
      }
    } else {
      await sleep(1500)
    }
  }
  return { ok: false, reason: sawPort ? 'last-url 一直未捕获到 token' : `端口 ${DSH_PORT} 始终未监听` }
}

let logger
let store

async function main() {
  // 0) 先保证契约层 / 存储层 / 守卫层已构建（增量编译很快），日志体系才可用
  log('构建 dasep-common / dasep-storage / dasep-core …')
  runSync('node', ['node_modules/typescript/bin/tsc', '-p', 'dasep-common/tsconfig.json'], { cwd: ROOT })
  runSync('node', ['node_modules/typescript/bin/tsc', '-p', 'dasep-storage/tsconfig.json'], { cwd: ROOT })
  runSync('node', ['node_modules/typescript/bin/tsc', '-p', 'dasep-core/tsconfig.json'], { cwd: ROOT })

  // 0.25) 先刷新各模块后端产物：宿主（dasep-module-backend）import 的是**编译产物**
  //       （plugin.manifest.yml 的 backend.dist/entryFile），改 backend 源码后不重新
  //       tsc，运行时仍加载旧 dist —— 症状是「改了代码、重启 dev:all 行为却没变」。
  //       见 scripts/build-module-backends.mjs（跳过无 backend 块 / 非 nodejs 的模块）。
  log('构建各模块后端产物（build-module-backends）…')
  runSync('node', [join(ROOT, 'scripts', 'build-module-backends.mjs')], { cwd: ROOT })

  // 日志：~/.dasep/logs/<日期>/app.log（scope=dev-all.*），控制台同步
  store = createFileLogStore({ logRoot: getLogRoot() })
  logger = createLogger(store, 'dev-all')
  initDefaultLogger(logger) // 本进程内库代码（dasep-core 等）缺省回落这里（写文件）
  log = (msg) => { console.log(`[dev-all] ${msg}`); logger.info(msg) }
  const logError = (msg) => { console.error(`[dev-all] ${msg}`); logger.error(msg) }

  // 独立模式：只装配 DSH 环境（profile 重建 + session 三包链接），不启动任何进程。
  if (process.argv.includes('--ensure-dsh-env')) {
    ensureDshEnvironment()
    ensureRuntimeConfig()
    log('DSH 环境装配完成（--ensure-dsh-env 独立模式，不启动进程）。')
    return
  }

  logger.info(`dev-all 启动，DSH 数据目录=${DSH_HOME}`)

  // 0.5) 运行时配置拷贝（仓库 config/ → ~/.dasep/config，幂等），须在启动宿主/DSH 前完成
  ensureRuntimeConfig()

  // 0.75) 先刷新 dasep-modules 各模块的前端产物：壳 build:web 只是把模块「已编译的 dist」
  //       递归拷进 dist/modules/，不编译模块源码；改模块前端（dasep-modules/*/frontend）后
  //       必须重构建 dist，否则壳加载的是旧产物 —— 见 scripts/build-module-frontends.mjs。
  log('构建各模块前端产物（build-module-frontends）…')
  runSync('node', [join(ROOT, 'scripts', 'build-module-frontends.mjs')], { cwd: ROOT })

  // 1) 再出最新前端产物（DSH 托管的是 dist，必须先 build:web）
  log('构建前端产物（build:web）…')
  runSync('pnpm', ['--dir', DESKTOP_DIR, 'build:web'])

  // 1.5) dasep 宿主（host：装配 ctx 服务 + 挂载 dasep.patch.yml 全部插件 + 初始化编排）。
  //      node 22 直接跑 .ts 源码（host 的相对 import 全带 .ts 后缀），无需编译。
  log('启动 dasep 宿主（host：装配服务 + 挂载 36 插件 + 初始化）…')
  const host = new ProcessGuard({
    name: 'dasep-host',
    command: 'node',
    // --disable-warning：Node 直接跑 .ts（start-host.ts 用 ESM 语法但仓库未声明 module type），
    // 会先按 CJS 解析失败再转 ESM 并打 MODULE_TYPELESS_PACKAGE_JSON 警告（纯性能/噪音）。
    // 不把 "type":"module" 加到根 package.json —— 那会让 scripts/*.js 与 tests/*.ts（现按 CJS）全改 ESM，
    // 风险大于收益；只在本进程精准抑制这一个警告。
    args: ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', join(ROOT, 'host', 'bin', 'start-host.ts')],
    cwd: ROOT,
    // 必须 spread process.env：否则 shell 里 `$env:DASEP_*` 这些开关（如 DASEP_SHOW_BUILTIN_PLUGINS）
    // 传不进 host 子进程，host 端读 env 的功能（插件市场显示内置插件等）永远拿不到值。
    env: { ...process.env, DASEP_ENV: 'dev' },
    restart: { maxRestarts: 3, backoffMs: 1000 },
    logger: logger.child('dasep-host'),
    onLine: consoleMirror('dasep-host', logger.child('dasep-host')),
  })
  host.start()
  guards.push(host)

  // 2) DSH 环境装配（profile 重建 + session 三包链接，幂等）→ 再启动 DSH 托管进程
  ensureDshEnvironment()

  // 2.4) pi-ai thinking 回传剥离补丁（token 成本优化 · 方案 3）：
  //      在 DSH 进程启动前对 vendor 编译产物（llm-pi-ai/lib/index.js）做幂等文本补丁，
  //      让历史 reasoning 不再作为 thinking 回传计费。失配 fail-open（warn 不阻塞），
  //      开关 DASEP_STRIP_THINKING=0 跳过。复用已有 DSH 实例时对已加载进程无效，
  //      但下次重启自动生效 —— 统一在这里执行，不分支。
  patchPiAiReplay()

  // 2.45) pi-ai reasoning effort 不支持降级补丁（2026-10-16 · intern-s1 UNSUPPORTED_REASONING_EFFORT）：
  //      模型不支持某档时不再抛错，去掉 effort 正常调用（支持的档仍原样传递）。幂等、fail-open，
  //      开关 DASEP_EFFORT_FALLBACK=0 跳过。与 thinking 剥离同批执行，重启 DSH 生效。
  patchPiAiEffort()

  // 2.47) shell 删除改道回收站（2026-10-19）：
  //      harness 的 fs 工具集没有 delete（只有 read/read_image/write/edit），删文件只能走 shell；
  //      而 tools/pre-execute 的 arguments 是 readonly、改不了命令，插件层无法把 rm 变成回收站。
  //      于是在 pwsh-local/lib/index.js 的 argv() 里注入一段 PowerShell preamble，用同名函数
  //      覆盖 Remove-Item（别名 rm/del/erase/rd 一并命中），删除全部走 Recycle Bin。
  //      幂等、fail-open，开关 DASEP_TRASH_PATCH=0 跳过。重启 DSH 生效。
  patchShellTrash()

  // 2.48) 越界写「一次就弹审批」（2026-11-04）：
  //      vendor 的升级审批要求模型自己带 sandbox_permissions + justification，且必须「严格更宽」；
  //      实测模型会连续 4 次撞墙（漏参数 / 裸调用 / 同档重试 / 最后才给 danger-full-access）。
  //      补丁后 write/edit 吃到 FS_SANDBOX_DENIED 就地发起一次危险模式审批：批准即用升级策略重试，
  //      拒绝则把拒绝文案返回（同一目标不再重复弹窗）。幂等、fail-open，开关 DASEP_FS_AUTO_ESCALATE=0。
  //      重启 DSH 生效。
  patchFsAutoEscalate()

  // 2.5) DSH 托管进程（带守卫，崩溃自动重启）
  //      端口：首选 18818；被占用则顺延探测空闲端口。已有可复用实例（首选端口在监听 且
  //      last-url 指向它）时跳过守护，复用现有实例。
  const reusablePort = await resolveReusableDshPort()
  if (reusablePort !== null) {
    DSH_PORT = reusablePort
    const pid = findPidOnPort(DSH_PORT)
    if (pid !== null) externalPids.push(pid)
    log(`127.0.0.1:${DSH_PORT} 已有 DSH 在运行（pid=${String(pid)}）—— 跳过守护（使用现有实例；会话退出时会一并停止该实例）`)
    // ⚠️ 复用 = 跑的是**旧进程**里的 vendor 代码。磁盘上的 patch-*.mjs 产物（shell 删除改道
    // 回收站、pi-ai effort）只在进程启动时加载一次，对已运行的实例完全无效。
    // 症状很隐蔽：「我明明重启了 dev:all，为什么行为没变」。要真正生效必须先结束该 pid。
    log(`⚠️ 复用现有实例 ⇒ 本次启动的 vendor 补丁（patch-shell-trash / patch-pi-ai-effort）不会作用于它；需要生效请先结束进程 pid=${String(pid)} 再重跑 dev:all`)
  } else {
    DSH_PORT = await findFreePort(DSH_PORT_PREFERRED, DSH_PORT_PROBE_LIMIT)
    if (DSH_PORT !== DSH_PORT_PREFERRED) {
      log(`127.0.0.1:${DSH_PORT_PREFERRED} 已被占用，DSH 顺延到空闲端口 127.0.0.1:${DSH_PORT}`)
    }
    const dshPatch = writeRuntimePatch(DSH_PORT)
    log(`启动 DSH 托管进程（127.0.0.1:${DSH_PORT}，崩溃自动重启；overlay=${dshPatch}）…`)
    const dsh = new ProcessGuard({
      name: 'dasep-dsh',
      command: 'pnpm',
      args: ['dsh', '--profile', 'dasep', '--patch', dshPatch],
      cwd: DSH_ROOT,
      // DASEP_CONFIG_DIR：DSH 插件（dasep-tools 工具 API）读它定位 config/app.json（saas.baseUrl 等）。
      // 指向运行时拷贝目录 ~/.dasep/config（dev-all 已把仓库 config/ 幂等拷入），不读仓库目录。
      // DASEP_TRASH_TRACE=1：回收站补丁的双端探针开关（trash-argv.log / trash-ps.log），
      // 排障期常开；定位完成后可去掉（patch-shell-trash.mjs / dasep-trash-preamble.ps1 尾部注释）。
      env: { ...process.env, DSH_HOME, DASEP_CONFIG_DIR: RUNTIME_CONFIG_DIR, DASEP_SKILL_PACK_DIR: join(DESKTOP_DIR, 'assets'), DASEP_TRASH_TRACE: '1' },
      restart: { maxRestarts: 8, backoffMs: 1000 },
      logger: logger.child('dasep-dsh'),
      // 捕获 DSH 启动打印的 token URL（形如 `dasep-frontend: http://127.0.0.1:<port>/?token=...`，<port>
      // 为本次实际端口），写入 ~/.dasep/dsh/last-url.txt，供 Vite 代理 / 脚本读取（页面与 DSH 同源该端口）。
      onLine: (stream, line) => {
        const clean = line.replace(/\x1b\[[0-9;]*m/g, '')
        // qqbot 等插件会往 stdout 打 ASCII 二维码（Unicode 块元素 █▄▀…，约 25 行一块），
        // 终端里糊成一大片还没法扫（真二维码走 UI 弹窗）。这里把这类「二维码美术行」整行
        // 丢弃（不回显终端、不落日志）；保留下方提示文字和 https:// 链接行（用户可手动开浏览器扫码）。
        if (/[█▄▀▌▐▖▗▘▝▙▚▛▜▞▟]/.test(clean)) return
        const prefixed = `[dasep-dsh] ${clean}`
        if (stream === 'stderr') console.error(prefixed)
        else console.log(prefixed)
        if (logger !== undefined) {
          if (stream === 'stderr') logger.warn(clean)
          else logger.info(clean)
        }
        if (stream === 'stdout' && clean.includes('token=')) {
          const m = clean.match(/https?:\/\/\S+/)
          if (m !== null) {
            try {
              writeFileSync(LAST_URL_FILE, m[0].trim() + '\n', 'utf8')
              log(`已捕获 DSH 访问地址 → ${LAST_URL_FILE}`)
            } catch (error) {
              modError(`写入 DSH 访问地址失败（${error instanceof Error ? (error.stack ?? error.message) : String(error)}）`)
            }
          }
        }
      },
    })
    dsh.on('giveup', () => logError('DSH 连续崩溃超过上限，已放弃自动重启（检查 patch/配置后重启 dev:all）'))
    dsh.start()
    guards.push(dsh)
  }

  // 3) dasep-desktop 壳（tauri dev；不自动重启，退出即收尾）
  //    先等 DSH 就绪（冷启动约 20-40s），否则窗口打开后 /api 代理会 502；
  //    DSH 已监听 + last-url.txt 已捕获到新 token 才算就绪。
  const ready = await waitForDshReady({ timeoutMs: 90_000 })
  if (!ready.ok) logError(`等待 DSH 就绪超时${ready.reason !== '' ? `（${ready.reason}）` : ''}——仍启动桌面壳，若 /api 502 请检查 DSH 状态后刷新`)
  // 启动前清残留：上一次 tauri dev 若非正常退出（典型是 vite/beforeDevCommand 报错），
  // cargo 起的 dasep-desktop.exe 会变成孤儿继续跑，新实例被 tauri-plugin-single-instance
  // 直接顶掉（立刻 exit 0）→ dev-all 以为「壳退出」→ 连坐停掉 host + DSH。
  // 症状就是「启动后窗口闪一下/没反应，整套又全停了」。
  killResidualDesktopApp('启动桌面壳前')
  // 为什么不再直接 `pnpm dev`（tauri dev）：
  // tauri dev 起的是 `src-tauri\target\debug\dasep-desktop.exe`，这个**具体路径**在本机被外部
  // 安全策略钉成 LOW(0x1000) 低完整性进程 → 托盘图标注册成功但永远不显示（UIPI 丢弃
  // Shell_NotifyIcon），打开的浏览器也是 Low、读不到 profile 起来就死 → 用户看到「点了没反应」。
  // 对照实测：同一份 exe 复制到 `target\dbg-copy\`、`dist-test\`、`%TEMP%` 都是 MEDIUM，托盘与
  // 浏览器都正常。所以改由 dev-desktop-medium.js：仍编到原 target（保持增量速度），
  // 再把 exe 复制到 `dasep-desktop\.devbuild\` 并以副本启动 → 进程是 MEDIUM。
  log('启动 dasep-desktop 壳（Vite + Rust 以 MEDIUM 副本启动）…')
  const desktop = new ProcessGuard({
    name: 'dasep-desktop',
    command: process.execPath,
    args: [join(ROOT, 'scripts', 'dev-desktop-medium.js')],
    cwd: ROOT,
    restart: { maxRestarts: 0 },
    logger: logger.child('dasep-desktop'),
    // 关键：壳（tauri dev / cargo）输出必须回显，否则 Rust 编译错误只落日志文件，
    // 终端安静 → 表现为「点了没反应 / 运行不起来又没有任何错误信息」。
    onLine: consoleMirror('dasep-desktop', logger.child('dasep-desktop'), { stripProgress: true }),
  })
  desktop.on('exit', async () => {
    log('桌面壳已退出，正在停止其余子进程 …')
    await stopAll()
    // stopAll 只按「pnpm 的 pid + 进程树」杀：tauri dev 自己退出（beforeDevCommand 失败）时
    // 树已断，cargo 起的 exe 杀不到 → 再按镜像名补一刀，避免留下孤儿窗口挡住下次启动。
    killResidualDesktopApp('桌面壳退出后')
    log('全部子进程已停止（host / DSH / 桌面壳）。')
    process.exit(0)
  })
  desktop.start()
  guards.push(desktop)

  log(`全部已拉起：宿主(dasep-host) + DSH(dasep-dsh, ${DSH_PORT}) + 桌面壳(dasep-desktop)。Ctrl+C 停止全部；日志见 ~/.dasep/logs/<日期>/app.log（scope 分列）。`)
}

/**
 * 让子进程（host / 桌面壳）的输出**同时**回显到终端与日志文件。
 *
 * 为什么需要：ProcessGuard 未传 onLine 时只把输出写进 logger（= 日志文件），
 * 终端一片安静 —— 于是 Rust / 前端编译失败会表现成「运行不起来，还没有错误信息」，
 * 排障时只能去翻 ~/.dasep/logs/<date>/app.log。dsh 守卫此前显式 console.log 才有输出。
 *
 * @param name          终端前缀（如 dasep-desktop）
 * @param logger        落盘用的 logger（可为 undefined）
 * @param stripProgress 丢弃 cargo 的 `Building [===>] n/m: xxx` 进度片段（\r 原地刷新会把
 *                      多次刷新攒进同一「行」，不过滤会刷屏并淹没真正的错误）
 */
function consoleMirror(name, logger, { stripProgress = false } = {}) {
    // cargo 带 --color always，行里夹 ANSI（如 `\x1b[1m\x1b[96m Building\x1b[0m [==>] 3/9: x`），
    // 不先去色进度正则就匹配不上；去色同时也让落盘日志干净。
    const ANSI_RE = /\u001b\[[0-9;]*m/g
    const clean = (s) => {
        const plain = s.replace(ANSI_RE, '')
        if (stripProgress) {
            const leftover = plain.replace(/Building \[[^\]]*\]\s*\d+\/\d+:\s*\S*/g, '')
            if (leftover.trim() === '') return ''
        }
        return plain.replace(/\s{2,}/g, ' ').trim()
    }
    return (stream, line) => {
        for (const seg of line.split('\r')) {
            const l = clean(seg)
            if (l === '') continue
            const prefixed = `[${name}] ${l}`
            if (stream === 'stderr') console.error(prefixed)
            else console.log(prefixed)
            if (logger !== undefined) {
                if (stream === 'stderr') logger.warn(l)
                else logger.info(l)
            }
        }
    }
}

/**
 * 结束残留的桌面壳进程（仅 Windows，按镜像名 `dasep-desktop.exe` + 进程树 /F）。
 *
 * 为什么需要：`tauri dev` 的 Rust 窗口是 `cargo run` 起的子进程，**不在** pnpm 的进程树里
 * 长期存活 —— 一旦 tauri dev 自己退出（最常见：`beforeDevCommand` 里的 vite 挂掉，
 * 报 `The "beforeDevCommand" terminated with a non-zero status code`），exe 就变孤儿：
 * 窗口还开着、单实例锁还占着。下次 `pnpm dev:all` 起的新壳会被 single-instance 插件
 * 立刻顶掉（exit 0），dev-all 判定「桌面壳已退出」→ 连坐停掉 host 与 DSH。
 *
 * 只按名字杀：这是开发脚本，target/debug 的壳本来就该由 dev-all 独占。
 * @returns 实际结束的进程数（0 = 本来就没有）
 */
function killResidualDesktopApp(reason) {
  if (process.platform !== 'win32') return 0
  const list = spawnSync('tasklist', ['/FI', 'IMAGENAME eq dasep-desktop.exe', '/FO', 'CSV', '/NH'], {
    encoding: 'utf8',
    windowsHide: true,
  })
  const count = String(list.stdout ?? '')
    .split(/\r?\n/)
    .filter((line) => line.toLowerCase().includes('dasep-desktop.exe')).length
  if (count === 0) return 0
  spawnSync('taskkill', ['/IM', 'dasep-desktop.exe', '/T', '/F'], { windowsHide: true })
  log(`${reason}：已结束 ${count} 个残留的 dasep-desktop.exe（tauri dev 异常退出留下的孤儿）`)
  return count
}

let stopAllStarted = false
async function stopAll() {
  if (stopAllStarted) return
  stopAllStarted = true
  await Promise.all(guards.map((g) => g.stop().catch((error) => {
    const msg = `停止子进程失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
    console.error(`[dev-all] ${msg}`)
    logger?.error(msg)
  })))
  // 外部复用的实例（如启动前已在跑的 DSH）也要一并停止，保证「关桌面 = 全部退出」
  for (const pid of externalPids) {
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
      } else {
        process.kill(pid, 'SIGTERM')
      }
      log(`已停止外部实例 pid=${pid}（复用占用）`)
    } catch (error) {
      const msg = `停止外部实例失败 pid=${pid}：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
      console.error(`[dev-all] ${msg}`)
      logger?.error(msg)
    }
  }
  await store?.dispose().catch((error) => {
    console.error(`[dev-all] 日志存储关闭失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  })
}

process.on('SIGINT', async () => {
  log('收到 Ctrl+C，正在停止全部子进程 …')
  await stopAll()
  process.exit(0)
})
process.on('SIGTERM', async () => {
  log('收到 SIGTERM，正在停止全部子进程 …')
  await stopAll()
  process.exit(0)
})

// 工具入口：`node scripts/dev-all.js --print-dsh-port` —— 解析本次要用的 DSH 端口、生成运行时
// overlay，并把端口打到 stdout（不启动任何进程）。用于验证「首选 18818 / 被占用顺延 / 既有实例复用」。
if (process.argv.includes('--print-dsh-port')) {
  resolveDshPort()
    .then((port) => {
      const patch = writeRuntimePatch(port)
      if (patch !== DSH_PATCH) console.error(`[dev-all] 运行时 overlay → ${patch}`)
      process.stdout.write(`${port}\n`)
      process.exit(0)
    })
    .catch((error) => {
      console.error(`[dev-all] 解析 DSH 端口失败：${error instanceof Error ? error.message : String(error)}`)
      process.exit(1)
    })
// 独立入口：`node scripts/dev-all.js --ensure-dsh-env` —— 只做 DSH 环境装配（profile 重建 +
// session 三包链接），不启动任何进程；用于「删掉 ~/.dasep 后 / 换机器后」的恢复与验证。
} else if (process.argv.includes('--ensure-dsh-env')) {
  main().catch(async (error) => {
    console.error('[dev-all] DSH 环境装配失败：', error)
    logger?.error(`DSH 环境装配失败：${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    await store?.dispose()
    process.exit(1)
  })
} else {
  main().catch(async (error) => {
    console.error('[dev-all] 启动失败：', error)
    logger?.error(`启动失败：${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    await store?.dispose()
    process.exit(1)
  })
}
