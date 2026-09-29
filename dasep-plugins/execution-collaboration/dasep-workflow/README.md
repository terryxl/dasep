# dasep-workflow

> **自动化编排**
>
> - 职责分层：L4 执行与协同　目录 `dasep-plugins/execution-collaboration/`
> - 架构依据：[PLUGIN.zh.md](../../../docs/dasep/PLUGIN.zh.md) §2.6 第 25 行、§4 第 25 项、§6 依赖图

## 职责

把"多步骤、需要人参与、可断点续跑"的流程从会话里拿出来，做成可复用的编排

## 功能清单

- DAG 编排：多步骤业务流程定义（YAML / 表单）
- 触发源：手动、会话内、定时（cron）、事件（webhook / 连接器回调 / 审核结果 / 知识库变更）
- 步骤类型：Skill 调用、连接器调用、条件分支、循环、子工作流、人工节点、等待审核
- 断点续跑：失败 / 重启后从检查点恢复
- 重试与幂等：步骤级重试、幂等键防重复提交写操作
- 上下文传递：步骤间变量绑定与数据映射
- 运行态可观测：当前步骤、耗时、失败原因、完整轨迹
- 通知：节点级成功 / 失败（发事件给 notify）

## 数据所有权

workflow_run、workflow_run_state（类别 C：运行态）

## 依赖

硬依赖：dasep-skill-registry、dasep-connector-core、dasep-approval、dasep-notify

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做 Agent 主循环（→ session）
- 不做可视化编辑器
- 不实现业务算法（→ Skill / 连接器）
- 不存业务数据

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
