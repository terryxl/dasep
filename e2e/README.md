# 数字员工 E2E 测试

对应需求文档：`docs/dasep/digital-employee-test-case.zh.md`（TC-101～TC-271）。
执行方式：Playwright（`@playwright/test`，用系统 Chrome，不下载 chromium）。

## 跑法

```bash
# 1. 起环境（DSH 18818 + 前端 1420 + 桌面壳；冷启动 20–40s）
pnpm dev:all

# 2. 跑全部
pnpm test:e2e

# 3. 单条 / 单文件
pnpm exec playwright test -g "TC-102"
pnpm exec playwright test e2e/employee.e2e.ts

# 4. 打开失败现场（trace / 截图 / HTML 报告）
pnpm exec playwright show-trace test-results/<用例目录>/trace.zip
#    HTML 报告：artifacts/playwright-report
```

开关：

| 环境变量 | 作用 |
| --- | --- |
| `DASEP_BASE_URL` | 覆盖入口地址（默认 `http://localhost:1420`） |
| `E2E_WITH_MODEL=1` | 允许跑「依赖真实 LLM 轮次」的用例（默认跳过） |
| `E2E_EMP_NAME` / `E2E_EMP_NICK` | 覆盖 TC-101 落库用的员工名 / 昵称 |

## 目录与分工

| 文件 | 范围 |
| --- | --- |
| `support/dasep.ts` | RPC 信封、wire 类型、`api.*`、一次性员工/群工厂、收尾、页面辅助。**所有 spec 共用** |
| `employee.e2e.ts` | §1 创建（TC-101/102）、§2 编辑改名（103/104）、§3 启停（105/106）、§4 删除（107/108）、§18 展示标记（132/133）、§19 发消息（134） |
| `employee-chat-team.e2e.ts` | §5 单聊（109/110）、§6 群聊 @（111/112）、§7 群聊与成员（113/114）、§8 删群（115）、§9 删对话（116/117） |
| `employee-task-approval.e2e.ts` | §10 派发（118/119）、§11 任务对话（120）、§12 会议（121/122 骨架）、§13 审批（123/124 骨架）、§14 叫停（125） |
| `employee-task-board.e2e.ts` | §28 发布入口（158/159 可跑；160/161 骨架）、§27 五 tab（152～157 骨架） |
| `employee-memory-routine.e2e.ts` | §15 记忆蒸馏（126/127）、§16 IM（128/129）、§17 常驻职责（130/131）、§20 设置页（135/136 骨架） |
| `employee-pending.e2e.ts` | 其余用例（TC-137 起）逐条登记为 `test.fixme`，注释写明卡在哪类前置 |

`playwright.config.ts` 的 `testMatch` 是 `**/*.e2e.ts`，所以 `support/dasep.ts` 不会被当成测试收进来。

## 数据策略（重要）

- **文档口径的员工（`小测 / 小测同学`）不删**：员工名有「删除后不复用」的永久登记（`dasep_roster_name`），
  删掉会让下次同名回归直接报「已被永久占用」。TC-101 首跑落库，重复设备跑时名字与昵称同时加 `MMDD-HHmmss` 后缀。
- 其它用例一律 `createTestEmployee()`（名字唯一）→ 末尾 `disposeEmployee()`（先 `setStatus:disabled` 再 `remove`）。
- 群聊同理：`createTestTeam()` → 末尾 `removeTeam()`（删群会级联清成员 / 消息 / 任务）。
- 有进行中任务的员工**停不掉**（后端会抛「还有 N 个进行中的任务，跑完再停用」），所以用例收尾先清群再清人。

## 文档口径 vs 实现（实测差异，均已留档，未硬编码失败断言）

| # | 文档写的 | 实际实现（2026-11-08） | 处理 |
| --- | --- | --- | --- |
| 1 | TC-101 五步向导：下一步 / 上一步 / 试聊 | `EmployeeWizard.tsx` 单页表单，保存后直接进单聊，无分步、无试聊按钮 | `test.fixme` 留档；主流程按实测路径写 |
| 2 | TC-104 单聊工具条「运行设置」 | `EmpSettingDialog` 已实现，但 `Employees.tsx` 里没有 `setEmpSetting(...)` 调用，页面上无入口 | 改走「员工 … → 设置（编辑向导）」；另留 `test.fixme` |
| 3 | 模型保持默认 `deepseek-official` | 下拉只剩「默认（跟随设置）」（空值）+ 两个自定义模型 | 断言 `model === ''`（= 跟随全局默认） |
| 4 | 名称与昵称同一命名空间 | 昵称撞名被硬拒并出红字；**名称撞名实测被放行**（缺陷候选） | 只断言昵称，名称重名未写断言 |
| 5 | 行形态「昵称（名字）」 | 属实；顺序固定、全角括号 | 已在 TC-101/132 断言 |
| 6 | 「…」菜单有「发消息」(mailbox) | `EmployeeMenu.tsx` 里该入口整段被注释 | TC-134 `test.fixme` |
| 7 | 任务八态（TC-144） | 2026-11-07 起改**九态**（新增已转死信），逐态核对改按 TC-245 | TC-144 标 `skip` 并注明改按 245 |
| 8 | TC-166 上下文模式 | 已下线（`context_mode`），DB 列保留兼容 | `skip` 并注明 |

## 已知未跑通项

本批代码按用户要求「先不跑通、先把代码写完」。以下选择器是**按源码推断、尚未实跑**，首跑可能需要微调（文件里都标了「待核」）：

- 群聊 `TeamMemberDialog` 的内部控件（TC-114）与群成员列表
- 任务详情页的动作按钮与文案（TC-120、152～157）
- 常驻职责编辑页的时间字段（TC-130）
- IM 绑定页（`ImBindingPage`）里「选员工 → 出码」的操作路径（TC-128）
- 任务板 tab 容器的 class 名（`[class*="boardTab"]`）
