# 能力与技能目录口径

> 这份文件是给模型看的说明书，**不是真源**。真源是
> `config/permission-matrix.json` 的 `toolGroups`、`dasep-common` 的能力归一函数，
> 以及 `dasep_skill` 表当前已安装且启用的记录。
> 每次生成草案时，服务端会把这两个清单**现读**后以
> `## 当前可用能力清单` / `## 当前可用技能清单` 两段拼进提示词；以那两段为准。
> 服务端在 `employee/upsert` 与 `teamProvision` 两处都会做「在册硬拒」，编造名字会整次失败。

## 能力白名单（capabilities）

草案里允许出现的名字，只有两类：

1. 权限矩阵 `toolGroups` 的**组名**（如 `fsRead`），服务端 `normalizeCapabilityAllowlist` 会展开成该组全部真实工具名；
2. 组内某个**具体工具名**。

另外 `mcp__*` 前缀是外部 connector 工具，名字由 MCP server 决定、不进矩阵，服务端放行。

在册口径 = 矩阵 `toolGroups` 展开名 ∪ 员工协作工具（`collab-contract.ts` 的
`EMPLOYEE_COLLAB_TOOL_SET`）∪ `mcp__*`。任何不在册的字符串都会在
`employee-rpc.ts#upsert` / `validateTeamDraft` 抛「能力白名单含未在册的工具」。
生成侧会先把编造名剔除；剔完为空时补系统默认能力。

**创建团队/员工时服务端自动补齐的「完整默认能力集」**（模型不需要也不能重复写）：
真源是 `domain/capabilities.ts#DEFAULT_EMPLOYEE_CAPABILITIES`，与员工创建向导默认勾选同一份，含两部分——
1. 基础工具：`read` / `read_image` / `grep` / `glob` / `write` / `edit` / `str_replace_editor` / `web_fetch` / `ask_user_question`；
2. shell 工具：`pwsh` / `bash`（2026-12-07 起默认勾上——产出型岗位要能跑 `npm install` / `npm run build`；
   能否真执行取决于 sandboxMode：read-only 档在权限矩阵里是 hide，勾了也用不了）；
3. 9 项全员协作面：`task_report` / `task_complete` / `task_ask` / `task_list_mine` /
   `teammate_message` / `task_delegate` / `team_chat_say` / `team_chat_read` / `routine_manage`。

服务端在草案校验（`validateTeamDraft`）与落库（`provisionTeam`）两处都会并入这份全集并去重保序。
**2026-11-26 修复**：此前只补协作面，模型漏写基础工具时新建员工连文件都读不了；现在全部一并补。
模型只需按岗位补这份默认集**之外**的能力（如 `run_code` / `subagent` 等）；存量员工编辑不会自动加回被用户取消的勾选。

**可见工具还要再过三轴交集**：权限档 × 任务复杂度档（light/strong）× 技能轴。
所以「配了能力」不等于「模型一定看得见」；light 档会把非 `LIGHT_TOOL_IDS` 的工具摘掉。

## 三档 sandboxMode

| 值 | 含义 | 什么时候给 |
|---|---|---|
| `read-only` | 只读，不能写盘 | 只做检索、问答、审核类岗位 |
| `workspace-write` | 可在团队工作空间内写 | **默认**，绝大多数产出型岗位 |
| `danger-full-access` | 完全放开 | 内置团队构建助手一律不给，需真人手工配置 |

不显式给 `sandboxMode` 时新员工默认 `read-only`，产出型岗位会干不了活，所以草案里每个岗位都要写。
生成侧会把除 `read-only` 以外的值一律收敛成 `workspace-write`，不会给出 `danger-full-access`。

## 技能（skills）

`skills[]` 存的是 `dasep_skill.name`（kebab-case），**不是 id**。
`employee-store.ts` 的 `installedSkillNames` 会做引用硬拒：未安装或 `enabled=0` 的技能名一律抛错。

可用技能名由服务端从当前库现读后注入提示词，本文件**不列固定名字**：不同机器上安装的技能包不同，
抄一份死清单只会让模型写出本机没有的技能。`teamProvision` 在落库前还会按
「已安装且启用」再过滤一次，所以草案里写了没装的技能是安全的（会被静默丢掉）。

本功能自带的内置技能 `dasep-employee-team-builder` 是**管家专用**（引导建团队），
服务端注入清单时已排除，不要把它配给新建的业务员工。

## 模型（model）

留空串 = 跟随全局默认。非空必须是 `<provider>:<modelId>`。
`teamProvision` 一律留空，不替用户挑模型；草案里也没有这个字段。
