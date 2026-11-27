# TeamDraft 输出契约

> 后端类型：`backend/src/domain/team-provision/contract.ts` 的 `TeamDraft`（零依赖纯类型，
> 经 `domain/index.ts` 桶导出供前端复用）。这份文件是给模型看的说明书。
> 示例里的 `<…>` 是占位符，**不是预设业务**：实际取值一律来自用户自己的描述。

## 结构

```json
{
  "teamName": "<取自用户自述的团队名>",
  "teamPrompt": "<这个群全体共读的设定：服务对象 / 数据口径 / 权限与发布 / 交付去处>",
  "business": "<用户原文，由系统填入，模型不要输出>",
  "employees": [
    {
      "key": "<英文 kebab-case 岗位标识>",
      "name": "<中文岗位名>",
      "role": "<这个岗位负责什么>",
      "persona": "<可直接当系统提示词用的第二人称人设，含业务背景>",
      "capabilities": ["<本次可用能力清单里的名字>"],
      "skills": ["<本次可用技能清单里的技能名>"],
      "tags": ["<用户自述里的业务词>"],
      "sandboxMode": "workspace-write"
    }
  ],
  "quota": { "maxEmployees": 8, "maxMembers": 12 }
}
```

`business` 与 `quota` 都是可选扩展位：前者由服务端填入用户原文，后者模型不需要输出。

## 字段约束

| 字段 | 类型 | 约束 |
|---|---|---|
| `teamName` | string | 1–40 字，非空；不得与已有团队或历史占用名冲突 |
| `business` | string | 用户原文，仅用于写进人设上下文与审计，≤2000 字 |
| `teamPrompt` | string | 可选，≤2000 字。只写**群级**事实与边界（服务对象 / 数据口径 / 权限与发布 / 交付去处），**不写某个岗位的做法**（那属于 `persona`）；自述里没有的信息写「待补」，不要编。省略 = 不注入（用户可以事后在群设置里补） |
| `employees` | array | 1–6 个；同一草案内 `key` 与 `name` 不得重复 |
| `employees[].key` | string | 岗位标识，kebab-case，仅用于去重与前端展示 |
| `employees[].name` | string | 1–24 字；员工名**永久不可复用**，冲突时服务端加后缀 |
| `employees[].role` | string | ≤200 字 |
| `employees[].persona` | string | ≤1200 字；会原样落 `dasep_employee.persona`，由 `employee-prompt.ts` 每轮动态拼装 |
| `employees[].capabilities` | string[] | 能力白名单，必须全部在册（清单每次请求动态注入，见 capability-catalog.md） |
| `employees[].skills` | string[] | `dasep_skill.name`，未安装的由服务端静默过滤 |
| `employees[].tags` | string[] | ≤16 个、单个 ≤24 字，服务端清洗去重 |
| `employees[].sandboxMode` | enum | `read-only` / `workspace-write` / `danger-full-access`（本功能只用前两档） |
| `quota` | object | 可选；只允许 `maxEmployees` / `maxMembers` / `maxTasks` / `maxMeetings`，非负整数 |

## 服务端固定补的东西（不要写进草案）

- 内置管家（`is_builtin=1 AND kind='lead'`）自动进群，且 `leadEmployeeId` 默认指向它。
- 团队 `workspace_path` 由 `defaultTeamWorkspace` 生成绝对路径。
- 每个员工的 `model=''`（跟随全局默认）、`status='active'`、`longTermMemory` 默认开。
- `capabilities` 留空时补系统默认能力（空白名单会让员工一个本地工具都拿不到）。
- 每个新员工的白名单自动并入 8 项协作能力（汇报/交付/求助/查单/同事消息/转派/群聊发言与读消息），
  与员工创建向导默认勾选同源；模型不需要写、写了也会被去重，存量员工编辑不会被加回。
- 群聊会话（`chatKind='team'`）与 `TEAM.md` 在首次群聊时惰性创建，不需要草案里声明。

## 提交结果

`teamProvision` 返回：

```json
{
  "teamId": "uuid",
  "teamName": "<实际落库名，可能与草案不同（名字冲突加了后缀）>",
  "leadEmployeeId": "uuid（内置管家）",
  "employees": [{ "key": "<岗位标识>", "id": "uuid", "name": "<员工名>", "skills": [], "capabilities": [] }],
  "memberCount": 4
}
```

`memberCount` = 业务员工数 + 1（内置管家）。
