# dasep-approval

> **审核中心 ★**
>
> - 职责分层：L4 执行与协同　目录 `dasep-plugins/execution-collaboration/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 23 行、§4 第 23 项、§6 依赖图

## 职责

"这一次要不要人批"的唯一裁决者。核心设计是注册式回答器——它定义插槽，不知道谁会来填（2.3 无环依赖的关键）

## 功能清单

- 内核桥接：审核阻塞在工具调用链上，未审核数据不进模型上下文
- ★ 策略引擎：加载 1.8 四层规则（连接器实例 / 动作 / 参数模式 / 风险默认），命中即判定 pass/approve/redact/limit/block
- 内部审核收件箱：待审列表、详情、批量处理、通过 / 驳回 / 转交 / 加签
- ★ 注册式回答器：registerAnswerer(channel) —— 桌面端收件箱、IM、外部 OA 各自注册，审批插件不反向依赖任何连接器
- 外部 OA 桥接：泛微 / 蓝凌等，发起审批 + 回调 + 状态查询
- 审核单标准化：业务类型、单据、金额、风险级别、附件、变更前后差异
- 数据边界：redact 动作先脱敏再返回；原始返回报文明文不落盘（L-5）
- 超时与升级：onTimeout: reject（fail-closed）+ 超时升级到上级
- 幂等：不重复推送、不重复计票
- 审核人鉴权：审核人须持该资产授权，越权审核直接拒绝并审计
- 留痕：全过程进 dasep-audit
- ws 下行接收 + UI 上抛（发侧）：订阅 `approval.pending`（待审数据→inbox）/ `approval.result`（审批结果→notification），收到 `ctx.dasepUi.push` 上抛 + 记日志（`src/sections/ws-inbound.ts`）

## 数据所有权

approval_task（类别 C：审核运行态）

## 依赖

硬依赖：dasep-notify、dasep-rbac、dasep-store-sql

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做连接器协议适配
- 不依赖任何具体连接器（靠注册式）
- 不实现外部审批系统的业务流
- 不做权限判定（→ rbac）
- 不存被审核数据原文

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
