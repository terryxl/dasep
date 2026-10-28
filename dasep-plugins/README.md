# DASEP 插件体系（36 个插件）

> **本文档只做导航。** 架构定义、职责边界、数据所有权、依赖方向一律以 **[plugin.zh.md](../docs/dasep/plugin.zh.md)** 为准；本文档不重复、不覆盖、不引入新结论。
> 修改插件划分时，先改 `docs/dasep/plugin.zh.md`，再改本索引。

## 目录布局

插件按**能力职责**分目录，目录名为纯英文 kebab-case：不含 `L<n>-` 前缀，不含中文。

```
dasep-plugins/
├─ foundation/             底座与本机治理（L0）
├─ control-security/       管控与安全（L1）
├─ asset-authorization/    资产与授权（L2）
├─ ai-capability/          AI 能力（L3）
├─ execution-collaboration/ 执行与协同（L4）
├─ connectors/             连接器（L5）
├─ observability/          观测（L6）
└─ persistence/            持久化（L7）
```

> 分层编号 `L<n>` 只表达职责归属，**不是**依赖顺序。真实依赖方向见 [plugin.zh.md §6](../docs/dasep/plugin.zh.md)。

## 插件索引

| # | 插件 | 层 | 目录 | 职责 |
|---|---|---|---|---|
| 1 | [`dasep-manager`](./foundation/dasep-manager/) | L0 | `foundation/` | 客户端的单一入口与胶水层：对外承接内核事件，对内广播 dasep 事件，并把全局覆写配置收口 |
| 2 | [`dasep-janitor`](./foundation/dasep-janitor/) | L0 | `foundation/` | 客户端"水电煤"运维：保证磁盘不爆、缓存不脏、数据库不慢 |
| 3 | [`dasep-control-plane`](./control-security/dasep-control-plane/) | L1 | `control-security/` | 策略与元数据的唯一来源。定义 13 域 SPI，并提供"本地实现"这一默认实现 |
| 4 | [`dasep-installation`](./control-security/dasep-installation/) | L1 | `control-security/` | 回答"我是谁、我属于谁、我能自述什么能力"，与 control-plane 的"我能用啥"严格分离 |
| 5 | [`dasep-remote-client`](./control-security/dasep-remote-client/) | L1 | `control-security/` | control-plane 的一种远程实现。它是"连管控面的管道"，不是管控面本体 |
| 6 | [`dasep-rbac`](./control-security/dasep-rbac/) | L1 | `control-security/` | 唯一说了算"这个主体能不能用这个资产"的插件。组织授权的单一裁决点 |
| 7 | [`dasep-vault`](./control-security/dasep-vault/) | L1 | `control-security/` | 唯一能拿到明文凭证的地方。整个系统里只有它在调用瞬间把明文注入内存 |
| 8 | [`dasep-entitlement`](./control-security/dasep-entitlement/) | L1 | `control-security/` | 商业权益在客户端的唯一执行点。与 rbac 取交集：一个管"授权"，一个管"买了没" |
| 9 | [`dasep-asset-hub`](./asset-authorization/dasep-asset-hub/) | L2 | `asset-authorization/` | 6 类资产的本地生命周期中枢：注册、装卸、启用、版本、依赖、可见性 |
| 10 | [`dasep-asset-market`](./asset-authorization/dasep-asset-market/) | L2 | `asset-authorization/` | 资产发现与领用通道，只对接目录与分发，不管理本地安装生命周期 |
| 11 | [`dasep-skill-registry`](./asset-authorization/dasep-skill-registry/) | L2 | `asset-authorization/` | Skill 的入库闸门：能不能进、什么版本、风险多高 |
| 12 | [`dasep-skill-guard`](./asset-authorization/dasep-skill-guard/) | L2 | `asset-authorization/` | 把 Skill 里声明的 allow_tools 真正变成运行时的工具过滤器，并对写类操作强制审核 |
| 13 | [`dasep-prompt-library`](./asset-authorization/dasep-prompt-library/) | L2 | `asset-authorization/` | 提示词资产的内容与渲染中枢：成套、模板化、参数化 |
| 14 | [`dasep-model-router`](./ai-capability/dasep-model-router/) | L3 | `ai-capability/` | 客户端的模型配置路由层。只做"选哪个模型、用哪个 Key、够不够量"，绝不代理流量 |
| 15 | [`dasep-doc-pipeline`](./ai-capability/dasep-doc-pipeline/) | L3 | `ai-capability/` | 纯产出层：把任意文档变成"切片 + 向量 + 全文索引 + 溯源元数据"四件套，不关心存哪 |
| 16 | [`dasep-knowledge-ingest`](./ai-capability/dasep-knowledge-ingest/) | L3 | `ai-capability/` | 知识进入向量世界的唯一通道。决定"扫什么、切完写哪、多久扫一次" |
| 17 | [`dasep-rag-bridge`](./ai-capability/dasep-rag-bridge/) | L3 | `ai-capability/` | 上层 Agent 与检索世界之间唯一的门。所有 RAG 需求只依赖它 |
| 18 | [`dasep-guardrail`](./ai-capability/dasep-guardrail/) | L3 | `ai-capability/` | 内容与出网的唯一闸门：进出的内容都要过它，所有出网目的地都要过它 |
| 19 | [`dasep-input-gate`](./ai-capability/dasep-input-gate/) | L3 | `ai-capability/` | 输入闸门：上下文插入（注入源经 `systemPrompt.section()` 注册段）+ 命令拦截/分发（/ @ # 触发，按 mode 决定是否走模型） |
| 20 | [`dasep-session`](./execution-collaboration/dasep-session/) | L4 | `execution-collaboration/` | 会话是"用户 + 授权 + 资产 + 记忆 + 模型"的装配现场。本插件负责装配时机与顺序 |
| 21 | [`dasep-channel`](./execution-collaboration/dasep-channel/) | L4 | `execution-collaboration/` | 把"消息从哪来"这一维度收口到一个插件，其余插件不感知渠道差异 |
| 22 | [`dasep-approval`](./execution-collaboration/dasep-approval/) | L4 | `execution-collaboration/` | "这一次要不要人批"的唯一裁决者。核心设计是注册式回答器——它定义插槽，不知道谁会来填（2.3 无环依赖的关键） |
| 23 | [`dasep-notify`](./execution-collaboration/dasep-notify/) | L4 | `execution-collaboration/` | 全系统唯一的对外发声口。任何需要"告诉人"的事都发事件给它 |
| 24 | [`dasep-workflow`](./execution-collaboration/dasep-workflow/) | L4 | `execution-collaboration/` | 把"多步骤、需要人参与、可断点续跑"的流程从会话里拿出来，做成可复用的编排 |
| 25 | [`dasep-team`](./execution-collaboration/dasep-team/) | L4 | `execution-collaboration/` | 团队运行时能力插件：roster（Lead/teammate/human + 名字永久不复用，S9 已落地契约）+ 持久 mailbox（S11 存储层 + S12 员工间消息运行时已落地）+ 共享任务板（S13 存储层已落地：DAG+CAS+owner）；照抄 DSH `agent-team` 语义自建（不 import），插件不直连 storage |
| 26 | [`dasep-connector-core`](./connectors/dasep-connector-core/) | L5 | `connectors/` | 所有连接器的唯一公共机制层，也是"action 变成 Agent 工具"的唯一地点 |
| 27 | [`dasep-connector-generic`](./connectors/dasep-connector-generic/) | L5 | `connectors/` | 运行时后台 UI 动态创建连接器实例，无需编译发布。长尾业务系统的接入方式 |
| 28 | [`dasep-connector-suite`](./connectors/dasep-connector-suite/) | L5 | `connectors/` | 把 8 大领域的企业系统适配做成"配置化 adapter 商品"。收敛"每厂商一个插件"的做法 |
| 29 | [`dasep-connector-commerce`](./connectors/dasep-connector-commerce/) | L5 | `connectors/` | 电商店铺与客服两条强相关链路合并：订单源于客服会话，客服产生订单 |
| 30 | [`dasep-connector-oa`](./connectors/dasep-connector-oa/) | L5 | `connectors/` | 两条通道合一：组织架构数据源（供 rbac / 本地 org 域）+ IM 交互通道（供 notify / channel） |
| 31 | [`dasep-connector-mail`](./connectors/dasep-connector-mail/) | L5 | `connectors/` | 邮件的收发与解析。注意：它是 Agent 的输入源与输出审计对象，不是自动发信工具 |
| 32 | [`dasep-connector-wiki`](./connectors/dasep-connector-wiki/) | L5 | `connectors/` | 把已有的企业 Wiki 变成知识源。只做"源适配"，不进入知识管线之后 |
| 33 | [`dasep-connector-mcp`](./connectors/dasep-connector-mcp/) | L5 | `connectors/` | 让 DASEP 既能吃外部 MCP 工具，又能被外部 MCP 客户端使用，一次打通生态 |
| 34 | [`dasep-telemetry`](./observability/dasep-telemetry/) | L6 | `observability/` | 全系统唯一的"跑得怎么样"数据出口。硬约束：内容零载荷 |
| 35 | [`dasep-audit`](./observability/dasep-audit/) | L6 | `observability/` | 合规与追溯的落点。append-only + hash chain，不可篡改。与 telemetry 的区别是"可聚合 vs 不可篡改" |
| 36 | [`dasep-store-sql`](./persistence/dasep-store-sql/) | L7 | `persistence/` | 全系统唯一允许建业务表的地方。存储的"业务面" |
| 37 | [`dasep-store-vector`](./persistence/dasep-store-vector/) | L7 | `persistence/` | 向量的唯一读写通道，与 knowledge-ingest（决定写哪）和 rag-bridge（决定查什么）严格分离 |

## 每个插件的目录内容

```
dasep-plugins/<layer-slug>/<plugin-id>/
├─ package.json      name: @dasep-plugins/<plugin-id>，private: true
├─ cordis.yml        id / name / description / config（类型 + 默认值 + 说明齐全）
├─ tsconfig.json     统一继承根 tsconfig.base.json
├─ README.md         职责 / 功能清单 / 内核扩展点 / 数据所有权 / 依赖 / 明确不做 / 配置
└─ src/index.ts      唯一入口
```

## 相关文件

- [`../docs/dasep/plugin.zh.md`](../docs/dasep/plugin.zh.md) —— 架构唯一权威来源（划分准则、服务与事件契约、依赖图、不变量）
- [`../dasep.patch.yml`](../dasep.patch.yml) —— 插件加载清单，分组对齐 §6 依赖图
- [`../scripts/build-plugins.js`](../scripts/build-plugins.js) —— 递归发现职责目录并逐个编译
- [`../dasep-common/`](../dasep-common/) —— 类型契约与路径（插件唯一可依赖的公共库）
- [`../dasep-storage/`](../dasep-storage/) —— 低层存储引擎（`IAppDb` / `IFileCache` / `IAppConfigStore`）
