# DASEP 功能模块插件索引

> 功能模块插件 = 前端页面 bundle + 后端能力引用，前后端一体化。
> 规范见 [`module-plugin-spec.zh.md`](./module-plugin-spec.zh.md)；能力插件体系见 [`plugin.zh.md`](./plugin.zh.md)。

## 模块清单（7 个）

| 模块 id | 名称 | 前端页面 | 后端能力 | 打包预设 |
|---|---|---|---|---|
| `dasep-knowledge` | 资料库 | kb.search | knowledge-ingest / rag-bridge / store-vector / doc-pipeline | 制造/办公开，电商/门店可关 |
| `dasep-automation` | 自动化 | auto.editor | workflow / session / notify | 各行业默认开 |
| `dasep-workflow` | 工作流编排 | wf.editor | session / connector-core | 各行业默认开 |
| `dasep-authority` | 我的授权 | auth.page | rbac（裁决在内核） | 默认开 |
| `dasep-business` | 企业业务 | biz.{overview,approval,form-assist,risk-control,pre-audit,process} | connector-core / session / approval / channel | 制造业开；子能力可再裁 |
| `dasep-employee` | 数字员工 | employee.employees | （S1–S21：自有 DAO/RPC + 员工会话装配 `ctx.sessions` + chat/send + 冷恢复单聊闭环 + 团队 CRUD/roster/名字不复用 + 持久 mailbox 员工间消息（不丢不重+崩溃恢复）+ 共享任务板（S13/S14 DAG+CAS+owner+任务卡片）+ TaskRouter（S15 目标解析→子任务 DAG→mailbox 派发）+ 任务执行检查点（S16 checkpoint/重试归因/失败计数）+ 市场团队示例端到端（S17 e2e-market-team.mjs）+ 团队聊天室（S18 `dasep_chat_message` + chat-store + teamChatList/teamChatSend RPC + 共享 TeamChat 组件）+ 员工模型选择（S18b `setModel` + 模型下拉直读 `session/modelCatalog` + 会话装配 selectModel）+ 会议室（S19 `dasep_meeting`/`dasep_meeting_transcript` + meeting-store + 纪要纯函数 + meetingCreate/Get/ListByTeam/Respond/Round/Close + mailbox notifyMeeting 投喂）+ 会议室 UI（S20 共享 MeetingRoom 组件 + 团队详情面板内嵌）+ 真人参与四入口（S21 聊天室真人消息投喂 / approvalPending+Respond 审批拦截 / meetingVote 投票 / interrupted_at+interrupt+resume 叫停恢复）+ 审计双记（S22 `dasep_audit` 表 + audit-store + 全链路埋点 chat/mailbox/task/teamChat/meeting/interrupt/approval + auditList RPC——员工动作 employeeId+userId 双记，不级联删除）+ 团队构建器（S23 `employee/upsert` 服务端二次校验 + `employee/remove` 级联 + 前端 5 步新建/编辑向导 + 试聊）+ 团队配额与审计报表（S24 `quota.ts` 纯函数 + DAO 四校验点超限拒 + `teamUpsert` 收 quota + 团队对话框配额输入 + 前端审计报表按员工/动作过滤 + before 游标）；persona/能力注入在 host `dasep-employee-assembly`；团队运行时能力挂 `dasep-team` 能力插件 refs） | 各行业默认开（员工管理 + 会话装配 + 单聊 + 团队管理 + 员工间消息 + 任务板 + 任务规划/派发 + 执行进度记录 + 团队聊天室 + 员工模型选择 + 会议室 + 真人参与 + 审计留痕 + 员工自助构建 + 团队配额/审计报表） |
| `video-hub` | 内容素材库 | hub.{materials,jobs} | Python sidecar（采集链，源自 hot-prompt） | 默认关，按需启用 |

## 目录约定

```
dasep-modules/<module-id>/
├─ plugin.manifest.yml   前后端一体化清单
├─ README.md             职责 / 子能力 / 依赖 / 不做 / 打包预设
├─ frontend/             前端 bundle（builtin，随主应用构建期编译，不进 pack）
│   ├─ index.ts          defineBundle({ id: "<ns>.<moduleId>", ... })
│   ├─ workspaces/       页面组件
│   └─ views/            导航 / 菜单
└─ backend/              装配入口（引用能力插件 refs / 或 Python sidecar）
```

> **命名**：核心模块 `dasep-<domain>`（bundle id `dasep.<moduleId>`）；**非核心独立模块**（外围能力，如 `video-hub`）允许不带 dasep 前缀，bundle id 相应为 `<ns>.<moduleId>`（如 `video.hub`）。
```

## 打包引用

行业包通过 `pack.yml → plugins.ref` 引用这些模块（官方信任链，跳过下载/签名/扫描），`presets` 决定开不开；不需要的行业**构建期裁剪**。

> 迁移：`dasep-desktop/src/pages/{reflect,automation,library}` 等页面组件将迁入对应模块 `frontend/workspaces/`，desktop 只留壳。
