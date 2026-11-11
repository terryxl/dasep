# DASEP 权限模型：目标矩阵 · 现状 · 差距 · 改动清单

> 状态：**P0 + P1 + P2(B1) + P3-配置/落地 + P3-hide + P7 已落地**；**P3a 的命令策略待产品拍板**、**P4 / P5 / P6 未做**；**业务权限（E0–E6）为讨论稿，且按 2026-10-13 口径「云端先不做」**
> 目标：① 把「三档权限」（**系统权限**）对齐到 Codex CLI 式的 `sandbox mode × approval policy` 双轴模型；② 厘清它与**业务权限**（`rbac` / `entitlement` / `approval` / `guardrail`，云端 A 类策略）在**同一条模型调用链**上如何合流，并列差距与改动清单。
> 范围：本文档管**系统权限**（本地 B 类、三档能力边界）与**两者的合流规则**；业务权限各域的策略语义归 [`plugin.zh.md`](./plugin.zh.md)（§0.2 / §1.5 / §1.7 / §1.8），插件实现归各插件 README。

---

## 0. 落地进度（2026-10-13）

| 项 | 内容 | 状态 |
|---|---|---|
| **P0** | 只读档 `ask` → `{kind:'deny'}` 硬拦；退役只读场景 turn-grant；提示词删 "or approve" | ✅ 已落地 |
| **P1** | 修三处文档/实现漂移 + 浮层「禁止读写」→「禁止写入/修改」 | ✅ 已落地 |
| **P2 (B1)** | 恢复 `fs-sandbox` 真围栏（撤掉「禁用 fs-sandbox + insert fs-local」）；提示词改为「区内直接写、区外带成对参数申请」 | ✅ 已落地 |
| **P3** | 命令白名单 + 联网默认禁 | 🟡 分类已生效（危险 / 联网命令 → `ask`）；*是否保留询问*待产品拍板 |
| **P3-配置** | 三档能力边界落成**机器可读配置文件** `config/permission-matrix.json`（决策矩阵的代码侧真源） | ✅ 已落地 |
| **P3-落地** | 配置被**代码消费**：`dasep-skill-guard` 的 `tools/pre-execute` 拦截改读矩阵（工具分组 / 命令分类 / 保护路径 → `allow`·`deny`·`ask`）；`ask` 复用现有授权弹条（同一通道）；`dasep-prompt` 文案与三档行为对齐 | ✅ 已落地（2026-10-13，详见 §8） |
| **P3-hide** | `hide` 决策**真正执行**：`agent.ctx.tools.restrict({deny})` 把该档 hide 的工具从模型可见清单摘除；切档时 lift 重挂；失败回落硬拒 | ✅ 已落地（2026-10-13，详见 §8.6） |
| **P4** | 授权粒度（这一次 / 一直允许） | ⬜ 未做（**目录类不可实现**，见 §4 硬约束） |
| **P5** | 保护路径（`.git/`、`.dasep/`）强制只读 | ⬜ 未做 |
| **P6** | 档位收敛到 `ctx.sandboxPolicy` 单一事实源 | ⬜ 未做 |
| **P7** | `dev-all.js` 跳过表补 `pwsh-sandbox` / `bash-sandbox` | ✅ 已落地 |

⚠️ 生效条件：P0/P2 涉及 `host/*.ts`（`file://` 直读源码）+ skill-guard `dist` → **必须重启 DSH**；preset→profile 由 `--ensure-dsh-env` 重生成。前端走 HMR。

### 0.2 业务权限合流（E 系列 · 讨论稿，全部未落地）

> **范围声明（2026-10-13 用户口径）**：**云端（业务权限 E 系列）本轮先不做**。已写下的设计稿**保留**，
> 但**不写代码**；先把**本地三档系统权限**做对——四类集中操作 **✅ 自动放行 / 🟡 弹授权 / 🟥 硬拦 /
> 👻 隐藏** 全部由 `config/permission-matrix.json` 驱动（见 §8）。

| 项 | 内容 | 状态 |
|---|---|---|
| **E0** | 统一**决策融合点**：多源决策（系统权限 + `rbac` / `entitlement` / `approval` / `guardrail`）→ meet 合并 → **单决策 / 单审批** | ⬜ 讨论稿（§7） |
| **E1** | 工具层接 `ctx.dasepRbac.canUse(kind, name)`（skill / connector / prompt / agent-pack），未就绪 fail-closed | ⬜ 未做（代码里仅 TODO） |
| **E2** | **装配期裁剪**（`filterVisible` → `system-prompt/assemble` + 工具 / schema 注册） | ⬜ 未做 |
| **E3** | 云端服务（云端 RCP / 平台托管资产）**服务端二次校验** | ⬜ 未做 |
| **E4** | HIL 审核（`plugin.zh.md` §1.8 四层粒度）接入**同一条** approval 通道 | ⬜ 未做 |
| **E5** | `entitlement` 配额（模型调用前 / 知识库摄取前） | ⬜ 未做 |
| **E6** | `guardrail` 出网白名单 + 零存储断言 | ⬜ 未做 |

详见 **§7**（讨论稿：两条轴、五个决策源、三个作用层次、合流铁律）。

> **§7 的「组织层级 · 资源分类 · 安装闸门 · 云端 MCP 聚合」四个缺口已单独成文**：
> [`unified-permission-rbac.zh.md`](./unified-permission-rbac.zh.md)（RB 系列），
> 内含：主体模型（商户→部门→个人三层 + 团队=角色组标签）、两层授权求解（§2.3 纯函数伪码）、
> 资源分类与契约缺口（`operation` kind 等待决项）、安装即审批 + 首次使用再确认、
> 云端逐工具 MCP 授权与三条硬约束。**本文 §7 仍是"合流铁律"的唯一权威**，RB 文只补它缺的那一半。

---

## 1. 目标模型

### 1.1 两条正交的轴

Codex CLI 把「权限」拆成两条**互相独立**的配置：

- **能力轴 `sandbox_mode`** —— 技术上能碰什么：`read-only` / `workspace-write` / `danger-full-access`
- **同意轴 `approval_policy`** —— 什么时候必须先问：`never` / `on-request`（越界才问）/ `untrusted`（白名单外必问）

dasep 目前把两条轴焊进「三档」UI。**建议保留三档 UI，但内部按两条轴理解**，否则会出现「档位说只读、行为却能写」这类自相矛盾。

### 1.2 目标矩阵

| | 读文件 | 写·工作目录内 | 写·工作目录外 | 跑命令 | 联网 |
|---|---|---|---|---|---|
| **只读** | 自动 | **硬拦** | **硬拦** | **硬拦** | **硬拦** |
| **工作空间写入**（默认） | 自动 | 自动 | **需授权** | **白名单直放 · 其余需授权** | **默认禁 · 需授权** |
| **完全访问** | 自动 | 自动 | 自动 | 自动 | 自动 |

配套规则（Codex 的做法，建议采纳）：

- **保护路径**：即使在工作目录内，`.git/`、`.dasep/`（agent 自己的配置）也强制只读 —— 防 agent 改坏版本控制状态或自己的权限配置。
- **目录外"读"不拦**，只有"写"受工作目录限制。
- **切到「完全访问」需二次确认**；该档下界面常驻醒目告警。

### 1.3 三档 × 操作类别：决策矩阵与机制映射

把「三档权限」展开成**每档对每类操作的行为**，并标注该行为**由哪条机制负责** —— 这是 P3（命令白名单 + 联网）与 P5（保护路径）的设计基准。

#### 决策矩阵

图例：✅ 自动放行 ｜ 🟡 需授权（弹审批条）｜ 🟥 硬拦（直接拒，不询问）

| 操作类别 | 只读 | 工作空间写入（默认） | 完全访问 |
|---|:--:|:--:|:--:|
| 读文件 | ✅ | ✅ | ✅ |
| 写 · 工作目录内 | 🟥 | ✅ | ✅ |
| 写 · 工作目录外 | 🟥 | 🟡 围栏拦 → 提权审批 | ✅ |
| 跑命令 · 只读类 | ✅（白名单） | ✅ | ✅ |
| 跑命令 · 写/构建类 | 🟥 | ✅（区内，围栏兜底） | ✅ |
| 跑命令 · 危险/不可逆 | 🟥 | 🟡（产品取舍，见 ②） | 🟡 |
| 跑命令 · 联网类 | 🟥 | 🟡（默认禁） | ✅ |
| 联网工具 `web_search` | ✅ | ✅ | ✅ |
| 联网工具 `web_fetch` | 🟥 | 🟡 | ✅ |
| 保护路径 `.git/`、`~/.dasep/` ★ | 🟥 | 🟡（强制只读） | 🟡（**唯一保留的一道闸**） |

★ = 目前**完全未实现**（P5）；联网相关（P3a/P3b）亦未实现。**当前已落地的只有两格**：「只读硬拦」（P0）与「区外写 = 提权审批」（P2/B1）。

> 2026-11-04：`web_search` 已在 DSH 装配层关闭（`dasep-frontend.patch.yml` 顶层 `tool-web.search: false`）——该工具的检索实现是一次独立的 DeepSeek 官方 LLM 请求，需要 `DEEPSEEK_API_KEY`，而 dasep 自研前端的模型页只写 `<PROVIDER>_API_KEY`，装机后必缺这把 key。上表 `web_search` 三档 allow 保留为 **P1 接入自建检索源时的预留格**：工具未注册时矩阵不参与判定，故不改决策值、不动 18 类验收语料。`web_fetch` 走匿名 HTTP、零 key，保持可用。

#### 配置表：本矩阵的代码侧真源

上表已落成**机器可读配置文件**：**`config/permission-matrix.json`**（运行期 `~/.dasep/config/permission-matrix.json`，
dev 由 `dev-all` 的 `ensureRuntimeConfig()` 播种/合并）。它是三档能力边界的**唯一真源**，代码不得再硬编码这些清单。

结构刻意分两半 —— **分类**与**策略**解耦，三档共用同一份分类，改分类不必改三处：

| 节点 | 内容 | 说明 |
|---|---|---|
| `toolGroups` | 12 组 / 33 个工具名（`fsRead` `fsWrite` `shell` `codeExec` `webSearch` `webFetch` `delegate` `workflow` `jobs` `goal` `interactive` `pluginAdmin`） | 工具名**逐个核实过**（vendor 注册名），不是猜的 |
| `commandClasses` | `readOnly` / `mutate` / `dangerous` / `network`，各含 `programs`（命令名精确比对）+ `patterns`（整串正则） | 匹配口径见 `commandMatching`；优先级 `dangerous > network > mutate > readOnly` |
| `protectedPaths` | 6 条（`~/.dasep/config/**`、`profiles/**`、`credentials.yaml`、`**/cordis.patch.yml`、`**/dasep.patch.yml`、`${workspace}/.git/**`） | |
| `policy.<mode>` | 每档的 `approval` + `tools` / `commands` / `paths` 决策 | `tools.default` 决定该档是**白名单语义**（只读档 = `deny`，fail-closed）还是**黑名单语义**（另两档 = `allow`） |
| `toolProfile.byMode` | 沙箱档位 → 工具集档位（`auto` / `light` / `strong`） | ⭐ **可见性轴**，与 `policy.tools` 的**可调性轴**正交：`hide` 只是「不给你调」，`light` 是「压根不进 wire」。删文件只能走 shell（harness 的 fs 工具集**没有 delete**），而 shell 仅 `strong` 可见 ⇒ 完全控制档 pin 成 `strong`。缺键 / 非法值回落 `auto`（按文本信号判定，历史行为） |
| `enforcement` | 声明**谁负责哪一层**：`tools` / `commands` / `protectedPaths` = 策略层，`paths` = **沙箱围栏** | ⭐ 关键：路径边界**不在**策略层重复判定，否则会与围栏的提权审批叠成二次审批（正是 2026-10-13 修掉的那个 bug） |

决策词表只有 5 个值：`allow` / `ask` / `deny` / `hide`（`restrict` 摘除 schema + 硬拒兜底）/ `sandbox`（交给围栏）。

> ⭐ **`toolGroups` 只登记「本机工具」**（fs / shell / 网络 / 委派 / 插件管理）。
> 业务表工具（`dasep_table_list` / `dasep_export_xlsx` / `dasep_table_update` /
> `dasep_table_delete`）**一个都不登记** —— 「能不能查这张表 / 能不能改这一行」是
> **业务授权 + 审批**（云端 A 类，本地 mock 同一信封），沙箱档位不参评。
>
> 落法：清单与判据放 `dasep-common/src/permission-approval/business-tools.ts`
> （`isBusinessTableTool`）；拦截层命中即**跳过矩阵**、直接进业务审批门
> （`dasep-skill-guard/src/sections/guards.ts`）；`hide` 执行段也把业务工具剔出隐藏集
> （`tool-hiding.ts`）。导出「落本地文件」的**只读档约束**写在工具实现里
> （`host/dasep-mock-connector.ts` 的 `execute` → `[sandbox_readonly]`），不靠矩阵列工具名。
>
> 反例（2026-10-17 用户纠正）：曾把三者登记成 `dasepData` / `dasepExport` / `dasepDataWrite`
> 组 —— 等于把业务授权写成本地文件（第二真源），且只读档的 `hide` 会**替云端做业务决策**。

#### 机制映射（每档该挂哪条机制）

| 机制 | 作用 | 层级约束 | 能否 `ask` | 用在哪档 |
|---|---|---|---|---|
| `ctx.tools.restrict({deny,allow})` | 模型**根本看不见**该工具（schema 层移除） | 必须 agent scope（拒绝全局） | 否 | 只读档（写/命令类） |
| `ctx.tools.guard(fn)` | **monotonic 硬拒**（返回字符串即拒，**任何 guard 无法推翻**） | plain ctx = 全局（含子代理） | 否 | 只读档兜底 |
| `ctx.on('tools/pre-execute')` | allow / deny / **ask** / cancel，**唯一能弹授权** | 全局或 agent scope | **是** | 写入 / 完全访问档 |
| 围栏（`fs-sandbox` / `pwsh-sandbox`） | 真正的路径 / OS 边界 | — | 是（提权审批） | 写入档（区外） |

**要点**：只读档**不该**走 `ask` 那条路（应 `restrict` + `guard`）；写入档才用 `ask`（区外写 / 不可逆 / 联网）。dasep 现状是**三条都手挂在 `pre-execute` 瀑布** —— 这正是「两个同意源打架（双审批）」的结构性来源；`guard` 的 monotonic 语义天生避免它。

#### ① 只读档配什么

- **工具层（主手段）**：`restrict(deny: write, edit, str_replace_editor, pwsh, bash, web_fetch)` → 模型看不见；`guard` 兜底同名集合（防别处又注册同名工具）。
- **命令白名单（只读类直放）**：`ls/dir`、`cat/type`、`head/tail/wc/stat/file`、`pwd/where/which`、`grep/rg/find`、`git status|log|diff|show|branch`、`node -v`、`tsc --noEmit`、`echo`；**其余一律 `deny`**。
- **联网**：`web_search` **保留**（只读检索、不落盘）；`web_fetch` 拒。⚠️ 联网**围栏管不着**（`web_fetch` 不写文件）→ 只读禁网必须写在**策略层**，不能指望围栏。

#### ② 工作空间写入档配什么

- **不 restrict 任何工具**（模型要看得到才不瞎绕）。
- **放行（不询问）**：所有读类 + 区内写类 —— `mkdir/touch/cp/mv`、`git add|commit|checkout|switch|stash`、`npm|pnpm run|build|test`、`eslint/prettier`。理由：**区内越界由围栏兜底**（B1 的收益），策略层无需再管一遍。
- **询问**：
  - **区外写** → 围栏拒 → 模型带成对 `sandbox_permissions` + `justification` 提权 → `ask`（**唯一审批源**，已落地）。
  - **危险 / 不可逆**：`rm -rf`、`git reset --hard`、`git clean -fdx`、`git push --force`、`Remove-Item -Recurse -Force` —— ⚠️ **产品取舍待定**：Codex 在区内**直放**；本文档倾向 **ask**（围栏拦不住「删掉自己工作区里未提交的代码」，丢的是用户的活）。
  - **系统 / 提权**：`reg`、`icacls`、`Set-Acl`、`takeown`、`chmod`、`sudo`、`runas`、`shutdown`、`diskpart`、`format`（大多会先被围栏拒）。
  - **联网**：`web_fetch`、`curl/wget/iwr/Invoke-RestMethod`、`git clone|pull|push`、`ssh/scp/rsync`、`pip install`、`winget` → `ask`（可做成「问一次，本会话记住」，P4）。

#### ③ 完全访问档配什么

- 全放行，**唯一例外是保护路径**：`~/.dasep/config/`、`~/.dasep/dsh/profiles/`、`dasep.patch.yml` / `cordis.patch.yml` → **保留 `ask` / `deny`**。
- 理由：这档围栏**关掉**，策略层是**最后一根绳子** —— 不管住它，agent 可自行把档位改回完全访问、或改掉拦截名单，**整套权限模型自我失效**。`.git/` 建议仍 `ask`（防改坏版本控制状态），优先级次之。

#### 现状缺口（拦截集）

> **✓ 已修复（2026-10-13，§8）**：这段描述的是 P3 之前的旧状态。现在拦截**不再硬编码工具名**，一律走矩阵的 `toolGroups`，下面这些口子（`web_fetch` / `plugin_manager` / 子智能体 / 工作流 / `run_code`）在只读档已全部被拦（`hide` 或 `deny`）。
>
> 旧状态（供对照）：`MUTATING_TOOLS` 只有 5 个工具名 —— `write` / `edit` / `str_replace_editor` / `pwsh` / `bash`；composition 里还挂着 `tool-web`（`web_search` / `web_fetch`）、`tool-plugin-manager`（装插件 = 往进程灌代码）、`tool-subagent`（+ `-codex` / `-claude-code` 外部 CLI 委派）、`tool-workflow` / `tool-ralph` / `tool-jobs` —— 只读档下这些全部不设防。
>
> （仍待确认：委派给**外部 CLI** 的工具调用是否走我们的 `pre-execute` 瀑布 —— `guard` 挂 plain ctx 对**进程内**子代理全局生效，但外部进程未验证。）

---

## 2. 现状（代码事实，已逐条核实）

### 2.1 决策点（唯一）

`dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/guards.ts`

- 挂钩：`ctx.on('tools/pre-execute', (exec, next) => PreToolDecision)`（DSH 原生瀑布，发射点在 **DSH 进程**）
- 判据：**读 `config/permission-matrix.json`**（2026-10-13 起，见 §8）—— 每次调用走纯引擎
  `decideToolCall(matrix, { name, args, mode })`：`tools.<工具分组>` → `commands.<命令类>` →
  `paths.protected` 依次 `meet` 合并（最严者胜），出 `allow` / `deny` / `ask`。
- **`hide` 由第二个执行段完成**（`tool-hiding.ts`，同插件同进程）：`agent/created` + 档位订阅时
  用 `agent.ctx.tools.restrict({ deny })` 把该档 `hide` 的工具**从模型可见清单摘除**；本瀑布层
  仍把 `hide` 按 `deny` 处理，作为**隐藏失败时的兜底**（详见 §8.6）。
  矩阵按 **mtime 缓存**读取，用户手改**立即生效**；文件坏了降级到内置兜底表并打 warn，**绝不抛异常**。
- **不再硬编码工具名**：旧的 `MUTATING_TOOLS = { write, edit, str_replace_editor, pwsh, bash }` 已退役
  —— 联网抓取（`web_fetch`）、装插件（`plugin_manager`）、子智能体委派 / 工作流 / 代码执行等
  **在只读档下同样被拦**（原来这些口子全不设防）。
- **`ask` 复用现有授权通道**：返回 `{ kind: 'ask' }` → `ApprovalService` → `approval/request` 瀑布 →
  `dasep-approval` answerer 挂 pending → 输入框上方那条授权条（与围栏提权审批**同一个弹条**）。
- **⭐ 授权作用域 = 本回合 + 同格**（2026-10-13 补）：用户点「本回合允许」后，**本回合内同一矩阵格子**
  （同一 `toolGroup` / `commandClass` / `protectedPath`）的后续询问由本层直接放行，不再弹条；
  用户下一条消息 = 新回合 → 记忆清空。用户点「禁止操作」**不写任何记忆**（只否掉那一次）。详见 §8.7。
- **⭐ 第三个选项「始终允许」= 会话级记忆**（2026-11-10 补）：策略询问（`scope='turn'`）的授权条多一项，
  `approval/respond` 带 `remember='session'` → `approval-store` 除回合记忆外再写 `sessionGrants`，
  本层改读 `hasGrant`（回合 ∪ 会话）→ **跨回合**同格直接放行；`noteTurn` 不清它，
  `agent/disposed` → `clearTurnMarks` 才清，不落盘、不跨会话、不跨进程重启。
  沙箱提权（`scope='once'`）**没有这一项**（vendor 只认本次，摆出来就是假按钮）。
- **⭐ 防双弹窗**：本次调用自带成对 `sandbox_permissions` + `justification` 时，本层把 `ask` 让给围栏
  （围栏自己会问）—— 否则同一次调用弹两次审批（2026-10-13 事故）。
- 装配入口：`dasep-desktop/host/dasep-skill-guard.ts`（必须挂 DSH 进程；挂 `dasep.patch.yml` 的 host 进程没有 waterfall，会静默失效）

> 注：`approval-store`（pending + 回合级授权记忆）与 `dasep-approval` answerer 现在**同时服务两个来源** ——
> ① 围栏的越界写提权审批（vendor `escalation.ts` 发起）、② `tools/pre-execute` 返回 `{ kind: 'ask' }`
> 的业务闸门审批（本次落地的危险命令 / 联网 / 保护路径等）。两者**共用同一条 pending/respond 通道**，
> 前端只需一个 `PermissionAskBar`；**但作用域不同** —— ② 可本回合记忆（`scope='turn'`），
> ① 只能仅本次（vendor 明写 "applies only to this call"，`scope='once'`），所以按钮文案按 `scope` 区分。

### 2.2 档位事实源 —— **仍有两份**（P6 未做）

| 来源 | 位置 | 谁在用 |
|---|---|---|
| vendor `sandboxPolicy`（权威、per-session、可回放） | `ctx.sandboxPolicy`（vendor `sandbox-policy`），提供 `defaultMode` 与 `resolve(session) → { mode, workspaceRoot }` | 围栏（`fs-sandbox` / `pwsh-sandbox`）、`/permission` 命令 |
| dasep `sandbox-mode-store`（进程内单值镜像） | `dasep-common/src/types/sandbox-mode-store.ts` | skill-guard 闸门、`dasep-prompt` 文案 |

两份靠前端 `useSessionPermission` **同时推**（`rpc.setSandboxMode()` + `executeCommand('/permission')`）。投影读不到时镜像回退 `workspace-write` → **可能出现「闸门档位」与「围栏档位」不一致**。

### 2.3 后端装配 —— **P2/B1 已恢复一致**

| 工具 | 后端 | 围栏 | schema 是否广告 escalation |
|---|---|---|---|
| `write` / `edit` / `str_replace_editor` | **`fs-sandbox`（P2/B1 恢复）** | **有**（纯策略检查，三平台一致） | 是 |
| `pwsh` / `bash` | `pwsh-sandbox` / `bash-sandbox`（base 自带） | 有（OS runner；Windows = `partial`） | 是 |

要点：

- `fs-sandbox` 的围栏是 **canonicalize-then-contain 的纯 JS 策略检查**（vendor `fs/fs-sandbox/src/index.ts` 头注释明说 "NOT a kernel boundary"）→ **Linux / macOS / Windows 完全一致**，不吃内核特性、不要特权。
- `workspace-write` 的允许写根 = `workspaceRoot + /tmp + os.tmpdir()`（vendor `sandbox/sandbox/src/roots.ts`）—— 即目标矩阵里的「工作目录 + 临时目录」。
- 越界写 → vendor `approveEscalation` 走一次用户审批（`requestedMode` 重复有效档直接短路；严格更宽才问）。`workspace-write` 只有 `danger-full-access` 严格更宽。

### 2.4 审批通道

`dasep-common/src/types/approval-store.ts`（pending + 回合标记 + 120s 超时→rejected）
→ `dasep-desktop/host/dasep-approval.ts`（answerer，带 info 日志）
→ `dasep-core/src/tools/dasep-tools-controller.ts`（`dasep/approval/pending|respond` RPC）
→ `dasep-desktop/src/components/chat/PermissionAskBar.tsx`（UI，渲染为输入框盒内首行）

### 2.5 提示词

`dasep-desktop/host/dasep-prompt.ts` 在 `system-prompt/assemble` 里**整体替换** vendor 的 `Current runtime context`，按 dasep 镜像档位现生成文案：

- 只读：禁写 / 禁命令，**工具被直接拦下、不提供授权**，让用户切档（**不自行重试**）。
- 工作空间写入：区内直接写、无需参数；**区外被围栏拒绝**，确需时带 `sandbox_permissions: "danger-full-access"` + `justification` **成对**重试一次走用户审批（P2/B1 已改）。
- 完全访问：围栏关闭、**不要再传** escalation 参数。

### 2.6 三处文档 / 实现漂移（P1 已修）

1. `scripts/preset-dasep.yml` 注释「越出工作目录的写操作走审批」—— 原 fs 侧是 `fs-local`、不成立；P2/B1 恢复围栏后**该注释已重写为成立**。
2. `guards.ts` 头注释写只读档 `{ kind: 'deny' }` 一步拦下 —— 原实际 `ask`；P0 已改为真 deny，注释与实现一致。
3. `host/dasep-prompt.ts` 头注释同款 —— P0 已对齐。

---

## 3. 差距矩阵（P0/P1/P2/P7 后）

| 格子 | 目标 | 现状 | 差距 |
|---|---|---|---|
| 只读 / 写文件 | 硬拦 | ✅ 硬拦（`{kind:'deny'}`） | ✅ 已对齐 |
| 只读 / 跑命令 | 硬拦 | ✅ 硬拦 | ✅ 已对齐（双审批根因消除） |
| 写入 / 写·目录内 | 自动 | ✅ 自动 | ✅ |
| 写入 / 写·目录外 | 需授权 | ✅ **围栏拦 + 提权审批**（fs 侧与 shell 侧同语义） | ✅ 已对齐（P2/B1） |
| 写入 / 跑命令 | 白名单直放 + 其余询问 | ⚠️ 全放行（仅靠 shell 围栏拦越界） | ❌ 未做（P3） |
| 联网 | 默认禁 | ❌ 无任何控制 | ❌ 未做（P3） |
| 保护路径（`.git/` 等） | 强制只读 | ❌ 无 | ❌ 未做（P5） |
| 授权粒度 | 这一次 / 一直允许 | ⚠️ 一次性提权（仅该次调用） | ⚠️ 无「一直允许」（P4） |
| 档位事实源 | 单一 | ⚠️ 两份（可能不同步） | ⚠️ 未做（P6） |

---

## 4. 改动清单

### P0 · 只读档改硬拦（对齐目标，顺手消掉双审批）—— ✅ 已落地

- `guards.ts`：只读分支返回 `{ kind: 'deny' }`（去掉 `ask`）；退役 `agent/pre-step` 监听、`turnStateBySession` 与 `getTurnGrantedAt` / `getTurnRejectedAt` / `markTurnRejected` 取用。
- `host/dasep-prompt.ts`：只读段删掉 "or approve"，改为「别自己重试，让用户切档」。
- 效果：只读档不再产生任何 approval ask → **与围栏提权审批叠加的双审批从结构上消失**。`PermissionAskBar` 保留（P2 复用）。

### P1 · 修文档漂移（零行为变化）—— ✅ 已落地

- `preset-dasep.yml` 注释重写、`guards.ts` / `dasep-prompt.ts` 头注释对齐、`PermissionPicker.tsx` 只读描述「禁止**读写**」→「禁止**写入/修改**」。

### P2 · 目录外写入 = 需授权 —— ✅ 已落地（路线 **B1 真围栏**）

**B1（采用）**：`preset-dasep.yml` 撤掉 `fs-sandbox disabled` + `insert: fs-local` → 恢复 `fs-sandbox` → 越界写被围栏拦 → vendor 自动触发 escalation 审批。零新代码。
- 配套：`dasep-prompt.ts` 的 `workspace-write` / `danger-full-access` 文案改为「区内直接写、区外带 `sandbox_permissions` + `justification` **成对**申请、被拒就停」。
- ⚠️ **历史坑仍在**：模型只带 `justification`、漏带 `sandbox_permissions` → `write` 工具 **execute 内部**硬抛 `invalid escalation`（pre-execute 拦不到）。缓解 = 提示词明确「二者必须成对」。

**B2（未采用，备选）**：skill-guard 读 `exec.arguments` 路径 + `ctx.sandboxPolicy.resolve().workspaceRoot` 判越界 → `ask`。可行（`exec` 含已解析 `arguments` 与 `agent`），但只对 path 可解析的写类工具有效，`pwsh`/`bash` 命令内路径无法静态分析 → 覆盖面不如 B1。

### P3 · 命令白名单 + 联网 —— ⬜ 未做（需产品决策）

**vendor 能力实测（2026-10-13 核实）**

| 需要的能力 | vendor 有没有 | 证据 |
|---|---|---|
| 命令白名单 / 黑名单 | ❌ **完全没有** | `shell/tool-pwsh`、`shell/tool-bash` 只有沙箱围栏 + escalation 广告，无任何规则表 |
| 联网围栏 | ❌ **完全没有** | `sandbox/sandbox/src/index.ts`：「Network and process visibility are outside this vocabulary」；bwrap profile 无 `--unshare-net`（`sandbox-local/src/profiles.ts`）→ 恒为 `['--ro-bind','/','/','--dev','/dev','--unshare-pid','--proc','/proc','--die-with-parent']`；`sandbox-windows-acl` 亦无 |
| 可挂的拦截点 | ✅ | `tools/pre-execute` → `PreToolDecision = allow / deny / ask / cancel`（`core/tools/src/index.ts:607`） |
| 工具名级判定 | ✅ | `exec.name` |
| 命令串级判定 | ⚠️ 需自己解析 | `exec.arguments.command`（`pwsh` / `bash`） |
| ⛔ **误记纠正** | —— | `permission-presets` **不是规则引擎**：它只是「sandbox-mode + approval-policy」的组合选择器（`PresetOption` / `PermissionCatalog`），**不提供命令规则** |

**要列的命令（建议四档，不是一张大表）**

1. **只读类**（任何档直放，**只读档也放行** —— 否则问代码问题没法用）
   `ls` / `dir` / `cat` / `type` / `head` / `tail` / `wc` / `stat` / `file` / `pwd` / `where` / `which` /
   `grep` / `rg` / `find` / `git status|log|diff|show|branch|remote -v` / `node -v` / `tsc --noEmit` / `echo`
2. **写·构建类**（工作空间写入档直放；只读档 `deny`）
   `mkdir` / `touch` / `cp` / `mv` / `git add|commit|checkout|stash` /
   `npm|pnpm install|run|build|test` / `eslint` / `prettier`
3. **危险 / 不可逆**（**任何档都 `ask`，或直接 `deny`**）
   `rm -rf` / `del /s` / `format` / `mkfs` / `dd` / `diskpart` /
   `git push --force` / `git reset --hard` / `git clean -fdx` /
   `shutdown` / `reboot` / `Stop-Computer` /
   `reg add|delete` / `takeown` / `icacls` / `Set-Acl` / `chmod` / `chown` /
   `sudo` / `runas` / `Start-Process -Verb RunAs` / `taskkill /f` / `Stop-Process -Force`
4. **联网类**（默认 `ask`；只读档 `deny`）
   `curl` / `wget` / `Invoke-WebRequest`(`iwr`) / `Invoke-RestMethod` / `Start-BitsTransfer` /
   `git clone|pull|fetch|push` / `ssh` / `scp` / `rsync` /
   `pip install` / `winget` / `choco` / `scoop` /
   **管道执行**：`curl … | sh`、`iwr … | iex`（单独盯）
   + 工具名 **`web_search` / `web_fetch`**（`web/tool-web/src/{search,fetch}.ts` 注册的两个工具；当前 preset `fetch: true`）

**⚠️ 根本限制：shell 是图灵完备的，静态白名单天然可绕过**
`pwsh -EncodedCommand <base64>`、`bash -c "…"`、`cmd /c`、`$(…)` / 反引号、变量拼接、`& (gci).Name`、`Set-Alias`、写脚本再跑、`node -e` / `python -c`、`base64 -d | sh` —— **只要放行任意一条命令，就等于放行任意命令**。
→ 因此命令白名单**必须明确声明为「降噪 / 审计」而非安全边界**（安全边界由 P2 的沙箱负责）。想做真边界只剩两条：Linux 自定义 runner 加 `--unshare-net`（只 Linux、且连带禁包管理器），或改成「默认全 ask、白名单只减询问」。

**建议拆两步**
- **P3a（小、精确、不可绕过）**：`web_search` / `web_fetch` 从直放改为「按档位 `ask`；只读档 `deny`」。纯工具名判定，无解析问题。
- **P3b（中、定位降噪）**：`pwsh` / `bash` 的命令规则表（默认放行 + 危险表 ask/deny），文档写死「不是安全边界」。

### P4 · 授权粒度 —— 🟨 部分落地（**「本回合」已做**，见 §8.7）；「本会话 / 永久 / 目录类」仍未做（且**目录类不可能**，见下）

「粒度」是**两个维度**，先分开看。

**维度 1 · 记多久**

| 范围 | 现状 | 说明 |
|---|---|---|
| 这一次调用 | ✅ vendor 原生 | `allowed-once`，提权审批就是它 |
| 本回合 | ✅ **已落地**（2026-10-13） | 键 = **矩阵格子**（`tools.<group>` / `commands.<class>` / `paths.protected`），回合边界取 `agent/pre-step` 的 `turn` 号；只记「已批准」，**不记「已拒绝」**。详见 §8.7 |
| 本会话 | ⚠️ 等价于「切档」 | UI 的 `PermissionPicker` 已有；对文件写来说「一直允许」≈ 切到 `workspace-write` / `danger-full-access` |
| 永久（记住规则） | ❌ 无 | 真正新的只有这块 |
| 拒绝 / 超时 | ✅ | `rejected` + 120s 超时 fail-closed |

**维度 2 · 作用域**

| 作用域 | 现状 |
|---|---|
| 哪个工具 | ✅（skill-guard 按 `exec.name`） |
| 哪个目录（写） | ❌ |
| 哪个命令 / 前缀 | ❌ |
| 哪个域名（联网） | ❌（依赖 P3） |
| 持久化 | ❌ |

**P4 要决策的 5 件事**
1. 授权条给几个选项：`仅这一次` / `本次会话` / `一直允许`（+ 现有 `禁止`）。现在只有 2 个按钮。
2. 「记住」的键是什么：目录？命令前缀？域名？工具+动作？—— 难在要能匹配未来的调用。
3. 存哪儿：进程内（重启失效）还是落盘（`~/.dasep/config` / `main.db`）；落盘还要考虑多工作区隔离。
4. 怎么撤销：UI 里能看能删。**没有撤销入口的「一直允许」不要做。**
5. 与档位的分工：档位 = 会话级粗粒度；规则 = 精确白名单，叠加在档位之上。

**🔥 硬约束：vendor 没有「运行期加一个允许写根」的能力**（决定 P4 有一部分根本做不到）
- `writableRoots(policy)` 恒等于 `[policy.workspaceRoot, '/tmp', os.tmpdir()]`（`sandbox/sandbox/src/roots.ts`），**没有任何附加根配置**；
- `sandbox-policy` 的 `Config` 只有 `mode` + `workspaceRoot`，而 `resolve()` 里 **session 的 `header.cwd` 覆盖它**（per-session 不可变）；
- `ESCALATION_TARGETS` 只有 `workspace-write` / `danger-full-access`，`WIDER_MODES['workspace-write'] = ['danger-full-access']`。

→ **「一直允许这个目录」落不到围栏层**。只能：
  (a) 退化成「本会话切到完全访问」（粗粒度，UI 已有）；或
  (b) 只在策略层「不再询问」——但 `fs-sandbox` 仍会拒 → **假允许**（把「允许了还写不进去」做成新 bug）。
→ **结论：目录类「一直允许」目前不可实现**。P4 现在能做的「一直允许」只有**不碰围栏的那些**（目录外**读**、联网**域名**、**命令前缀**），或**整体切档**。

**建议最小形态**
- 授权条加「本次会话」+「一直允许这类」；「这类」先只支持 **域名**（联网，配 P3a）与**命令前缀**（配 P3b，定位降噪）。
- 落 `~/.dasep/config/approvals.json`；设置页给只读列表 + 删除。
- **目录类「一直允许」先不做**（围栏不支持，见上）。

### P5 · 保护路径 —— ⬜ 未做

- 在路径判定里加 `.git/`、`.dasep/` 等强制只读规则（vendor 无此层）。

### P6 · 收敛档位事实源 —— ⬜ 未做

- skill-guard 改为读 `ctx.sandboxPolicy`（用 `ctx.inject(['sandboxPolicy'], cb)` 取服务，**不要**写模块级 `export const inject`），弃用 `sandbox-mode-store` 镜像或降级为缓存。

### P7 · 小修 `dev-all.js` 的跳过表 —— ✅ 已落地

- `readUnmanagedRows` 补 `pwsh-sandbox` / `bash-sandbox`（原只有 `fs-sandbox`），否则在 preset 里开关 shell 后端会被旧 patch 残留行盖回。

---

## 5. 建议的落地顺序

1. ~~**P0 + P1 + P7**~~ —— ✅ 已落地。
2. ~~**P2（B1）**~~ —— ✅ 已落地。剩 **P5 + P6** —— 保护路径 + 档位单源。
3. **P3** —— 命令白名单与联网，需先定产品策略。
4. **P4** —— 授权粒度优化。

---

## 6. 关键结论

- 目标矩阵与 Codex CLI 的 `sandbox_mode × approval_policy` 一致；dasep 相当于**把两条轴焊成一条**。
- 只读档的「授权」曾是**第二个同意源**，与围栏的 escalation 审批叠加 → 双审批 / 挂起。**P0 消掉它。**
- 「工作目录之外只读」由 **P2/B1 恢复的真围栏**兑现：fs 侧（纯策略检查、三平台一致）与 shell 侧（OS runner）同语义；越界写走一次用户审批。
- 仍缺：**命令白名单 / 联网（P3）**、**保护路径（P5）**、**档位单源（P6）**、**授权粒度（P4）**。

---

## 7. 业务权限层（讨论稿）：与系统权限的合流

> **触发问题**（2026-10-13）：后续要按用户权限精细化控制 **技能 / 内部工具（含云端 RCP）/ 提示词（公司部门）/ 连接器 / HIL 审核**，统称**业务权限**，数据**从云端拉取**。它是否需要纳入模型调用链的权限体系？
>
> **结论：需要——而且不是"顺带考虑"，是必须在同一个决策管线上合流。** 架构文档早已给它留好位置（`plugin.zh.md` §0.2 / §1.5 / §1.7 / §1.8），**契约层甚至已落地**（`dasep-common/src/types/authorization.types.ts` + `dasep-rbac` 真实现）；缺的是**合流规则与执行**（A / B 两层接缝）。

### 7.0 合流全景（一图）

一次工具调用要穿过 **5 个决策源**，合并成**一个决策、至多一次审批**：

```mermaid
flowchart TB
    Call["模型发起一次 tool/call"] --> Meet{"meet 合并<br/>最严者胜 · 单调"}
    S1["① 系统权限（三档 + 沙箱围栏）<br/>dasep-skill-guard"] --> Meet
    S2["② rbac：有没有被授权用这个资产<br/>dasep-rbac"] --> Meet
    S3["③ entitlement：订阅 / 额度够不够<br/>dasep-entitlement"] --> Meet
    S4["④ approval：这一次要不要人批<br/>dasep-approval"] --> Meet
    S5["⑤ guardrail：允不允许这么调<br/>dasep-guardrail"] --> Meet
    Meet --> Lattice{"hide ＞ deny ＞ ask ＞ allow"}
    Lattice -->|hide| H["摘除 schema（restrict）"]
    Lattice -->|deny| N["直接拒（guard 硬拦，不可被推翻）"]
    Lattice -->|ask| K["多个 ask 去重成一条 → 单弹窗"]
    Lattice -->|allow| Y["放行"]
    H --> Audit["审计：source + revision"]
    N --> Audit
    K --> Audit
    Y --> Audit
```

读图要点（详见 §7.1 / §7.2）：

- **「完全访问」档只解开第 1 把锁**，②–⑤ 照旧生效 —— 系统权限与业务权限是**交集**而非覆盖。
- **路径边界归围栏**（`enforcement.paths = sandbox`），策略层不重复判 → 不会与围栏的提权审批叠成二次审批。
- 任一源的 `deny` **不能被另一源的 `allow` 推翻**（单调）→ 业务权限优先挂 `ctx.tools.guard`，而不是裸挂 `pre-execute` 瀑布。
- 决策必须带 `source` + `revision` 落审计 —— 合规场景要能回答"当时按哪个版本、哪条规则拒的"。

### 7.1 两条轴、两个权威

| | **系统权限**（本文 §1–§6） | **业务权限**（本节） |
|---|---|---|
| 问的问题 | 这台机器**能**做什么（能力边界） | 我**被允许**用什么（授权 / 权限） |
| 粒度 | 会话级**粗**（三档档位） | 资产级**细**（skill / connector / prompt / agent-pack × 部门 / 人） |
| 数据源 | 本地 **B 类**（`permission-matrix.json`，用户可手改） | **云端 A 类**（`control-plane` 13 域；**禁止落本地文件**，`config.zh.md` §6.5） |
| 权威源 | 本机 | 云（本地只留快照，标 `stale` / `degraded`） |
| 实现机制 | 策略闸门 + **沙箱围栏**（真边界） | `rbac` / `entitlement` / `approval` / `guardrail`（**纯策略层**，无围栏） |
| 失败语义 | fail-closed（只读硬拦） | 授权 fail-closed；**配额降级优先于拒绝**（`entitlement`）——**两条链语义不同，别一刀切** |

**关系是「交集」，不是「覆盖」**：`plugin.zh.md` §1.5 已定「四条正交决策链**取交集，任一不过即拦截**」（铁律 L-7：能力与副作用分离）。补上系统权限后，同一次工具调用要过的是 **5 个决策源**：

| # | 决策源 | 问的问题 | owner |
|---|---|---|---|
| 1 | **系统权限**（三档） | 这台机能不能写 / 跑命令 | `dasep-skill-guard`（现）+ 沙箱围栏 |
| 2 | **rbac** 授权 | 这个用户有没有被授权用这个资产 | `dasep-rbac` |
| 3 | **entitlement** 额度 | 订阅等级覆盖不覆盖、额度够不够 | `dasep-entitlement` |
| 4 | **approval** 审核 | **这一次**要不要人批 | `dasep-approval` |
| 5 | **guardrail** 护栏 | 允不允许这么调（出网 / 脱敏 / 注入） | `dasep-guardrail` |

⭐ **"完全访问"档在业务权限下不等于全放行**：它只解开第 1 把锁，第 2–5 把锁照旧。

### 7.2 ⭐ 合流铁律：N 个决策源，1 个决策，1 个审批

今天修掉的双审批（会话日志里 `approval/asked` ×2 但 `decided` ×1）**不是偶发 bug，而是"多决策源 + 无合并步"的结构性后果**——当时只有 2 个源（skill-guard 只读拦截 + 围栏提权），业务权限一上来就是 5 个；若每个源各自 `ask` / `deny`，弹窗数按源数放大。

**建议升为不变量**：

1. **决策格**：`hide > deny > ask > allow`（越左越严）；`sandbox` 单独一格（**交给围栏**，策略层不再判第二次——沿用 §1.3 `enforcement.paths = sandbox` 的同款理由）。
2. **合并算子 = meet（最严者胜）**，且 **单调**：任一源的 `deny` 不得被另一源的 `allow` 推翻 —— 这正是 `ctx.tools.guard` 的语义（"no guard can force-allow a call another guard denied"）。→ **业务权限优先挂 `guard`，而不是裸 `pre-execute` 瀑布**。
3. **多个 `ask` 必须去重成一次提示**，理由合并（"只读档 + 连接器未授权 + 导出需主管审批" → 一条）。
4. **两个权威各自只严不松**：本地 B 类不得放宽云端 A 类；云端也不得放宽本地档位 / 围栏。任何"某一侧可放宽另一侧"的设计都会让权限模型失去唯一事实源。
5. 决策必须带 **`source` + `revision`** 落审计（`dasep-audit`）——合规场景要能回答"当时按哪个版本、哪条规则拒的"。

### 7.3 三个作用层次（为什么技能 / 提示词 / 连接器不能只在工具层拦）

业务权限管的五类东西**并不都发生在"工具调用"这一刻**：

| 层次 | 接缝 | 管什么 | 现状 |
|---|---|---|---|
| **A · 工具调用层** | `tools/pre-execute` / `guard` / `restrict`（agent scope） | connector / MCP tool / 内部工具 / 云端 RCP 工具 | 只有系统权限在此；`rbac` 判定是 TODO |
| **B · 上下文装配层** | `system-prompt/assemble` + **工具 / schema 注册** | **提示词包（公司部门）/ skill 说明 / 连接器 schema** | ❌ 完全未做 |
| **C · 云端服务层** | 服务端（RCP / SaaS 接口 / 平台托管向量库） | 云端数据与服务的**真实**授权 | ❌ 完全未做 |

这三个层次发生在**不同时刻**，越靠左越"便宜"：

```mermaid
flowchart LR
    Sub["会话装配"] --> B["B · 装配期裁剪<br/>filterVisible：提示词包 / skill 说明 / 连接器 schema"] --> Inf["模型推理"] --> A["A · 运行期拦截<br/>pre-execute / guard / restrict"] --> Cloud["发起云端调用"] --> C["C · 云端服务层<br/>服务端二次校验"]
```

- **B 层裁掉的东西模型根本看不见** → 省 token，且**堵住提示注入面**（未授权能力的存在本身就不该暴露）。
- **A 层是运行期兜底**：B 层漏了 / 运行期才发现（参数越界、临时授权过期）在这里拦。
- **C 层才是真边界**：客户端开源、可被绕过，前端判定只能做 fail-fast（不发起注定 403 的请求）+ 离线降级 + 留痕。

**B 层最容易被漏掉**：提示词包、skill 说明、连接器 schema **没有"调用"可拦**——它们是被**注入**进上下文的。若不在此裁剪，就会出现"模型看得到、调了才被拒"：既浪费 token，又把未授权能力的信息暴露给模型（提示注入面）。`plugin.zh.md` §4 第 8 项已写死正确做法：

> `rbac` ④ **可见性裁剪**：`filterVisible()` 在注入 Agent 上下文**之前**裁剪 —— **无授权用户连提示词都看不到**。

→ 业务权限对「技能 / 提示词 / 连接器」的控制，**主战场在 B 层（装配期裁剪）**，A 层只是兜底与运行期二次确认。

### 7.4 ⭐ 客户端不可信：云端数据必须云端二次校验

`plugin.zh.md` §1.1 定死桌面版**完全开源**、"客户可自行编译、修改、二次分发"。推论很硬：

| 资源 | 内容在哪 | 谁说了算 | 客户端闸门的性质 |
|---|---|---|---|
| 云端服务 / 云端 RCP / SaaS 接口 | 云端 | **云端**（客户端可被改） | **体验 + 降级 + 审计**层，**可被绕过** |
| 平台托管向量库（模式 B） | 云端 | **云端** | 同上 |
| 本地资产（skill / prompt / connector 模板 / agent-pack） | 本地 | **客户端**（下发时由云端按授权裁剪） | **唯一可行**闸门 |
| 本地系统能力（文件 / 命令） | 本地 | 客户端（**另一条轴**：系统权限） | **真实边界**（沙箱围栏） |

三条要求：
1. **云端 RCP 一律服务端二次校验**；客户端判定只用于 fail-fast（不发起注定 403 的请求）+ 离线降级 + 留痕；
2. **本地资产**的授权在**下发 / 安装时**就按 rbac 过滤（`asset-hub` / `asset-market` 消费 `dasepRbac`），客户端装配期再裁一次；
3. 客户端判定失败**不得静默放行**（`canUse` 在清单未就绪时恒 `false`，见 `authorization.types.ts` 的 fail-closed 口径）。

### 7.5 数据来源与生命周期（云端 A 类）

| 关注点 | 口径 | 现状 |
|---|---|---|
| 落盘 | A 类**禁止落本地文件**（`config.zh.md` §6.5）；`control-plane` 内存缓存 + `control_plane_cache`（本地模式下升级为权威） | 契约已定 |
| 拉取时机 | **登录 / 打开系统时主动拉**（`refreshAuthorizations`），**不在热路径做网络往返**——判定只读内存（`canUse` 无 IO） | ✅ **已实现**，做对了 |
| 版本 | `revision` + ETag + `dasep/control-plane/policy-updated { domain, version, policy }` | 事件表已定 |
| 离线 | 失败 → 本地快照兜底 → `degraded` / `stale`；`offlineGraceHours` 预算；无快照时 fail-closed + **显式降级提示** | ✅ `rbac` 已实现（`source: cloud / snapshot / none`） |
| 临时授权 | `expiresAt` 到期即失效（判定时按当前时间过滤） | ✅ 契约已定 |
| 审核通道 | `dasep-approval` **注册式回答器**：桌面端收件箱 / IM / 外部 OA 各自注册；插件不反向依赖任何连接器 | 桌面端收件箱 = 今天的 `PermissionAskBar` |
| HIL 粒度 | 四层（连接器实例 / 动作 / 参数模式 / 风险默认）× 五动作（`pass` / `approve` / `redact` / `limit` / `block`） | 策略模型已定（`plugin.zh.md` §1.8） |

⭐ **HIL 与系统权限的提权审批必须是同一条通道**：业务审核（`dasep-approval`）与系统权限的越界提权审批（vendor `approveEscalation`）今天都落在同一个 answerer 上——**这两条天然可以合流，别做成两套审批 UI**（否则又是一个"多审批源"）。

### 7.6 与现有实现对账（发现的问题）

| # | 发现 | 影响 |
|---|---|---|
| 1 | **`dasep-skill-guard` 一身两职**：架构（`plugin.zh.md` §14）给它的职责是「skill 声明 `allow_tools` → 工具过滤器 + 写类强制审核 + 子智能体传播」；而代码里它是「三档系统权限闸门」。 | **业务权限落地前必须先正位**，否则这里就是下一个"双审批"来源 |
| 2 | `guards.ts` 只实现了系统权限（只读硬拦）；旧版里 `ctx.dasepRbac.canUse` 判定**仅存在于 TODO 注释** —— 2026-10-13 重写后该 TODO 已随旧实现移除，**业务权限执行层仍是一行代码都没有**。 | 业务权限未落地（按用户口径：**云端先不做**） |
| 3 | `rbac.filterVisible()`（装配前裁剪）**未实现**；`entitlement` / `guardrail` / `approval` / `prompt-library` / `skill-registry` / `connector-mcp` 等插件目前是 **29–36 行骨架**（装配入口 + TODO），`rbac` 是唯一有真实现的。 | B 层要从零开始 |
| 4 | `AuthorizedAssetKind` 只有 `skill / connector / prompt / agent-pack`（`authorization.types.ts:26`）—— **"内部工具 / 云端 RCP"没有对应 kind**。 | 要纳管就得**新增 kind 或归入 connector**，需决策 |
| 5 | `permission-matrix.json` 是**系统权限的 B 类表**；业务权限是 **A 类云端快照**。结构相似但权威源与生命周期完全不同。 | 必须**两份文件**；合并会违反 `config.zh.md` §6.5 |
| 6 | ~~`guards.ts` 头注释仍写「dasep 用 `fs-local` 替换 `fs-sandbox`」~~ —— **已消**（2026-10-13 重写 `guards.ts` 时整段替换，文件里已无 `fs-local` 字样）。 | ✅ 已修 |
| 7 | 「公司部门提示词」路径已定（`prompt-library` 是 `AssetRef`，可授权给部门 / 人 → `rbac` → `session` 装配），但零实现。 | B 层 + 资产层都要补 |

### 7.7 建议的落地顺序（E 系列）

| 序 | 做什么 | 关键点 |
|---|---|---|
| **E0** | **统一决策融合点**：`pre-execute` 上引入"多源 → meet → 单决策 / 单 ask"；把「系统权限闸门」与「资产授权」正位（可拆两个插件，或同插件两段但**共用一个决策出口**） | 一切的前提；不做它，之后每加一个源就多一次弹窗 |
| **E1** | 工具层接 `ctx.dasepRbac.canUse(kind, name)`（4 个 kind），未就绪 / 未授权 → `deny` + 明确文案 | 复用已落地的 `dasep-rbac`，改动最小 |
| **E2** | **装配期裁剪**（B 层）：`filterVisible` → `system-prompt/assemble` + 工具 / schema 注册 | 技能 / 提示词 / 连接器控制的**主战场** |
| **E3** | 云端服务二次校验（C 层）：云端 RCP / 平台托管资产由服务端判定 | 客户端开源 ⇒ 唯一可信边界 |
| **E4** | HIL（`plugin.zh.md` §1.8 四层）接入**同一条** approval 通道 | 与系统权限提权审批合流 |
| **E5** | `entitlement` 配额（模型调用前 / 摄取前） | 注意"降级优先于拒绝"与授权链 fail-closed **语义不同** |
| **E6** | `guardrail` 出网白名单 + 零存储断言 | 与 P3（联网）重叠，可合并规划 |

### 7.8 待决问题（需产品 / 架构拍板）

1. **内部工具 / 云端 RCP 用什么 kind 纳管**：新增 `tool` / `rpc` kind，还是归入 `connector`？（影响 `AuthorizationEntry` 契约与云端下发格式）
2. **5 源合流后的 `ask` 呈现**：合并为一条（推荐）还是分条？（分条 = 必然多弹窗）
3. **未就绪时（未登录 / 云端失败 / 无快照）**：全 fail-closed（现契约），还是按资产类型分级（如只读类放行）？
4. **两个权威的边界**：是否把 §7.2 规则 4「本地只严不松、云端也不得放宽本地围栏」定为铁律？
5. **`filterVisible` 是否也裁工具 schema**（不只提示词）：影响 token 开销与提示注入面。
6. **审核人鉴权**：`plugin.zh.md` §1.8 要求"审核人须持该资产授权"，本地模式下如何判定（本机角色 vs 云端授权）？

---

## 8. 落地实录：本地系统权限 v1（2026-10-13）

把矩阵**接进代码**：拦截从「硬编码 5 个工具名」改为「读配置出决策」，`ask` 复用已有授权通道。

### 8.1 文件清单

| 层 | 文件 | 内容 |
|---|---|---|
| 契约 + 引擎 | **新** `dasep-common/src/permission/`（`permission-matrix.types.ts` / `permission-matrix.ts` / `permission-decision.ts`，从 `index.ts` 导出） | 矩阵契约；加载器（mtime 缓存 + 降级兜底）；纯判定引擎（`decideToolCall` / `classifyCommand` / `matchProtectedPath` / `meetDecision` / `describeVerdict`） |
| 策略闸门 | `dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/guards.ts`（重写决策段） | `tools/pre-execute` → 矩阵决策 → `allow` / `{kind:'deny'}` / `{kind:'ask'}`；自带提权参数时让位给围栏；`ask` 前先查**回合授权**（同格已批准 → 直接放行） |
| 隐藏执行 | **新** `.../dasep-skill-guard/src/sections/tool-hiding.ts` | `agent/created` + 档位订阅 → `agent.ctx.tools.restrict({deny})` 把 `hide` 组摘出模型清单；切档 lift 重挂；失败回落硬拒（见 §8.6） |
| 回合边界 | **新** `.../dasep-skill-guard/src/sections/turn-grants.ts` | `agent/pre-step` 的 `{agent, turn}` → `noteTurn(sessionId, turn)`（换回合清空授权记忆）；`agent/disposed` → `clearTurnMarks`（见 §8.7） |
| 授权记忆 | `dasep-common/src/types/approval-store.ts`（重写） | `noteTurn` / `hasTurnGrant` / `clearTurnMarks` / `resetTurnGrants`；策略询问登记表 `registerPolicyAsk` / `takePolicyAsk`（callId → 格子）；`ApprovalAskView` 增 `scope` / `grantKey` |
| 审批 answerer | `dasep-desktop/host/dasep-approval.ts` | 从请求取 `callId` → `takePolicyAsk` 分辨**策略询问**（`scope='turn'`）与**围栏提权**（`scope='once'`）；不再靠文案前缀猜 |
| 授权条 UI | `dasep-desktop/src/components/chat/PermissionAskBar.tsx`（+ `chat.module.scss`） | 按 `scope` 渲染按钮：`本回合允许` / `仅本次允许`，并加一行作用域说明（`-reason` / `-hint` 两行） |
| 档位订阅 | `dasep-common/src/types/sandbox-mode-store.ts`（增 `subscribeSandboxMode`） | 档位**真的变了**才通知（同档重复设置不通知），供隐藏集合即时重算 |
| 指令出口 | `dasep-desktop/host/dasep-skill-guard.ts` | 同时装配 `installSkillGuard`（决策，**无条件先装**）+ `installTurnGrants`（回合边界）+ `installToolHiding`（隐藏，按「当场试 → `ctx.inject(['tools'])` 等就绪 → 降级」三级处理）。⚠️ **刻意不写 `export const inject`**：否则 `tools` 万一不可用会连硬拒一起失效 |
| 提示词 | `dasep-desktop/host/dasep-prompt.ts` | 三档 runtime context 文案与新行为对齐（危险 / 联网命令、`web_fetch`、装插件、受保护配置会弹授权） |
| UI | `dasep-desktop/src/components/chat/PermissionPicker.tsx` | 三档描述按矩阵改写（只解释行为，判定不在这层） |
| 配置真源 | `config/permission-matrix.json` | `decisions.ask` 文案 + 新增 `approvalScope` 说明（记多久 / 键是什么 / 边界在哪） |
| 测试 | **新** `tests/permission-matrix.test.ts`；扩写 `tests/skill-guard-dsh.test.ts` | 引擎 7 组 + 隐藏集合/档位订阅 3 组 + 装配 9 例 + **回合级授权 6 例** |

> **2026-11-10 增量（第三个选项「始终允许」）**：上表「授权条 UI / 授权记忆 / 回合边界 /
> 策略闸门」四行按此增量理解 —— 授权条策略询问由两项变三项（`禁止操作` / `始终允许` /
> `本回合允许`，沙箱提权仍两项）；`approval/respond` 增可选 `remember='session'`，
> `approval-store` 增 `sessionGrants` / `hasSessionGrant` / `hasGrant`；
> `guards.ts` 询问前改读 `hasGrant`（回合 ∪ 会话）；`noteTurn` 只清回合记忆，
> `agent/disposed` → `clearTurnMarks` 连会话记忆一起清（不落盘、不跨会话、不跨重启）。

### 8.2 数据流

```mermaid
flowchart TB
    UI["输入框下方权限按钮"] -->|"/permission <mode>"| SP["DSH sandboxPolicy<br/>（围栏用，权威）"]
    UI -->|"dasep/sandbox/setMode"| MS["sandbox-mode-store<br/>（DSH 进程内存镜像）"]
    Call["模型 tool/call"] --> PW["tools/pre-execute 瀑布"]
    PW --> SG["dasep-skill-guard"]
    MS --> SG
    CFG["~/.dasep/config/permission-matrix.json"] -->|"mtime 缓存"| SG
    SG -->|allow / sandbox| OK["放行 → 围栏（fs-sandbox / pwsh-sandbox）"]
    SG -->|deny| NO["{kind:'deny'} → 模型停止并提示切档"]
    SG -->|ask| ASK["{kind:'ask'} → ApprovalService → approval/request"]
    MS -->|"档位订阅（仅真变档才通知）"| TH["tool-hiding：按当前档算 hide 集合"]
    TH -->|"agent/created / 切档重算"| RS["agent.ctx.tools.restrict({deny})<br/>→ 该档 hide 的工具从模型清单消失"]
    RS -.->|"隐藏失败（未注册名 / 无 agent scope）"| NO
    ASK --> AP["dasep-approval answerer → approval-store(pending)"]
    AP --> BAR["PermissionAskBar（与围栏提权共用同一条）"]
    BAR -->|授权 / 禁止| DEC["allowed-once / rejected"]
```

### 8.3 三档实际行为（v1）

| 操作 | 只读 | 工作空间写入 | 完全访问 | 依据（矩阵键） |
|---|:--:|:--:|:--:|---|
| 读文件 / 检索 | ✅ | ✅ | ✅ | `tools.fsRead` |
| 写 · 工作目录内 | 🟥 | ✅ | ✅ | `tools.fsWrite` |
| 写 · 工作目录外 | 🟥 | 🟡 围栏拦 → 提权审批 | ✅ | 归围栏（`enforcement.paths = sandbox`） |
| 命令 · 只读类 | 🟥 | ✅ | ✅ | `commands.readOnly` |
| 命令 · 写 / 构建类 | 🟥 | ✅ | ✅ | `commands.mutate` |
| 命令 · 危险 / 不可逆 | 🟥 | 🟡 **ask** | ✅ | `commands.dangerous` |
| 命令 · 联网类 | 🟥 | 🟡 **ask** | ✅ | `commands.network` |
| `web_search` | ✅ | ✅ | ✅ | `tools.webSearch` |
| `web_fetch` | 🟥 | 🟡 **ask** | ✅ | `tools.webFetch` |
| 装插件 / 代码执行 / 委派 / 工作流 | 🟥 | ✅ / 🟡 | ✅ | `tools.pluginAdmin` / `codeExec` / `delegate` / `workflow` |
| 保护路径（`~/.dasep/**`、`*patch.yml`、`.git/`） | 🟥 | 🟡 ask | 🟡 ask | `paths.protected` |

加粗的 🟡 是本次**新引入的询问**（只读档那几格是本次**新补上的拦截**）。只读档的「写 / 命令 / 委派 / 工作流」四组配的是 **`hide`**：工具会**从模型可见清单里消失**（`agent.ctx.tools.restrict`），模型连尝试的机会都没有；`run_code` / `web_fetch` / `plugin_admin` 配的是 `deny`（仍可见，但一调就被硬拒）。`hide` 执行失败时回落成 `deny` 兜底——**只会退化成现状，绝不会放开**。

### 8.4 已知边界（v1 明确不做）

1. **`${workspace}` 占位按「任意位置」保守匹配**：策略层拿不到工作区根（档位/工作区单源 P6 之后才能精确），所以 `${workspace}/.git/**` 等价于「任何 `.git/` 写入都要问」。
2. **命令分类只是降噪 / 审计，不是安全边界**：`pwsh -EncodedCommand`、`bash -c`、变量拼接、写脚本再跑都能绕。真边界是围栏。
3. **档位仍是两份事实源**（vendor `ctx.sandboxPolicy` vs `sandbox-mode-store` 镜像）→ P6。
4. **写入档的「危险 / 联网命令 = ask」是产品取舍**：Codex 在区内直放；矩阵现在配的是 ask。不想问就把 `policy.workspace-write.commands.dangerous/network` 改成 `allow`（改完立即生效，不必重启）。
5. **`hide` 只对「按 agent 作用域可见」的工具有效**：`restrict` 过滤的是**继承来的**工具面（全局层 + 各祖先层）。若某个工具是被 agent **自己那一层**注册的，restrict 摘不掉它（vendor 语义），此时由 `guards.ts` 的 `deny` 兜底。
6. **没有「本回合拒绝记忆」**：用户点「禁止操作」只否掉那一次调用；同类操作再次发起**仍会询问**（不替模型把一整类操作封死一整个回合）。超时（120s）同理，不写任何记忆。
7. **回合记忆只在「策略询问」上生效**：围栏提权那条（越界写）vendor 明写 "applies only to this call"，所以前端按 `scope='once'` 显示「仅本次允许」——**同一个弹条、两种作用域**，别当成 bug。
8. **未做**：P4 的「一直允许」（目录类**不可实现**，见 §4）、P5 保护路径的**运行期**判定（现在是静态 glob，不是内核级只读）、P6 档位单源。

### 8.5 怎么改、怎么验

- **改行为**：改 `~/.dasep/config/permission-matrix.json`（mtime 缓存 → **立即生效**）；仓库侧改 `config/permission-matrix.json` 后重跑 `node scripts/dev-all.js --ensure-dsh-env` 重新播种。
- ⚠️ 改 `dasep-common/src/**` 后**必须重编 dist**：`node node_modules/typescript/bin/tsc -p dasep-common/tsconfig.json`（DSH 进程 import 的是 `dist`，不重编会出现"导出找不到"）。
- 验：`node --test tests/permission-matrix.test.ts tests/skill-guard-dsh.test.ts`；前端与 host 用 `node node_modules/typescript/bin/tsc -p dasep-desktop/tsconfig.json --noEmit`。

### 8.6 `hide` 的执行段（真隐藏，2026-10-13 补）

**为什么单独一段**：`tools/pre-execute` 只能做到「模型看得见、一调就被拒」——模型仍会把 token 花在一个永远不可能成功的工具上。`hide` 的语义比 `deny` 强一格：**根本不出现在 tool 清单里**。这要靠 vendor 的 `ctx.tools.restrict({ deny })`，而它是**按 agent 作用域**生效的（`agent.ctx.tools.restrict`，返回 lift 用的 disposer），不在单次调用的语境里，故独立成段（`tool-hiding.ts`）。

**时机**：

| 事件 | 动作 |
|---|---|
| `agent/created` | 按**当前档**算隐藏集合 → `restrict` 挂限制 |
| `sandbox-mode-store` 档位订阅 | 切档后**先 lift 旧限制再挂新集合**（只读 → 可写时被藏的 `write`/`pwsh` 重新出现） |
| `agent/disposed` | lift 该 agent 的限制并清状态（不放任 disposer 泄漏） |
| `tools/change` | **补挂**一次（preset 工具可能晚于 `agent/created` 注册完成）；用 `syncing` 守卫避免被自己的 `restrict` 递归触发 |
| 插件销毁（cordis effect cleanup） | lift 全部 |

**两条硬约束**：

1. `tools.restrict()` 对**未注册的工具名会直接抛异常**（矩阵列了 33 个名字，实际注册的少于此）→ 隐藏集合必须与 `ctx.tools.schemas(agent)` 返回的真实工具名**求交集**（`hiddenToolNames(matrix, mode, available)`）。
2. **任何一步失败都不抛异常、不阻断调用**，只打 warn 并**回落 `guards.ts` 的硬拒**：`hide` 在拦截层本来就按 `deny` 处理，所以「藏不住」只会退化成现状，不会变成「放开」。这是为了不重演 2026-10-13「拦截器抛异常 → 工具失败 → 模型反复重试」。

**为什么和 skill-guard 同进程**：`agent/created`、`tools/change` 与 `tools/pre-execute` 都在 **DSH 进程**发射；`agent.ctx` 也就是 DSH 里那个 agent 作用域。装配入口 `dasep-desktop/host/dasep-skill-guard.ts` 因此同时装 `installSkillGuard`（决策）+ `installToolHiding`（隐藏）。⚠️ 这里**刻意不写 `export const inject`**：`inject` 是插件级激活前置，`tools` 一旦不可用会连 `guards.ts` 的硬拒一起失效；改为「当场有 `tools` 就装 → 否则 `ctx.inject(['tools'], cb)` 等就绪 → 都没有就降级 warn」。改完跑 `node scripts/dev-all.js --ensure-dsh-env` 由 dsh-hmr 热重载。

**日志判据**（`~/.dasep/logs/<date>/app.log`，logger `dasep-skill-guard`）：

- `hide 生效：已从模型可见清单摘除工具`（带 `mode` / `count` / `tools`）→ 隐藏成功；
- `hide 失败：工具未能隐藏，已回落为硬拒` → 看 `error`（多半是未注册名或 agent 作用域不可用）；
- `档位变化，重算工具隐藏集合`（带 `mode` / `agents`）→ 每次**真变档**一条；同档重复设置不产生日志（`setSandboxMode` 只在真变化时通知）。

### 8.7 回合级授权记忆（2026-10-13 补）

**问题**：`ask` 落地后是**一次调用一次授权**——同一次回复里命中几个 `ask` 格就弹几次条（写 / 命令类工具没声明并发安全 ⇒ 独占 ⇒ 串行执行，所以是「弹一次、批一次、再弹下一次」）。用户要的是：**授权一次，本回合内同类不再问；下一条消息重新开始问。**

**为什么只能自己实现**（三层都指向 per-call）：

| 层 | 事实 |
|---|---|
| vendor `ApprovalService` | 每次 `request()` 独立落 `approval/asked` + `approval/decided`，**无任何回合级缓存**；`allowed-once` 是唯一授权值 |
| vendor `approveEscalation` | 注释明写 "applies only to this call"；请求 mode 等于当前 effectiveMode 时直接放行、不问 |
| vendor outcome 归一 | `decide()` 里 `OUTCOMES.includes(outcome) ? outcome : 'unavailable'` ⇒ **不能借 approval 通道传回合语义**（自定义返回值会被吞成 `unavailable`） |

→ 所以记忆只能存在 **`approval-store` 这个同进程单例**里，由 skill-guard 在下次询问前读。

**设计（三件事）**

1. **键 = 矩阵格子**，不是工具名：`verdict.source`（`tools.webFetch` / `commands.dangerous` / `paths.protected`）。即用户批准的是**一类操作**。注意 `hide`/`deny` 不会走到这里（不问），`sandbox` 也不走（归围栏）。
2. **回合边界 = `agent/pre-step` 的 `turn` 号**：`turn-grants.ts` 订阅 `agent/pre-step` → `noteTurn(sessionId, turn)`；`turn` 变了就清空该会话的授权集合。**同一回合内多个 step 的 `turn` 号不变**，`noteTurn` 幂等（不会把授权自己冲掉）。`turn/start` 那类是**会话日志事件**（`session.append`），挂不上 cordis。
3. **分辨两条来源**：vendor 的 `PreToolDecision.ask` 只有 `reason` / `displayReason` 两个自由字段（**没地方放作用域**），所以 skill-guard 返回 ask 前用**同一个 `callId`** 往 store 登记 `registerPolicyAsk(callId, sessionId, grantKey)`；answerer 收到请求时 `takePolicyAsk(req.callId)`：取到 ⇒ `scope='turn'`，取不到 ⇒ `scope='once'`（提权）。**不看文案前缀**，vendor 改措辞也不失效。

```mermaid
sequenceDiagram
    participant M as 模型
    participant G as skill-guard（pre-execute）
    participant S as approval-store（DSH 进程单例）
    participant A as dasep-approval answerer
    participant U as 用户（授权条）

    Note over G,S: agent/pre-step → noteTurn(sess, turn=7)（换回合即清空）
    M->>G: pwsh { command: "rm -rf build" }
    G->>S: hasTurnGrant(sess, "commands.dangerous")?
    S-->>G: false
    G->>S: registerPolicyAsk(callId, sess, "commands.dangerous")
    G->>A: { kind:'ask' } → ApprovalService → approval/request(callId)
    A->>S: takePolicyAsk(callId) → 命中 ⇒ scope='turn'
    A->>U: 弹条：按钮「本回合允许」
    U->>S: respond(id, true) → grantTurn(sess, "commands.dangerous")
    Note over G,S: 同回合后续同类调用
    M->>G: pwsh { command: "git reset --hard" }
    G->>S: hasTurnGrant(sess, "commands.dangerous") → true
    G-->>M: next() 直接放行（不弹条）
    Note over G,S: 用户发新消息 → pre-step turn=8 → noteTurn 清空 → 重新询问
```

**语义边界（别当成 bug）**

| 情形 | 行为 | 理由 |
|---|---|---|
| 同一回合、同一格子 | ✅ 不再询问 | 这就是本次要的 |
| 同一回合、**不同**格子（`web_fetch` vs `plugin_manager` vs `commands.network`） | 🟡 仍询问 | 用户批准的是「一类」，不是「一切」 |
| 用户点「禁止操作」 | 🟡 同类再发起**仍会问** | **不记「已拒绝」**：拒绝只否掉那一次，不替模型封死一整类操作 |
| 120s 超时 | 同上（不写记忆） | 没人表态就不该放行，也不该封死 |
| 拿不到会话 id / `callId` | 退化为一律询问 | fail-safe：认不出就不许「不再问」 |
| 围栏提权（越界写） | 仅本次（按钮显示「仅本次允许」） | vendor 只认 per-call |

**日志判据**（logger `dasep-skill-guard` / `dasep-approval` / `dasep-ui.permission-ask`）：

- `本回合已授权，同格调用直接放行（不重复弹授权条）`（带 `source` / `sessionId`）→ 记忆命中；
- `发起授权询问`（新增 `sessionId` / `callId`）→ 记忆未命中，确实弹了；
- `收到审批请求`（带 `scope` / `grantKey`）→ `scope=turn` 是策略询问、`scope=once` 是围栏提权；
- `弹出授权条`（带 `scope`）→ 前端按 scope 渲染出哪一个按钮文案。

**验证**：`tests/skill-guard-dsh.test.ts` 里「回合级授权」6 例（同格放行 / 换回合重置 / 格子粒度 / 拒绝不记忆 / 无会话不记忆 / pre-step 幂等与原样返回 `next`）。

### 8.8 提示词测试语料：把矩阵逐格变成可粘贴的提示词（2026-10-13 补）

人工点检三档行为时最麻烦的是「想不起该说什么话才能触发某一格」。于是把矩阵的**每一格**翻译成
一句可以直接粘进输入框的提示词，并让**判定引擎自己守着这份语料**：

| 文件 | 作用 |
|---|---|
| `dasep-desktop/data/permission-test-cases.ts` | **语料真源**：19 类 × 3 档 = **57 个 case**（`expect` 决策 + 可复算的 `probe` + 一句 `prompt` + 备注）、**17 条集合操作**提示词 |
| `dasep-desktop/data/permission-test-prompts.md` | **生成物**（人读）：决策词表 / 三档对照速查 / 逐档明细 / 集合操作 / 覆盖度 / 已知边界。⚠️ 别手改 |
| `scripts/gen-permission-prompts.mjs` | 渲染落盘：`pnpm gen:perm-prompts` |
| `tests/permission-prompt-corpus.test.ts` | 守护（10 例）：逐格 `decideToolCall()` 复算（`decision` + `source` 双比对）、探针工具名必须在册、三档 × 分类笛卡尔积完整、集合操作覆盖全部类、**md 与渲染结果逐字节一致** |
| `dasep-desktop/data/permission-user-prompts.json` | **用户输入语料真源**：11 矩阵行 × 3 档 = **33 个 cell**，每个 cell 1–2 句可直接粘进聊天窗口的提示词，另含 6 条复合场景 + 三档综合提示词 |
| `dasep-desktop/data/permission-user-prompts.md` | **生成物**（人读）：按矩阵分类的复制粘贴清单 + 复合场景 + 验收要点 |
| `scripts/gen-user-perm-prompts.mjs` | 渲染落盘：`pnpm gen:user-perm-prompts` |
| `tests/permission-user-prompts.test.ts` | 守护（4 例）：JSON schema 完整、33 cell 齐且决策合法、合并场景引用存在、综合提示词非空 |

设计要点：**语料里的期望必须能被引擎复算出来** —— 改了 `config/permission-matrix.json` 而忘了改语料，
测试直接红。这是防「文档说 A、代码做 B」的结构性手段（与 `tests/cordis-yml-sync.test.ts` 同一思路）。

唯一没有 `probe` 的格子是「工作区外写入」（路径边界归围栏，策略层故意不判），
测试改为校验矩阵 `policy.<mode>.paths.writeOutsideWorkspace === "sandbox"`。

> 语料顺带暴露了一个真实缺口（已记进生成物的「已知边界」）：回合级授权记忆只对**串行**发起的同格调用生效；
> `web_fetch` / `web_search` / `read` / `subagent` 是并发安全工具，模型把多个同类调用放进**同一条消息**时
> 会在同一批里各问一次（授权条一次只显示一条）。待办：同格 pending 去重 / 批准后自动放行同格 pending。
