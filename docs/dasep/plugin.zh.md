# DASEP 架构与插件体系（核心思想）

> **文档定位**：DASEP 的**架构权威文档**。回答四个问题：① 系统由哪几部分组成、边界在哪；② 本地数据到底存什么、谁是权威；③ 插件为什么这样划分、职责边界如何界定；④ 每个插件做什么功能、绝不做什么。
>
> **阅读顺序**：第 1 章看形态与数据 → 第 2 章看插件划分（**重点**）→ 第 3 章看扩展契约 → 第 4 章看 37 个插件的功能清单与边界 → 第 5–7 章看模式矩阵、依赖总图、部署职责 → 第 8–10 章看目录、自检与分期。
>
> **关于现有代码**：仓库现有代码是 **demo 与脚手架**，不作为设计依据。本文档**不标注实现度、不引用具体文件行号**。判断设计好坏一律按本文的架构原则，而不是按现状妥协。
>
> **与其它文档的关系**：产品定位以根 `STRUCYURE.md` 为准；分期与商业节奏以 `PLAN.md` 为准；本文取代 `dasep-plugins/README.md` 的功能罗列。**若冲突，插件划分、数据边界、本地库定位以本文为准。**

---

## 0. 术语与铁律

| 术语 | 定义 | 明确不是 |
|---|---|---|
| **安装实例（Installation）** | 用户电脑上跑的一整套 DASEP 客户端。一个用户 PC = 一个实例 | ❌ DASEP **只装在用户自己的电脑上**，单机单用户，没有「设备」概念、也不存在设备准入审批 |
| **Profile** | 实例内的独立工作区（独立用户集合 / 资产授权 / 知识库作用域）。默认单 Profile | ❌ 不是租户 |
| **管控面（Control Plane）** | 下发策略与元数据的**服务端**。官方 SaaS、客户自研、或纯本地 | ❌ 不是流量中转层，**永不改发 LLM 请求或业务系统请求** |
| **权威源（Authority）** | 某个数据域的**唯一真相所在**：`local` / `cloud` / `customer` | ❌ 不是"哪份数据更新"，是"哪份数据算数" |
| **资产（Asset）** | 可被授权给用户的**能力单元**：Skill / 提示词包 / 连接器 / Agent 角色包 / 知识库 / 模型密钥组 | ❌ 不是代码。代码在开源仓库，管控面只存元数据与授权关系 |
| **零存储（BYO Vector）** | 企业用自有向量库，我们的服务器不持有任何切片/向量 | ❌ 不是"暂不存储"，是**架构上不可达** |

### 0.1 全局铁律（违反即架构错误）

| # | 铁律 | 禁止的反例 |
|---|---|---|
| **L-1** | **数据面流量永不上云**：LLM / Embedding / Rerank / 业务系统调用全部在客户电脑上直连 | SaaS 转发模型请求、转发 ERP 接口 |
| **L-2** | **管控面只管元数据**：谁能用什么、批不批、配置是什么、向量片段放哪 | 管控面代跑 Agent、托管业务数据 |
| **L-3** | **原始文档永不上云**：知识库只上传切片与向量 | 把 PDF / Excel 传到云端解析 |
| **L-4** | **用户偏好与记忆纯本地**，唯一权威源是本机 | 上云做用户画像 |
| **L-5** | **业务系统返回数据不落盘**，仅内存传递（唯一受控例外：`dasep-audit` 工具载荷捕获，须开关 + 脱敏，见 1.4.4） | 落盘建"临时库"方便以后用 |
| **L-6** | **凭证明文只在本机凭据管理器**，云端只存密文 | 把 API Key 放配置文件 |
| **L-7** | **能力与副作用分离**：能否调用（权限）与是否放行（审核）是两件事 | 用权限系统兼任审批流 |
| **L-8** | **模式无关**：本地 / 官方 SaaS / 客户自研三态共用同一套插件与同一套 SPI，只换管控面实现 | 为 SaaS 写一套业务插件，为本地再写一套 |

### 0.2 权限模型：两个正交维度

```
层级维度（资源归属，树形）      角色维度（用户集合，扁平）
租户 → 部门 → 用户            角色：管理员 / 业务员 / 审批人 / 访客 ...
```

- **层级**决定资源归属与隔离范围，只有租户 / 部门 / 用户三层。
- **角色**是挂在用户上的标签集合，用于批量授权，**不构成第四层**。
  - **团队（Team）= 角色组**：一组命名角色的集合，**可被授权**（作为主体批量下发，含跨部门组队），
    但**不是层级实体** —— 团队不拥有资源、不参与隔离范围计算。一个用户可属多个团队，权限取并集后再被个人覆盖。
  - 完整的主体模型与授权求解顺序（商户 → 部门 → 团队 → 个人，`deny` 优先、`mandatory` 不可解）
    见 [`unified-permission-rbac.zh.md`](./unified-permission-rbac.zh.md) §2。
- 本地模式额外定义三档**本机角色**（本机管理员 / 普通用户 / 只读访客），本质是"是否可改配置"的开关，仍属用户维度。

---

## 1. 系统形态与数据边界

### 1.1 桌面安装版（开源 / 免费 / 单机）

| 项 | 说明 |
|---|---|
| **定位** | 企业智能化办公本地执行端。**全部 AI 计算与业务执行在客户电脑上完成** |
| **开源** | 完全开源。客户可自行编译、修改、二次分发 |
| **限制** | 不设限。**客户可自己开发云端管理平台**对接 —— 前提是实现 DASEP 管控面协议（`dasep-sdk`） |
| **离线可用** | 装完即用。默认走内置本地管控面，不连任何外网也能完整使用 |
| **组成** | `dasep-desktop/` + `host/` + `dasep-common/` + `dasep-storage/` + `dasep-sdk/` + `dasep-plugins/`（本文档范围） |
| **不含** | SaaS 服务端代码、市场运营后台 |

### 1.2 SaaS 系统（闭源 / 我们运维）

| 项 | 说明 |
|---|---|
| **定位** | 多租户管控面 + 权威向量库（可选托管）+ 资产市场 |
| **开源** | 不开源 |
| **管理员在 SaaS 做什么** | ① 配置三类模型（LLM / Embedding / Rerank）API Key 与路由<br>② 组织与权限（租户 / 部门 / 用户 / 角色）<br>③ 资产授权：把 Skill、连接器、提示词包、Agent 角色包、知识库授权给**部门**或**员工**<br>④ **向量库配置**：选平台托管 / 客户自有（零存储）/ 纯本地<br>⑤ **HITL（人工在环）审批策略**：哪些连接器动作需要审批、谁批、超时怎么办<br>⑥ 降级限流策略、护栏策略、租户开关、审计开关<br>⑦ 会员订阅与配额管理 |
| **SaaS 绝对不做** | ❌ 不中转 LLM / Embedding / Rerank 流量<br>❌ 不中转业务系统请求<br>❌ 不存原始文档（客户本机目录）<br>❌ 不存业务会话内容与工具调用返回报文<br>❌ 不保存业务系统凭证明文<br>❌ **零存储模式下不存任何切片/向量** |

### 1.3 职责边界总表

| 能力 | 桌面版（客户端） | SaaS（管控面） |
|---|---|---|
| LLM / Embedding / Rerank 推理 | ✅ **直连三方模型 API** | ❌ 不参与 |
| 业务系统调用 | ✅ **直连内网 / 外网业务系统** | ❌ 不跳转 |
| 原始文档 | ✅ 本机指定目录 | ❌ **永不上传** |
| 文本切片 + 向量 | ✅ 生成与本地副本 | ⭕ **三态可选**（见 1.6） |
| **组织 / 权限 / 资产目录等元数据** | 本地模式 ✅ **权威源**；SaaS 模式 ⭕ **仅缓存** | ✅ 权威源 |
| 三类模型 API Key | ✅ 落本地凭据管理器，**与用户自配合并** | ✅ 托管下发（**仅密文**） |
| 业务系统凭证 | ✅ 本机系统凭据管理器 | ❌ 永不见明文 |
| 资产授权决策 | ✅ 运行时强制点执行 | ✅ 策略配置源 |
| HITL（人工在环）审批决策 | ✅ 阻塞工具调用直到批或拒 | ✅ 规则配置源 |
| Skill / 连接器代码 | ✅ 本地执行 | ⚪ 只存元数据与版本 |
| 全链路遥测 | ✅ 本地聚合（明细更细） | ✅ 汇总（**租户可关**） |
| 操作日志 / 审计日志 | SaaS 模式 ⭕ 本地缓存副本 + 长留；本地模式 ✅ 权威 | ✅ 权威源（**租户可关**） |
| 用户偏好 / 记忆 | ✅ **唯一权威源，纯本地永不上云** | ❌ 永不接触 |
| 交易 / 佣金 | ❌ 不参与 | ✅ |

> **一句话**：管控面只管"谁能用什么、批不批、配置是什么、向量片段放哪"，所有数据面流量在客户电脑上闭环。

### 1.4 本地数据库：两种模式、两套语义 ★

本地数据库**永远存在**（离线可用、查询加速、审计留痕），但它在两种模式下的身份完全不同，必须严格区分。

#### 1.4.0 本地数据四分类（所有数据必须归入且仅归入一类）

| 类别 | 定义 | 典型内容 | 丢失后果 | 能否清空 | SaaS 模式 | 本地模式 |
|---|---|---|---|---|---|---|
| **A · 云端权威的本地缓存** | 云端有唯一真相，本地只做加速与离线兜底 | 组织/部门/用户/角色、授权关系、资产目录、三类模型配置、审核策略、降级限流策略、向量库配置、订阅快照、遥测汇总、操作/审计日志副本 | **无业务损失**，重连即重建 | ✅ 可随时清空 | **缓存** | **权威**（本地即真相） |
| **B · 本机私有权威** | 云端永不接触，本机是唯一真相 | 用户偏好与记忆、个人模型 Key、个人连接器实例配置、BYO 向量库连接信息、本地资产与模板 | 需用户重建，云端无副本 | ❌ 不可清空 | **本机权威** | **本机权威** |
| **C · 本机派生运行态** | 可重算的中间数据 | 遥测明细、向量缓存副本、BM25 全文索引、Embedding 缓存、解析中间产物 | 无 | ✅ 可清 | 本地（按租户开关上报汇总） | 本地 |
| **D · 永不上云 / 不进业务库** | 敏感或无留存价值 | 业务系统返回数据、原始文档、凭证明文、会话原文、模型 Key 明文 | — | — | ❌ 永不上云；不进 dasep 业务库（会话原文仅由内核持久化于本地文件，用户可关） | ❌ 永不上云；不进 dasep 业务库 |

#### 1.4.1 SaaS 模式：本地库的 **A 类 = 纯缓存层**（B / C 类语义不变）

| 问题 | 结论 |
|---|---|
| 本地库里放什么？ | **A 类（云端权威数据的本地镜像）+ B 类本机私有 + C 类运行态** |
| A 类那份是真数据吗？ | ❌ **不是**。真相在云端，本地这份是**副本** |
| B 类那份是真数据吗？ | ✅ **是**。B 类在两种模式下都是本机权威，云端永不接触（见 1.4.0） |
| 删掉会怎样？ | 丢配置、丢离线能力，**不丢业务**。重连管控面全量重建 |
| 业务逻辑能直接拿它当真相吗？ | ❌ **不行**。判定必须带 `authority / version / fetchedAt`；离线时用最后快照，并向用户显式提示"离线快照，最后同步于 …" |
| 断网能用吗？ | ✅ 能用，但界面与提示必须标明离线态与最后同步时间 |
| 客户端默认能写吗？ | ✅ 默认**只读**。改云端数据必须走云端 API；改不动的（如个人偏好、个人 Key）一律声明为 **B 类本机私有** |
| 缓存纪律 | 禁止产生"云端不知道的本地增量"（A 类数据本地新建必须回写云端，否则它就不属于 A 类） |

#### 1.4.2 本地模式：本地数据库 = **权威数据层**

| 问题 | 结论 |
|---|---|
| 谁是真相？ | **本机**。本地库是唯一权威源，不存在第二个点 |
| 存什么**真实用户元数据**？ | ① **组织架构**：部门、岗位、人员、账号、SSO 映射<br>② **角色与权限策略**<br>③ **资产授权关系**（含临时授权、批量授权）<br>④ **资产目录**：本地资产、提示词包、连接器模板、Agent 角色包<br>⑤ **三类模型配置**：provider / endpoint / 路由（Key 存系统凭据管理器）<br>⑥ **审核策略、降级限流策略、护栏策略、各类开关**<br>⑦ **向量库配置与索引状态**<br>⑧ **操作日志与审计日志**（真实合规记录）<br>⑨ **实例信息、插件与资产清单、遥测明细** |
| 谁来写？ | `dasep-control-plane`（本地实现，即本地权威源）→ `dasep-store-sql`（域表落地） |
| 会同步到云吗？ | ❌ 单机免费版无订阅、无云端，数据完全不出本机 |
| 与 SaaS 模式能混用吗？ | ❌ **不能**。A 类数据在两种模式里是**两个独立数据域**，模式切换必须显式导入/导出，禁止隐式共用同一份库（见 1.4.5） |

#### 1.4.3 本地库的纪律（六条铁律）

| # | 铁律 |
|---|---|
| **DB-1** | **每个表必须声明数据类别**（A / B / C / D）与权威源；未声明的表不允许存在 |
| **DB-2** | A 类记录必须带 `authority`、`version`、`fetchedAt`、`stale` 四个字段，缺一不可 |
| **DB-3** | A 类缓存必须**可整体清空并可重建**；`dasep-janitor` 提供一键清空 + 重建入口 |
| **DB-4** | 任何判定（授权、配额、审核、策略）都不得只以本地缓存为依据；离线判定须走"最后快照 + 显式降级提示" |
| **DB-5** | B 类数据永不上云、永不参与跨实例同步；用户可随时查看、导出、清空 |
| **DB-6** | 插件**禁止自建表、禁止自选存储引擎、禁止硬编码路径**。业务表归 `dasep-store-sql`，引擎归 `dasep-storage`（见 3.5） |

#### 1.4.4 会话与内容的唯一口径

| 内容 | 本地 | 云端 |
|---|---|---|
| 用户/助手对话原文 | 仅内核会话持久化的本地文件（**用户可关**），不写入 dasep 业务库 | ❌ **永不** |
| 工具**入参 / 返回** | 落 `dasep-audit` 的审计通道（**脱敏后**，可配置开关） | 落云端审计（同一开关，租户可整体关） |
| 工具调用的**元数据** | 名称、耗时、大小、结果状态、错误码 | 同左 |
| 遥测事件 | 事件名 + 元数据，**不含任何内容载荷** | 同左；额外可含聚合统计 |
| 用户偏好 / 记忆 | ✅ 唯一权威源 | ❌ **永不** |

> 判定规则：**内容**只进 audit（可关、可脱敏）；**元数据**进 telemetry。两者永不混用通道。

#### 1.4.5 缓存重建与模式切换

| 场景 | 处理 |
|---|---|
| 断网进入离线态 | 各 A 类域标 `stale`，界面提示最后同步时间；策略类域按管控面下发的 `offlineGraceHours` 决定是否继续生效 |
| 缓存损坏 / 误清空 | 一键重建：全量拉取 A 类域 → 重建 C 类派生数据（B 类不动） |
| 本地模式 → SaaS 模式 | A 类数据需**显式导入**（组织、授权、资产目录），导入前预览差异；B 类数据**不迁移** |
| SaaS 模式 → 本地模式 | 拉取该租户 A 类域全量快照落本机，之后本机即权威；此后该实例与云端脱钩 |
| 向量库三态切换 | 需**全量重建索引**（维度/集合结构可能不兼容），插件须显式提示并提供一键重建 |

### 1.5 权限与额度：四条正交决策链

| 决策 | 归属插件 | 问的问题 | 数据源 |
|---|---|---|---|
| **能不能用** | `dasep-rbac` | 这个用户有没有被授权 | 授权关系（A 类） |
| **买了没有 / 够不够量** | `dasep-entitlement` | 订阅等级是否覆盖、额度是否耗尽 | 订阅快照（A 类） |
| **这一次要不要人批** | `dasep-approval` | 按策略这次调用是否需要审批 | 审核策略（A 类） |
| **允不允许这么调** | `dasep-guardrail` + `dasep-skill-guard` | 工具白名单、出网、脱敏、风险预检 | Skill 声明 + 护栏策略（A 类） |

> **四者取交集，任一不过即拦截**。授权 ≠ 额度 ≠ 审核 ≠ 护栏，四者不可互相替代（对应铁律 L-7）。

### 1.6 向量库三态部署与「零存储」

> 对应："向量库单独可以配置，企业可以在 SaaS 中配置走自己的向量库（完全实现企业数据零存储）"

| 态 | 向量库落点 | 我们的服务器是否持有企业数据 | 适用客户 |
|---|---|---|---|
| **A · 零存储（BYO）** | 客户自有（pgvector / Milvus / Qdrant / 混合云 RDS） | ❌ **架构上不可达** | 高保密、国企政企、涉密行业、法务医疗 |
| **B · 平台托管** | 我们的云端权威向量库 | ✅ 仅**文本切片 + 向量**，不存原文 | 绝大多数中小企业 |
| **C · 纯本地** | 本机向量副本 | ❌ 不出本机 | 断网要求、单机版 |

**配置模型**（存管控面元数据，客户端拉取；本地模式存本机）

```yaml
vectorStore:
  mode: byo | platform | local
  backend: pgvector | milvus | qdrant | sqlite-vec
  endpoint: https://vector.corp.internal:5432   # BYO 必填
  credentialRef: dasep_ref_xxx                  # 走 vault，不落明文
  collectionPrefix: dasep_{tenantId}
  dimension: 1024
  sync:
    mode: localFirst | cloudFirst
    batchSize: 200
  quota:
    maxCollections: 50
    maxVectors: 2000000
    warnRatio: 0.8          # 80% 预警
    onExceeded: throttle | dropNewest | rejectIngest
  degradation:                                  # 见 1.9
    onBackendDown: localCache | keywordOnly | disable
    offlineGraceHours: 72
```

**硬约束**
- 模式 A 下，`dasep-knowledge-ingest` **只向客户 endpoint 写入**，`dasep-store-vector` 的远端驱动**只允许配置的客户端点**（出网白名单断言，见 `dasep-guardrail`）
- 模式 A 下 SaaS 端只存连接配置 + 授权关系，**日志中不得出现切片内容**
- BYO 凭证走 `dasep-vault`（管理员云端配则密文下发；客户本地配则走本机凭据管理器）
- 切换模式需全量重建索引，插件须显式提示并提供一键重建
- 模式 A 是**可验证承诺**，见 1.9.3 出网断言

### 1.7 平台元数据完整清单（13 个域）

> 即"系统运营所需的全部数据"的边界。**不在此清单内的数据，不应该出现在我们服务器上。**
> 这 13 个域与 `dasep-control-plane` 的 SPI 一一对应（见第 4 章 L1）。

| # | 元数据域 | 内容 | 加密 | 可关上报 |
|---|---|---|---|---|
| 1 | **组织** | 公司/租户、部门、用户、角色、SSO/LDAP 映射 | — | ❌ |
| 2 | **授权** | 资产 × 主体（租户/部门/用户/角色）allow/deny；安装管理；部门级批量授权；临时授权有效期 | — | ❌ |
| 3 | **模型配置** | **LLM / Embedding / Rerank 三类**：provider、endpoint、路由、限流、**API Key（加密存储，仅密文下发）** | ✅ Key | ❌ |
| 4 | **服务订阅** | 会员等级、到期时间、可用插件清单、token/知识库/连接器配额、计费状态 | — | ❌ |
| 5 | **资产目录** | 商品元数据、版本、依赖权限列表、适配场景、已知限制、静态扫描结论、标签 | — | ❌ |
| 6 | **市场** | 商品、服务商入驻、订单、佣金、领用记录、租户绑定、开源项目坐标 | — | ❌ |
| 7 | **全链路遥测** | 每次会话：会话 ID、总耗时、轮次、token（入/出/缓存命中）、工具调用次数与耗时、错误、模型切换、降级事件 | — | ✅ |
| 8 | **操作日志** | 谁在何时改了哪项**配置**（CRUD 轨迹）：授权变更、模型配置变更、插件启停、资产安装卸载、连接器增删、策略变更 | — | ✅ |
| 9 | **审计日志** | **合规轨迹**：谁在何时通过哪个 Skill/连接器读取/写入/导出了什么、批了什么 | — | ✅ |
| 10 | **审核策略** | HITL（人工在环）审批规则（1.8）、审核人、时限、超时策略、升级路径 | — | ❌ |
| 11 | **降级限流策略** | 向量库降级链、限流配额、熔断阈值、各域降级开关 | — | ❌ |
| 12 | **向量库配置** | 三态、端点、维度、集合、配额、降级 | 连接凭证 ✅ | ❌ |
| 13 | **实例状态** | instanceId、版本、插件清单、已装资产清单、在线心跳 | — | ✅ |

> **不可协商的排除项**（任何订阅等级下都不出现在我们服务器，且须在产品协议明示）：
> **原始文档 · 业务系统返回数据 · 会话原文 · 凭证明文 · 用户偏好记忆 · 用户自配模型 Key**

### 1.8 HITL（Human-in-the-Loop，人工在环）审批策略模型

> 对应："用户说帮我下载最近一个月老客户续费名单，根据业务可配置是否审核，桌面端提醒审核，审核后才能返回数据"
> "用户创建或安装了很多连接器，譬如订单系统的查询 API，单独设置审核权限与授权"

**审核粒度**（四层可配，命中任一即生效；自上而下短路）

| 层 | 配置对象 | 示例 |
|---|---|---|
| L1 · 连接器实例级 | `connectorId` | "订单系统连接器"整体需审核 |
| L2 · 动作级 | `connectorId` + `action` | `order.export` 需审核；`order.detail` 免审 |
| L3 · 参数模式级 | action + 参数正则/阈值 | `rows >= 1000` 需审核；单条查询免审 |
| L4 · 风险默认 | HTTP method / 数据量 / 敏感字段 | 所有 `POST/PUT/DELETE`、所有导出类、命中敏感字段 |

**策略动作**

| 动作 | 说明 |
|---|---|
| `pass` | 直接放行 |
| `approve` | 进审核队列，桌面端提醒，**审核通过后才返回数据** |
| `redact` | 脱敏后放行（手机号打码等），可配置保留策略 |
| `limit` | 限量放行（如最多 100 行），超出转审核 |
| `block` | 直接拒绝 + 审计 |

**配置示例**（存管控面元数据域 #10；本地模式存本机）

```yaml
approvalPolicy:
  defaultAction: pass
  rules:
    - match: { connector: 'order-system', action: 'order.export' }
      action: approve
      reason: '导出客户名单需主管审批'
    - match: { action: 'order.query', params: { 'rows|gte': 1000 } }
      action: approve
    - match: { method: [POST, PUT, DELETE] }
      action: approve
    - match: { sensitiveFields: [idCard, phone, bankAccount] }
      action: redact
  approvers:
    - { scope: 'order-system', approvers: ['role:sales-manager'], timeout: '4h', onTimeout: 'reject' }
  escalate:
    after: '2h', to: 'role:sales-director'
  notify: { channels: ['desktop', 'wechat'], remindAfter: '1h' }
```

**关键设计点**
- 审核**阻塞在工具调用链上** —— **未审核的数据一个字节都不进模型上下文**
- 提醒走 `dasep-notify` → 桌面端审核收件箱 + IM/邮件；超时升级到上级
- **授权 ≠ 审核**：授权 = 能不能用这个连接器；审核 = 每次用要不要人批。两者独立配置
- 审核人本身需持有该资产授权（越权审核直接拒绝并审计）
- 超时默认 `reject`（fail-closed）；仅低风险只读可配自动通过
- **审核通道是注册式的**：`dasep-approval` 只定义"谁能给决定"的插槽，桌面端收件箱 / IM / 外部 OA 各自注册回答器，**审批插件不反向依赖任何连接器**（这是无环依赖的关键，见 2.3）
- 本地模式同样可用，策略存本机

### 1.9 降级与限流策略

#### 1.9.1 检索降级链（向量库是唯一单点，必须有明确降级路径）

| 级 | 状态 | 触发条件 | 行为 |
|---|---|---|---|
| L0 | **正常** | 向量后端可用 | 权威库检索 + rerank + 本地副本加速 |
| L1 | **仅本地副本** | 远端向量库不可达/超时 | 只查本地缓存副本，结果标注 `stale: true` |
| L2 | **关键词检索** | 本地副本未命中 & 全文索引可用 | 退化为 BM25，**明确告知用户"当前为关键词匹配，语义检索不可用"** |
| L3 | **无检索** | 索引完全不可用 | 直接回答 + **明确声明"知识库暂不可用，未引用企业文档"** |

> **绝不静默降级**：任何降级都要在回答中显式标注，并向 `dasep-notify` 发告警。
> **L2 可行性前提**：`dasep-doc-pipeline` 必须**与向量同源产出全文/BM25 索引**，否则 L2 形同虚设。

#### 1.9.2 限流与熔断

| 对象 | 维度 | 默认 | 触发动作 |
|---|---|---|---|
| 向量库 | QPS / 并发查询 | 20 / 8 | 排队；排队超 `waitTimeoutMs` → 走降级链 |
| 向量库 | 存储配额 | 见 1.6 | 80% 预警；超限按 `onExceeded` 执行 |
| 向量库 | **出网配额**（BYO 场景） | 按客户网络策略 | 断连即转本地副本 |
| 连接器 | QPS / 并发 / 失败率 | 按实例配置 | 半开探测 + 降级返回 |
| LLM | token 配额（用户/角色/Skill） | 订阅等级决定 | 关 rerank → 降小模型 → 拒绝 |
| 检索 | 单用户 QPS | 5 | 拒绝 + 提示稍候 |
| 入站渠道 | 每渠道 QPS + 消息去重 | 按渠道 | 丢弃重复、限流排队 |

**熔断**：连接器连续失败率 > 阈值 → 熔断 → 半开探测 → 恢复。熔断期间返回结构化降级错误，**不让 Agent 陷入重试风暴**。

#### 1.9.3 零存储的可验证断言（销售承诺的证据）

> 客户采购"零存储"时必须有技术证据，否则无法通过内审。

- **出网白名单**：客户端维护出网目的地白名单；BYO 模式下**只允许客户 endpoint + 三方模型 API**
- **出站审计**：`dasep-audit` 记录每次出网请求的 `目标主机 + 资源类型`，不记录内容
- **断言任务**：一键自检 —— 列出当前所有出网目的地，人工确认无我方域名
- **遥测侧防漏**：遥测事件本身可能带业务信息，需字段白名单

### 1.10 会员 / 服务权益

> 对应："用户购买服务会员等管理" —— 订阅等级决定客户端能用哪些插件、够多少量。

| 权益维度 | 说明 |
|---|---|
| 插件可用性 | 订阅等级 → 可用插件白名单（基础版不含内网中继、开放 API） |
| 用量配额 | token 总量/月、并发会话数、知识库数与向量总量、连接器实例数 |
| 资产范围 | 可领用的市场类目（基础版仅官方免费/开源资产） |
| **存储模式** | **是否允许模式 B（平台托管向量库）** —— 零存储（模式 A）作为高阶权益；单机版恒为模式 C |
| 服务 | 工单支持、数据导出、升级窗口 |

**客户端消费**：`dasep-entitlement` 拉取订阅快照 → 本地缓存（**A 类**）→ 三个强制点执行：
1. 资产安装前（功能门）
2. 模型调用前（token 配额）
3. 知识库摄取前（存储配额）

**降级而非拒绝**：超配额优先降级（关 rerank → 降小模型 → 关向量库），仅明确无降级空间时拒绝并提示可购买。

---

## 2. 插件划分（重点）★

### 2.1 划分准则（七条）

| # | 准则 | 内容 | 违反示例 |
|---|---|---|---|
| **C-1** | **单一决策归属** | 任一业务决策只允许一个插件"说了算"，其余只能提供事实或转发 | 授权判定同时写在 `rbac` 和 `asset-hub` 里 |
| **C-2** | **数据所有权唯一** | 每类数据只有一个 owner 插件能写，其他插件只读 | `preference` 写偏好表，`manager` 也写偏好表 |
| **C-3** | **依赖无环** | 硬依赖单向分层；需要双向时必须改事件或注册式反向依赖 | `approval` 依赖 `dasep-connector-oa`，`dasep-connector-oa` 又依赖 `approval` |
| **C-4** | **能力与副作用分离** | "提供能力"与"产生副作用（写/改/发）"分开，便于 dry-run、便于测试 | 让 `dasep-connector-core` 既提供能力又直接写业务表 |
| **C-5** | **策略与机制分离** | 机制（怎么做）留在插件，策略（做多少、给谁、允不允许）由管控面经 SPI 注入 | 把"哪些动作要审核"硬编码在连接器里 |
| **C-6** | **可独立启停** | 任一插件卸载后系统仍能启动（**降级而非崩溃**），业务插件禁用不留残留副作用 | 关掉 `telemetry` 导致整个客户端起不来 |
| **C-7** | **可商品化** | 任何要上架市场的能力必须是"**配置 + 少量脚本**"形态，禁止把商业逻辑硬编码进平台 | 每个 ERP 厂商写一个独立 TS 连接器插件 |

> C-1 ~ C-4 是**拆分**依据（一个插件管两件事 → 拆），C-5 ~ C-7 是**合并**依据（拆太碎无法独立商品化或无法降级 → 合）。

### 2.2 分层与依赖方向

| 层 | 名称 | 职责定位 | 插件数 |
|---|---|---|---|
| **L7** | 持久化层 | 存储引擎与业务表 | 2 |
| **L6** | 观测层 | 遥测、审计留痕 | 2 |
| **L1** | 管控与安全层 | 策略来源、身份、授权、凭证、权益 | 6 |
| **L0** | 底座与本机治理层 | 门面、事件总线、本机偏好、本机运维 | 3 |
| **L2** | 资产与授权层 | 资产的注册、审核、护栏、市场 | 5 |
| **L3** | AI 能力层 | 模型路由、文档管线、摄取、检索、护栏 | 5 |
| **L4** | 执行与协同层 | 会话编排、渠道接入、审核、触达、工作流 | 5 |
| **L5** | 连接器层 | 业务系统接入 | 8 |
| | **合计** | | **37** |

**依赖方向**（箭头 = "被依赖"）

```
        L7 持久化  ←  被所有层使用（最底层）
        L6 观测    ←  被所有层使用
        L1 管控    ←  被 L0 / L2 / L3 / L4 使用
        L0 底座    ←  被 L2 / L3 / L4 使用
        L2 资产    ←  被 L4 使用
        L3 AI      ←  被 L4 使用
        L4 执行    ←  被 L5 连接器消费（写操作挂审核）
        L5 连接器  ←  顶层，被 Agent 会话调用
```

**四条依赖硬规则**

| # | 规则 | 允许的例外（必须写进依赖图注释） |
|---|---|---|
| **D-1** | **L7 持久化 / L6 观测不得依赖任何业务层** | 仅 `dasep-store-vector → dasep-vault`：BYO 向量库的连接信息本质是凭证，凭证是横切能力而非业务决策 |
| **D-2** | **L1 管控 / L0 底座不得依赖 L2 / L3 / L4 / L5**。它们只提供策略与机制，不消费业务能力 | 无。因此 `dasep-remote-client` **不依赖** `dasep-manager`：远程指令经 `dasep/remote/command` 事件下发，由门面消费 |
| **D-3** | **L2 / L3 / L4 / L5 之间允许"上层调用下层能力"，但方向由业务语义定，且必须单向** | 两处典型"能力消费"：`dasep-workflow → dasep-connector-core`（编排要调连接器）、`dasep-connector-core → dasep-approval`（写操作要挂审核）。二者都不成环 |
| **D-4** | **同层内不得互为硬依赖**，一律走事件或注册式 | 无。L4 内 `approval → notify` 是同层单向，允许 |

> 判定口诀：**下层提供事实与能力，上层组装决策与流程**。任何"下层反过来要求上层做点什么"的需求，一律改成事件、注册式或插槽。

### 2.3 无环依赖的强制校验

| 场景 | 违规写法 | 正确写法 |
|---|---|---|
| 审核要发通知 | `approval → notify` **且** `notify → approval` | `approval` 发事件，`notify` 订阅事件 |
| 审核要接 IM/OA | `approval → dasep-connector-oa` | `dasep-connector-oa` 调 `approval.registerAnswerer()` **注册**，approval 不知道谁注册了 |
| 通知要上报 | `notify → telemetry` **且** `telemetry → notify` | `notify` 发事件，telemetry 订阅；告警统一从事件转发器出 |
| 清理要提醒用户 | `janitor → notify` | janitor 发 `dasep/cache/pressure`，notify 订阅 |
| 派生产物要落库 | `doc-pipeline → store-vector` | 管线只**产出**数据，`knowledge-ingest` 统一**编排落库** |

> **设计判据**：如果两个插件"互相需要"，说明边界划错了。改成「一方提供插槽/事件，另一方注册/订阅」，环就自然消失。

### 2.4 职责边界四问

给任何一个候选插件定边界时，依次回答：

1. **谁产出数据？** —— 说出它独占写的表 / 文件；纯能力 / 纯管道插件可不落库，但必须能说出产物去向与消费者。答不出 → 它不该存在。
2. **谁做决策？** —— 说出它唯一"说了算"的那件事。答出两件 → 拆成两个。
3. **谁提供能力？** —— 说出它暴露的 service。空 → 它只是事件生产者，考虑并入上游。
4. **谁产生副作用？** —— 说出它会改哪些外部状态（发消息、写文件、调业务系统）。多于一处且无关联 → 拆。

### 2.5 边界争议裁决表（14 组高频混淆）

| # | 争议 | 归属 | 判定依据 |
|---|---|---|---|
| 1 | action 怎么变成 Agent 工具 | `dasep-connector-core` **唯一** | 连接器只声明 endpoints/动作语义，工具暴露是机制问题 |
| 2 | 写操作是否必须审 | `skill-guard` 强制 + `approval` 决策 | 前者按 Skill 声明"写类必审"（不可关闭），后者按租户策略最终裁决 |
| 3 | 内容脱敏与出网 | `guardrail` **唯一** | 唯一出网白名单执行点与脱敏点 |
| 4 | 知识源怎么枚举 | 连接器/目录 → 只实现 `SourceProvider` | 连接器只做"列举 + 取回 + 增量游标"，不切片、不落库 |
| 5 | 切片与 embedding 算法 | `doc-pipeline` | `knowledge-ingest` 只编排，不实现算法 |
| 6 | 向量写到哪里 | `knowledge-ingest` 决策，`store-vector` 只提供能力 | 存储插件无策略（对应 C-5） |
| 7 | 提示词与记忆谁注入 | `preference` 提供内容，`session` 决定注入时机 | 关注点分离：数据 vs 时机 |
| 8 | 授权 vs 额度 | `rbac` 与 `entitlement` **取交集** | 前者是组织授权（免费也必须有），后者是商业权益（单机恒为无限） |
| 9 | 遥测 vs 审计 | `telemetry` 聚合元数据；`audit` 合规留痕 | 可聚合 vs 不可篡改，保留期与开关不同 |
| 10 | 实例身份 vs 策略读取 | `installation` 管身份/激活/心跳；`control-plane` 管策略与快照 | 身份是"我是谁"，策略是"我能用啥" |
| 12 | 市场目录 vs 本地安装 | `asset-market` 管目录与领用；`asset-hub` 管安装与生命周期 | 交易面 vs 使用面 |
| 13 | 写类操作是否必须审（连接器声明 vs 平台强制） | `skill-guard` 平台级强制 > 连接器声明 `auditAction` > `approval` 策略默认 | 平台强制不可被连接器 / Skill 关闭；连接器只能收紧不能放松 |
| 14 | 本地模式 org 域数据从哪来 | `dasep-connector-oa` 实现 `OrgSourceProvider` 注册给 `control-plane`（本地实现）消费 | 注册式反向，不构成硬依赖（D-2） |

### 2.6 36 个插件功能清单总表 ★

> 这是本文档的**核心索引**。每一行都必须满足：定位一句话、核心能力可枚举、数据所有权唯一、绝不做的事明确。
> 详细展开见第 4 章。

| # | 插件 | 层 | 一句话定位 | 核心能力 | 拥有数据 | **绝不做** |
|---|---|---|---|---|---|---|
| 1 | `dasep-manager` | L0 | 系统门面与事件总线 | 全局覆写配置、插件状态、DSH 钩子路由、模型配置下发 | `app_config` | 权限判定、解凭证、管资产安装 |
| 2 | `dasep-janitor` | L0 | 本机运维与缓存治理 | 磁盘水位、缓存清理、日志轮转、数据库维护、一键重建缓存 | `janitor_stat` | 删业务数据、删审计、碰配置 |
| 3 | `dasep-control-plane` | L1 | 管控面 SPI 与本地实现 | 13 域 SPI、本地/远程双实现、策略缓存、版本一致性、权威源声明 | `control_plane_cache` | 业务执行、流量中转、存原始文档 |
| 4 | `dasep-installation` | L1 | 实例身份与 Profile | instanceId、激活绑定、心跳、版本上报、能力自述、多 Profile、本机角色 | `installation` `profile` | 实例准入审批、读策略、判权限 |
| 5 | `dasep-remote-client` | L1 | 远端管控面客户端 | 长连接退避、凭证托管、指令接收、上报、令牌轮换、在线广播 | —（凭证入 vault） | 中转任何数据面流量 |
| 6 | `dasep-rbac` | L1 | 授权判定 ★ | 层级主体、allow/deny、可见性裁剪、模型密钥授权、知识库授权、临时授权、离职回收 | `grant` `subject` `resource` | 存凭证、做审批流、管商业额度 |
| 7 | `dasep-vault` | L1 | 凭证保险箱 ★ | 双模凭证、三类模型 Key 托管、优先级、轮换吊销、泄露兜底 | `vault_secret` | 存业务数据、管资产权限、发网络请求 |
| 8 | `dasep-entitlement` | L1 | 会员权益与配额 | 订阅快照、功能门、配额执行、三强制点、降级优先于拒绝 | —（经 control-plane） | 计费结算、判组织权限、阻断已开始会话 |
| 9 | `dasep-asset-hub` | L2 | 资产中心 | 6 类客体统一注册、AssetHandler SPI、知识库三层绑定与自动路由、版本与依赖、可见性裁剪 | `asset` `asset_install` `kb_binding` | 执行资产内部逻辑、做授权判定、做交易 |
| 10 | `dasep-asset-market` | L2 | 资产市场客户端 | 类目、商业轨+开源轨双轨、行业标签、领用分发、第三方开关、声明权限校验、免责声明透传 | `market_record` | 交易结算、佣金、版权、管理安装生命周期 |
| 11 | `dasep-skill-registry` | L2 | Skill 注册与审核 | 导入、格式归类、风险分级、静态扫描、白名单、版本快照与回滚、审核流 | `skill` `skill_version` | 执行 Skill 脚本、白名单生效 |
| 12 | `dasep-skill-guard` | L2 | Skill 权限护栏 | `allow_tools` 编译、越权拦截、写类强制审核、凭证隔离、第三方取交集、子智能体传播 | `tool_allowlist` | 审核 UI、内容注入防御、权限判定 |
| 13 | `dasep-prompt-library` | L2 | 提示词包 | 成套导入、变量声明与渲染、注册斜杠命令、授权可见性、行业检索 | `prompt_pack` | 向量检索、存模型密钥、做效果优化 |
| 14 | `dasep-model-router` | L3 | 模型路由与 Key 托管 | 三类模型纳管、**双源 Key 合并**、多基座 provider 注册、模型路由、配额预检、Key 健康检查 | —（Key 入 vault） | 自建 LLM 代理、自建流式封装、中转流量 |
| 15 | `dasep-doc-pipeline` | L3 | 解析 / OCR / 切片 / Embedding | 多格式解析、版式还原、本地 OCR、语义清洗、语义切片、**同源 BM25 索引**、溯源元数据 | —（不落库） | 知识库生命周期、检索、把文件传出内网 |
| 16 | `dasep-knowledge-ingest` | L3 | 知识摄取 | 知识源注册、目录扫描、定时增量向量化、管线编排、**写入目标断言**、软删除、配额预警、状态 | `vector_source` `ingest_state` | 检索、解析算法、权限判定 |
| 17 | `dasep-rag-bridge` | L3 | 检索桥接 | 统一检索接口、三级检索顺序、权限前置过滤、Rerank、溯源返回、**降级链执行**、限流 | `rag_stat` | 向量化、切片、解析、直连向量实现细节 |
| 18 | `dasep-guardrail` | L3 | 安全护栏 | 提示注入防御、双向脱敏、越权预检、合规词表、**出网白名单**、**零存储断言**、策略热更 | `guardrail_policy` | 人工审批、权限判定、内容生成 |
| 19 | `dasep-input-gate` | L3 | 输入闸门：上下文插入 + 命令拦截/分发 | 注入源经 `systemPrompt.section()` 注册段、index 只做遍历（偏好注入源在 `sections/preference.ts`）；消费 `ctx.dasepCommands` 识别 / @ # 分发执行 | —（偏好内容属 storage） | 存储偏好、判权、改 DSH 源码 |
| 20 | `dasep-session` | L4 | 会话与 Agent 编排 | 会话生命周期、上下文管理与记忆挂载、三层前置校验、资产注入、配额前置、会话隔离 | `session_binding` | 多渠道入站、检索实现、存记忆内容 |
| 21 | `dasep-channel` | L4 | 多渠道接入 | Web/企微/钉钉/飞书/邮件/API/Webhook 入站、统一入站事件、出站回推、身份映射、附件落地、卡片回调 | `channel_binding` | 会话管理、审批状态机、渠道协议实现 |
| 22 | `dasep-approval` | L4 | 审核中心 ★ | 四层策略引擎、内部收件箱、**注册式回答器**、外部 OA 桥接、审核单标准化、超时升级、审核人鉴权、幂等 | `approval_task` | 连接器协议适配、依赖具体连接器 |
| 23 | `dasep-notify` | L4 | 消息触达 | 多通道触达、事件订阅与模板渲染、路由与免打扰、值班升级、幂等重试 | `notify_template` | 发送未脱敏敏感数据、业务营销、审批决策 |
| 24 | `dasep-workflow` | L4 | 自动化编排 | DAG 定义、多触发源、多种步骤类型、断点续跑、重试幂等、变量映射、运行态可观测 | `workflow_run` | Agent 主循环、可视化编辑器、业务算法 |
| 25 | `dasep-connector-core` | L5 | 连接器公共引擎 ★ | 统一 HTTP、鉴权适配、限流熔断、字段映射、报文转换、分页抽象、实例注册、**action → tool 桥接**、审核声明 | `connector_instance` | 厂商业务语义、存业务数据、授权判定 |
| 26 | `dasep-connector-generic` | L5 | 动态通用连接器 | UI 动态建实例、action 模板、字段映射、样例回放、高危默认关闭、进程隔离开关 | —（入 core） | OAuth 自动刷新、复杂签名、业务逻辑 |
| 27 | `dasep-connector-suite` | L5 | 业务系统适配模板包 | 8 大领域套件、**配置化 adapter**、同厂商多产品线参数化、预置 adapter、可开源化、只读优先 | `adapter_profile` | 业务逻辑、V3 前单据写入、硬编码厂商 |
| 28 | `dasep-connector-commerce` | L5 | 销售订单与客服 | 三方电商平台订单/退换/对账、平台回调、客服台联动（会话接入走 `dasep-channel`）、工单联动、导出默认审核 | — | 平台运营规则、物流、存订单数据 |
| 29 | `dasep-connector-oa` | L5 | OA + IM 通道 | OA 审批发起与查询、组织架构同步、公文摘要、IM 收发与卡片回调、**注册式审核回答器**、webhook 入站 | `oa_mapping` | 审批状态机、授权判定、存公文正文 |
| 30 | `dasep-connector-mail` | L5 | 邮箱（IMAP/SMTP） | 增量收信、附件提取落地 doc-pipeline、MIME 解析、OAuth2 鉴权、新邮件事件化、回复草稿需确认 | — | 托管邮箱、反垃圾、**自动发信** |
| 31 | `dasep-connector-wiki` | L5 | 远程知识源 | 语雀/飞书/钉钉/Confluence 适配、目录查询、增量同步、**源站权限 ∩ DASEP 权限** | `wiki_space_map` | RAG、向量化、长期存正文、切片 |
| 32 | `dasep-connector-mcp` | L5 | MCP 双向桥接 | 入站聚合外部 MCP Server、出站导出 DASEP 能力、三种传输、工具名空间隔离、权限映射 | `mcp_server` | 自研 MCP 协议实现、绕过白名单暴露工具 |
| 33 | `dasep-telemetry` | L6 | 统一观测 | 统一事件入口、会话级全链路 Trace、**内容零载荷**、统一指标、Token 计量、阈值告警、多 Exporter、查询接口 | `telemetry_event` `metric_agg` | 计费结算、保存业务内容、凭证明文 |
| 34 | `dasep-audit` | L6 | 审计与操作日志（双通道） | 操作日志通道、审计日志通道、内核事件消费、工具载荷脱敏捕获、保留与归档、查询导出、合规报表、hash chain | `operation_log` `audit_log` | 云端会话原文、冷存后端、做告警通知 |
| 35 | `dasep-store-sql` | L7 | 业务域仓储 | 业务表与 schema 迁移、事务与连接池、按域仓储 API、引擎注入、WAL 与备份、表元数据登记 | 全部业务表 | 多驱动选择、存向量、自研引擎、业务逻辑 |
| 36 | `dasep-store-vector` | L7 | 向量持久化 | 向量 primitive、**三态驱动**、本地副本双写、出网断言、集合分区、维度保护、配额执行、副本容量治理 | 向量集合元数据 | 重排、权限过滤、切片、Embedding、决定写入目的地 |

---

## 3. 插件扩展契约

> 目标：后期持续扩展插件时，**不需要改动已有插件**，只需按本规范新增目录。

### 3.1 目录与清单规范

插件按**能力职责**分目录，目录名为纯英文 kebab-case：不含 `L<n>-` 前缀，不含中文。

```
dasep-plugins/
├─ foundation/            底座与本机治理（L0）
├─ control-security/      管控与安全（L1）
├─ asset-authorization/   资产与授权（L2）
├─ ai-capability/         AI 能力（L3）
├─ execution-collaboration/ 执行与协同（L4）
├─ connectors/            连接器（L5）
├─ observability/         观测（L6）
├─ persistence/           持久化（L7）
├─ plugin.zh.md          本文档（架构权威）
└─ README.md              插件总览与索引

dasep-plugins/<layer-slug>/<plugin-id>/
├─ package.json      name: "@dasep-plugins/<plugin-id>"，private: true
├─ cordis.yml        id / name / description / config（类型 + 默认值 + 说明齐全）
├─ tsconfig.json     统一继承根配置
├─ README.md         职责 / 功能清单 / 内核扩展点 / 数据所有权 / 依赖 / **明确不做** / 配置
└─ src/              装配入口 index.ts + 职责拆分文件（见 §3.1.1）
```

| layer-slug | 职责分层 | 插件数 |
|---|---|---|
| `foundation` | 底座与本机治理 | 3 |
| `control-security` | 管控与安全 | 7 |
| `asset-authorization` | 资产与授权 | 5 |
| `ai-capability` | AI 能力 | 5 |
| `execution-collaboration` | 执行与协同 | 5 |
| `connectors` | 连接器 | 8 |
| `observability` | 观测 | 2 |
| `persistence` | 持久化 | 2 |

**命名规范**
- 目录名：纯英文 kebab-case，无 `L<n>-` 前缀、无中文
- 平台插件 `dasep-<domain>`，连接器插件 `dasep-connector-<system>`，存储插件 `dasep-store-<kind>`
- 导出服务名 `dasep<Domain>`（大驼峰），事件前缀 `dasep/<域>/<动作>`

### 3.1.1 插件源码组织规范（`index.ts` 只做装配入口）

统一结构：`src/index.ts` **只保留三件事**——插件 id（`name`）、配置形态（config 引用）、装配入口
（`apply`）。业务逻辑按职责拆分到独立 ts 文件；通用契约 / 配置 / 接口放 `config.ts`；有「注入源 /
提供者 / 处理器集合」的插件用独立聚合文件；子目录命名贴合领域概念。

```
src/
├─ index.ts            # name + apply（装配入口：只做生命周期装配，逻辑尽量薄，不写业务实现）
├─ config.ts           # 通用契约：接口 / 类型 / 配置定义（保持 index 干净）
├─ <domain>.ts         # 按职责拆分：一个职责一个文件
└─ <domain>/           # 职责多时可建子目录，命名贴合领域概念（如 input-gate 的 sections/）
   ├─ config.ts        #   该领域的契约
   └─ ...
```

**规则（新增逻辑时遵循）**

| # | 规则 |
|---|---|
| S1 | `index.ts` 只保留 `name`、config 引用、`apply`；不写具体业务实现 |
| S2 | 契约 / 接口 / 配置类型放 `config.ts`（或领域子目录下 `config.ts`），不堆在 index |
| S3 | 具体逻辑按职责拆文件（一个职责一个 ts），不把多个领域塞进一个文件 |
| S4 | 有「注入源 / 提供者 / 处理器」集合的插件：每个源一个 ts，聚合列表独立文件（如 `providers.ts`），`index.ts` 只遍历装配 |
| S5 | 子目录命名贴合领域概念（如系统提示词段 → `sections/`），与类型命名一致 |
| S6 | 扩展新能力 = 新加 ts 加入聚合列表，`index.ts` 不改（保持装配入口稳定） |

**示例**：`dasep-input-gate`（输入闸门：上下文插入 + 命令拦截/分发）

```
src/
├─ index.ts            # name + apply：遍历 SECTION_PROVIDERS 注册段（只做装配）
└─ sections/
   ├─ config.ts        # 契约：PromptSectionProvider / PreparedSection / ProviderConfig
   ├─ preference.ts    # 偏好注入源（一个源一个文件）
   └─ providers.ts     # SECTION_PROVIDERS 聚合列表（新增注入源 = 新 ts + 加入此列表）
```

落地进度：本规范自 2026-10 起对新拆分插件生效；现有已实现插件按此逐步对齐；骨架插件（待实现）实现时遵循本规范。

### 3.2 生命周期与依赖规范

| # | 规则 | 说明 |
|---|---|---|
| R1 | 初始化在插件入口的 `apply()` 内完成 | 卸载时返回 disposer，**不留残留副作用**（C-6） |
| R2 | 插件**禁止直接 import 兄弟插件** | 跨插件只走服务（`ctx.get()`）+ 事件（3.3） |
| R3 | 依赖宿主与内核类型时走 `dasep-common` 的最小类型声明 | 不引入内核内部包，避免跨版本耦合 |
| R4 | **可选服务一律声明为可选**，读取时判空并降级 | 禁止把可选服务当强依赖（否则禁用即崩，违反 C-6） |
| R5 | 路径只从 `dasep-common` 取 | 禁止硬编码路径、禁止自己开数据库 |
| R6 | 存储只经 `dasep-storage`（引擎）+ `dasep-store-sql`（域表） | 见 3.5 |
| R7 | 事件名只允许 `dasep/` 前缀 | 消费内核原生事件时用原生事件名 |

### 3.3 服务与事件契约

**服务**：所有 dasep 自定义服务**一律可选**（本地单机模式可能不存在），命名 `dasep<Domain>`，读取一律判空调用。

| 服务 | 提供者 | 层 | 主要消费者 |
|---|---|---|---|
| `dasepFacade` | `dasep-manager` | L0 | 全局 |
| `dasepPreference` | 宿主注入（dasep-storage） | L0 | session, channel |
| `dasepJanitor` | `dasep-janitor` | L0 | desktop（用量看板 / 一键清理）；`dasep-notify` 只订阅其事件，不取服务 |
| `dasepControlPlane` | `dasep-control-plane` | L1 | 全局 |
| `dasepInstallation` | `dasep-installation` | L1 | remote-client, telemetry |
| `dasepRemote` | `dasep-remote-client` | L1 | control-plane, telemetry |
| `dasepRbac` | `dasep-rbac` | L1 | 全局 |
| `dasepVault` | `dasep-vault` | L1 | model-router, dasep-connector-core, store-vector |
| `dasepEntitlement` | `dasep-entitlement` | L1 | asset-hub, model-router, knowledge-ingest |
| `dasepAssetHub` | `dasep-asset-hub` | L2 | session, skill-guard, approval, market |
| `dasepAssetMarket` | `dasep-asset-market` | L2 | asset-hub |
| `dasepSkillRegistry` | `dasep-skill-registry` | L2 | asset-hub, skill-guard, workflow |
| `dasepSkillGuard` | `dasep-skill-guard` | L2 | session, approval |
| `dasepPrompts` | `dasep-prompt-library` | L2 | session, workflow |
| `dasepModelRouter` | `dasep-model-router` | L3 | doc-pipeline, rag-bridge, session |
| `dasepDocPipeline` | `dasep-doc-pipeline` | L3 | knowledge-ingest, channel, dasep-connector-mail, dasep-connector-wiki |
| `dasepKnowledgeIngest` | `dasep-knowledge-ingest` | L3 | rag-bridge；`dasep-janitor` 只订阅 `dasep/knowledge/stale` 事件 |
| `dasepRag` | `dasep-rag-bridge` | L3 | session, workflow |
| `dasepGuardrail` | `dasep-guardrail` | L3 | 全局 |
| `dasepSession` | `dasep-session` | L4 | channel, workflow |
| `dasepChannel` | `dasep-channel` | L4 | dasep-connector-oa, dasep-connector-mail |
| `dasepApproval` | `dasep-approval` | L4 | skill-guard, workflow, notify, connector-* |
| `dasepNotify` | `dasep-notify` | L4 | 全局 |
| `dasepWorkflow` | `dasep-workflow` | L4 | session, notify |
| `dasepConnectorCore` | `dasep-connector-core` | L5 | 全部连接器 |
| `dasepTelemetry` | `dasep-telemetry` | L6 | 全局 |
| `dasepAudit` | `dasep-audit` | L6 | 全局 |
| `dasepStore` | `dasep-store-sql` | L7 | 全局 |
| `dasepVectorStore` | `dasep-store-vector` | L7 | knowledge-ingest, rag-bridge |

**事件**（`dasep/<域>/<动作>`，全小写，连字符分词）

| 事件 | 载荷要点 | 主要订阅者 |
|---|---|---|
| `dasep/control-plane/ready` | `{ mode, endpoint }` | 全局（消除挂载顺序依赖） |
| `dasep/control-plane/policy-updated` | `{ domain, version, policy }` | rbac, entitlement, guardrail, approval |
| `dasep/control-plane/stale` | `{ domain, since }` | 全局（进入离线态提示） |
| ~~`dasep/model-config/updated`~~（已移除） | — | 模型配置改为**桌面版主动拉取**（`refreshModelConfig`），不做推送事件 |
| `dasep/remote/online` / `offline` | `{ client }` | 全局（补跑初始化） |
| `dasep/remote/command` | `{ commandId, action, payload }` | manager |
| `dasep/installation/activated` | `{ instanceId, tenantId }` | 全局 |
| `dasep/entitlement/changed` | `{ tier, quotas }` | asset-hub, model-router, knowledge-ingest |
| `dasep/entitlement/exceeded` | `{ dimension, used, limit }` | notify |
| `dasep/grant/granted` / `revoked` / `expiring` | `{ subject, resource, expiresAt? }` | audit, session |
| `dasep/asset/installed` / `uninstalled` / `updated` | `{ assetId, kind, version }` | audit, session |
| `dasep/knowledge/indexed` / `stale` | `{ sourceId, docId, chunks }` | rag-bridge, notify, workflow |
| `dasep/knowledge/quota-warning` | `{ used, limit, ratio }` | notify, janitor |
| `dasep/rag/degraded` | `{ level, reason }` | notify, telemetry |
| `dasep/approval/requested` / `decided` / `escalated` | `{ id, spec, decision?, by? }` | notify, audit, workflow |
| `dasep/channel/inbound` | `{ channel, from, text, attachments }` | session, approval |
| `dasep/preference/remembered` | `{ key, value, scope }` | session |
| `dasep/egress/assertion` | `{ host, kind, allowed }` | audit（零存储自检） |
| `dasep/cache/pressure` | `{ kind, usedMb, limitMb }` | notify |
| `dasep/workflow/finished` | `{ runId, status, step }` | notify, audit |

### 3.4 资产客体统一模型

所有"管理员能授权给用户的东西"都建模成 `AssetRef`：

```ts
interface AssetRef {
  kind: 'skill' | 'prompt' | 'connector' | 'agent-pack' | 'knowledge-base' | 'model-key'
  id: string
  version: string
  /** 声明式权限需求：安装/启用时由租户二次确认 */
  requiredPermissions: string[]
  /** 供应商标签：高安全租户可整体屏蔽 */
  origin: 'official' | 'partner' | 'community'
  /** 商业属性：市场区分免费领用 / 付费 / 订阅 / 开源 */
  license: 'proprietary' | 'paid' | 'subscription' | 'open-source'
  /** 是否高危（generic connector、shell、文件写、凭证读）—— 默认关闭 */
  highRisk: boolean
  /** 可见范围：公开市场 / 企业私有（只在本企业内分发） */
  visibility: 'market' | 'private'
}
```

### 3.5 存储分层：引擎 vs 域仓储

| | `dasep-storage`（顶层库） | `dasep-store-sql`（插件） |
|---|---|---|
| **定位** | **低层存储引擎** | **业务域仓储** |
| **拥有** | `IAppDb`（关系库封装）、`IFileCache`（LRU/TTL）、`IAppConfigStore`（JSON/YAML） | **业务表**、schema、迁移、按域仓储 API |
| **不拥有** | ❌ 不定义任何业务表 | ❌ 不实现存储引擎，直接用 `IAppDb` |
| **驱动** | **单一引擎**（本地关系库） | 无驱动选择概念 |
| **被谁注入** | 由 `dasep-store-sql` 在启动时实例化并暴露 | 全局消费方 |

**铁律**
- ❌ **客户端不做多驱动选择**。云端用 MySQL 属于 `dasep-saas/api` 自己的持久化，与客户端插件**完全无关**；客户端直连云端数据库就是数据面上云，违背铁律 L-1。
- **配置与数据分离**：本机全局配置（主题、数据目录、端点）走 `config/`；用户偏好记忆走 `storage/` 的 `user_preference` 表（需要查询与版本）；托管凭据密文走 `storage/` 的 `vault_secret` 表。**业务数据一律不进 `config/`**。
- 每个表必须在 schema 注释里标明 **A/B/C/D 类别与权威源**（铁律 DB-1）。

### 3.6 新增插件检查清单

1. 目录结构与清单文件齐全，`README.md` 四要素完整（定位 / 功能清单 / 数据所有权 / 明确不做）
2. 跨插件通信只经服务与事件，**不 import 兄弟插件**（R2）
3. 提供 disposer，卸载无残留副作用（C-6 / R1）
4. 依赖方向符合 2.2，**不产生环**（C-3）；必须双向的场景已改为事件或注册式（2.3）
5. 遥测经 `dasepTelemetry.emit()`，**只发元数据不带内容载荷**
6. 凭证经 `dasepVault.resolve()`，自己不存密钥
7. 授权经 `dasepRbac.can()`；额度经 `dasepEntitlement.check()`（1.5）
8. 写操作声明审核策略交 `dasepApproval`，**不自行放行**（C-5）
9. 新表已在 `dasep-store-sql` 登记并声明 A/B/C/D 类别与权威源（DB-1）
10. 不做流量中转、不存原始文档、不存凭证明文、不上云偏好记忆（L-1 ~ L-6）
11. 若要上架市场：实现 `AssetHandler` + 声明 `requiredPermissions` / `license` / `visibility`，且形态必须是**配置 + 少量脚本**（C-7）
12. 通过第 5 章模式矩阵的三种模式自检

## 4. 插件详解

> 统一格式：**定位 / 功能清单 / 数据所有权 / 对外服务 / 硬依赖 / 边界（不做）**。
> 数据所有权一栏同时标注数据类别（见 1.4.0）。

### L0 · 底座与本机治理层（3 个）

#### 1. `dasep-manager` — 系统门面与事件总线

| 项 | 内容 |
|---|---|
| **定位** | 客户端的单一入口与胶水层：对外承接内核事件，对内广播 dasep 事件，并把全局覆写配置收口 |
| **功能清单** | ① `dasepFacade` 门面（**已实现**，实现 `IDasepFacade` 挂 `ctx.dasepFacade`）：全局覆写配置读写（经 `ctx.dasepConfig`）、插件状态查询/启停（经 `ctx.dasepPluginAdmin`）、遥测入口（转发 `ctx.dasepTelemetry`）<br>② **事件总线**：承接内核原生事件 → 广播 dasep 事件<br>③ **hook-router**（**已实现**）：`before_prompt` / `after_prompt` / `before_invoke_skill` / `after_invoke_skill` / `before_invoke_connector` / `after_invoke_connector` / `on_error` 七类钩子。订阅 DSH 内核原生事件（`agent/pre-step`、`turn/end`、`tools/*`、`agent/error`、`agent/request-error`）→ 翻译 → `ctx.emit` 扇出；`tools/*` 按载荷 `kind` 分流 skill/connector（无 kind 默认 skill）<br>④ **模型配置**：桌面版主动拉取最新三类模型配置，经 `dasep-model-router` 的 `refreshModelConfig` 应用（L0 不直接依赖 L3，见 D-2）——**不再有 `dasep/model-config/updated` 推送事件**<br>⑤ **全局覆写配置**：feature flags、护栏开关、限额、上报开关 |
| **数据所有权** | `app_config`（全局覆写配置：本机类别 B 落 `config/`，经 `IAppConfigStore`；策略类覆写属 A 类缓存，经 `control-plane`） |
| **对外服务** | `dasepFacade` |
| **硬依赖** | `dasep-store-sql`（可选）、`dasep-telemetry`（软依赖） |
| **边界（不做）** | ❌ 不做权限判定 ❌ 不解凭证 ❌ 不管资产安装 ❌ 不管实例准入 ❌ 不决定注入内容 |

#### 2. ~~`dasep-preference`~~ — 本地用户偏好与记忆（已移除）

插件已删除（2026-10）：偏好职责已拆至 `dasep-storage`（PREFERENCE.md 存储 → `ctx.dasepPreference`）、
`dasep-input-gate`（系统提示词注入），无独立插件必要。注：原 `/preference` 聊天命令已一并移除
（2026-10，偏好改由设置页「我的偏好」管理；`dasep-common/command` 现仅承载技能斜杠命令）。

#### 3. `dasep-janitor` — 本机运维与缓存治理

| 项 | 内容 |
|---|---|
| **定位** | 客户端"水电煤"运维：保证磁盘不爆、缓存不脏、数据库不慢 |
| **功能清单** | ① **缓存清理**：驱动 `IFileCache` 的 LRU + TTL + 磁盘水位清理<br>② **磁盘水位守护**：`cache/temp/logs/storage` 各自上限，按优先级淘汰<br>③ **临时文件清理**：解析中间产物、Embedding 中间态<br>④ **过期向量清理**：源文件已删 / 权威库已删的本地副本<br>⑤ **日志轮转**：按天切分、按大小压缩、按保留期删<br>⑥ **关系库维护**：VACUUM、WAL checkpoint、旧会话清理<br>⑦ **缓存重建**：一键清空 A 类缓存并从管控面全量重建（铁律 DB-3）<br>⑧ **用户可见**：目录占用看板 + 一键清理，**明确区分"可安全清空"与"重要数据"**<br>⑨ **预警联动**：发 `dasep/cache/pressure`，由 `dasep-notify` 触达 |
| **数据所有权** | `janitor_stat`（类别 C） |
| **对外服务** | `usage()` / `clean(scope)` / `rebuildCache()` / `vacuum()` / `setLimits()` / `schedule()` |
| **硬依赖** | `dasep-storage`、`dasep-store-sql` |
| **边界（不做）** | ❌ 不删业务数据（需用户确认）❌ 不删审计（保留期归 `audit`）❌ 不碰 `config/` ❌ 不直接调 `dasep-notify`（发事件，避免成环，见 2.3） |

---

### L1 · 管控与安全层（7 个）

#### 4. `dasep-control-plane` — 管控面 SPI 与本地实现

> ★ 支撑"客户可自研云端管理平台"的关键抽象，也是"本地 / SaaS / 客户自研三态共用一套插件"的支点。

| 项 | 内容 |
|---|---|
| **定位** | **策略与元数据的唯一来源**。定义 13 域 SPI，并提供"本地实现"这一默认实现 |
| **功能清单** | ① **定义 `IControlPlane` SPI**，13 域严格对齐 1.7：<br>　`identity()` `org()` `grants()` `modelKeys()` `subscription()` `assetCatalog()` `market()` `telemetry()` `operationLog()` `auditLog()` `approvalPolicy()` `vectorConfig()` `instances()`<br>② **本地实现**（默认）：完全离线，数据落本机，配置入口由桌面宿主 / DSH 自带管理页承担（本地模式下 1.4.2 的真实元数据即由此权威）<br>③ **远程实现**：`dasep-remote-client` 接入官方 SaaS 或客户自研平台<br>④ **策略缓存**：拉取后缓存，**离线用最后快照并标 `stale`**（铁律 DB-2 / DB-4）<br>⑤ **一致性**：策略版本号 + ETag，避免每次会话全量拉<br>⑥ **模式切换**：`local ⇄ remote` 只换实现，**不改任何业务插件**（铁律 L-8）<br>⑦ **权威源声明**：每域携带 `authority: 'local' \| 'cloud' \| 'customer'`，业务插件据此决定读写方向<br>⑧ **离线预算**：下发 `offlineGraceHours` 与各域缓存有效期 |
| **数据所有权** | `control_plane_cache`（类别 A；本地模式下升级为权威） |
| **对外服务** | 13 域方法 + `authorityOf(domain)` + `isStale(domain)` + `onPolicyUpdate(cb)` |
| **硬依赖** | `dasep-store-sql`（本地实现）、`dasep-remote-client`（远程实现，二者互斥） |
| **边界（不做）** | ❌ 不做业务执行 ❌ 不做流量中转 ❌ 不存原始文档 ❌ 不存会话原文 ❌ 不做权限判定（只提供策略，由 `rbac` 判定） |

#### 5. `dasep-installation` — 实例身份与 Profile

| 项 | 内容 |
|---|---|
| **定位** | 回答"我是谁、我属于谁、我能自述什么能力"，与 `control-plane` 的"我能用啥"严格分离 |
| **功能清单** | ① **实例身份**：`instanceId`（安装生成）、`instanceName`、版本号<br>② **首次激活**：输入租户邀请码/激活码 → 换取 `instanceId` + 绑定 `tenantId`<br>③ **心跳与在线态**：定期上报，断线指数退避<br>④ **版本上报与升级提示**<br>⑤ **能力自述**：声明已启用插件与已装资产（供管控面校验订阅）<br>⑥ **实例生命周期**：重装、迁移、注销、解绑<br>⑦ **多 Profile**：单机可建多个独立 Profile（各自用户集合、资产授权、知识库作用域），实现同机多用户隔离<br>⑧ **本机角色**：首启动创建本机管理员；支持 管理员 / 普通用户 / 只读访客 三档（属用户维度，非第四层） |
| **数据所有权** | `installation`、`profile` |
| **对外服务** | `getId()` / `getTenantId()` / `getVersion()` / `activate(code)` / `heartbeat()` / `capabilities()` / `profile()` / `switchProfile()` |
| **硬依赖** | `dasep-vault`、`dasep-store-sql` |
| **边界（不做）** | ❌ **无"实例准入审批"** ❌ 不读策略（→ `control-plane`）❌ 不判权限 ❌ 不管知识库内容 |
| **本地模式共享语义** | ① 本地模式**知识库/向量作用域 = 实例级（机器级）**，同机所有登录用户共享<br>② 需按用户隔离 → 启用**多 Profile**，各自独立目录与向量集合<br>③ 本地模式**无法跨机器共享**（能力边界，非缺陷）；企业内共享须走 SaaS 或内网中继<br>④ 资产授权可精确到**人**，但**知识内容本身是机器级的** |

#### 6. `dasep-remote-client` — 远端管控面客户端

| 项 | 内容 |
|---|---|
| **定位** | `control-plane` 的一种**远程实现**。它是"连管控面的管道"，不是管控面本体 |
| **功能清单** | ① 长连接（WebSocket / HTTP 轮询）+ 断线指数退避<br>② **实例凭证托管**：`instanceId`/`secret` 交 `dasep-vault` 加密落盘，云端不存明文<br>③ **接收远程指令**：策略更新、资产安装、插件启停、模型配置变更 → **发 `dasep/remote/command` 事件**，由 `dasepFacade` 消费并执行<br>④ **上报**：实例/插件状态、遥测汇总、操作与审计日志（受租户开关控制）、Token 计量、版本号<br>⑤ **令牌刷新**：访问 + 刷新令牌轮换<br>⑥ **上线广播**：发 `dasep/remote/online`，让早挂载插件补跑初始化（消除挂载顺序依赖）<br>⑦ **冲突策略**：云端 vs 本地修改的覆盖规则（A 类数据本地不得留无主增量，DB-1）<br>⑧ **安全**：传输加密、指令签名校验、重放防护 |
| **数据所有权** | 无独立业务表（凭证入 `vault_secret`） |
| **对外服务** | `dasepRemote`、宿主 HTTP 客户端服务 |
| **硬依赖** | `dasep-vault`、`dasep-installation`（**不依赖 `dasep-manager`**，指令经事件下发，见 2.2 D-2） |
| **边界（不做）** | ❌ **不中转任何数据面流量**（L-1）❌ 不存原始文档 ❌ 不做策略语义（只搬运，语义归 `control-plane`）❌ 不做支付结算 ❌ 不做配额判定 |

#### 7. `dasep-local-manager` — ~~本地管理后台~~（已移除）

> **2026-09 移除**：单机"本地兜底"职责不成立——单机必需的能力（模型自配、向量本地
> sqlite/Qdrant、插件自由装）全由 DSH 自带与 `dasep-storage` 覆盖；文档原清单里的
> 组织/授权/审核/遥测查询/资产管理恰是单机不要的。单机静默由「三个 SDK 不装配 +
> skill-guard 单机放行」保证，不需要管理后台插件。开源项目如需 SaaS 类云端平台可自行开发。
> 保留本条编号为占位，避免 §4 后续编号漂移。

#### 8. `dasep-rbac` — 授权判定 ★

| 项 | 内容 |
|---|---|
| **定位** | **唯一**说了算"这个主体能不能用这个资产"的插件。组织授权的单一裁决点 |
| **功能清单** | ① **主体**：层级 `租户 → 部门 → 用户`；角色作为正交标签（见 0.2）<br>② **客体**：统一 `AssetRef`（3.4），含**知识库**与**模型密钥组**<br>③ **授权判定**：`allow/deny` 双向，**deny 优先**；部门级默认 → 用户级覆盖 → 角色并集<br>④ **可见性裁剪**：`filterVisible()` 在注入 Agent 上下文**之前**裁剪 —— **无授权用户连提示词都看不到**<br>⑤ **三层前置校验**：资产白名单 → 角色权限 → 员工开关，任一不过则不注入<br>⑥ **高危默认关闭**：generic connector、shell/bash、文件写、凭证读 —— 新建授权默认拒绝<br>⑦ **模型密钥授权**：控制用户能否用"公司统一 Key"（个人 Key 始终可用）<br>⑧ **知识库授权**：可授权给**部门**或**某人**，检索前前置过滤，部门级向量隔离由此实现<br>⑨ **临时授权**：`expiresAt`（如借阅 7 天），到期自动回收并通知，到期前预警<br>⑩ **批量授权**：按部门/角色批量下发，可单条覆盖<br>⑪ **离职一键回收**：禁用用户 → 回收全部授权（临时授权自然失效）<br>⑫ **授权变更审计**：发 `dasep/grant/*` 事件交 `dasep-audit`<br>⑬ **策略源可切换**：本地档 / 远程档，判定逻辑同一份 |
| **数据所有权** | `grant`、`subject`、`resource`（类别 A） |
| **对外服务** | `can(access)` / `filterVisible(assets)` / `grant()` / `revoke()` / `revokeUser()` / `grantTemporary()` / `visibleKnowledgeBases()` |
| **硬依赖** | `dasep-control-plane`、`dasep-store-sql` |
| **内核扩展点** | Agent 前置步骤 waterfall、工具守卫 |
| **边界（不做）** | ❌ 不存凭证（→ `vault`）❌ **不做审批流**（授权 ≠ 审核，L-7）❌ 不解释业务语义 ❌ 不管商业额度（→ `entitlement`） |

#### 9. `dasep-vault` — 凭证保险箱 ★最高优先

| 项 | 内容 |
|---|---|
| **定位** | **唯一**能拿到明文凭证的地方。整个系统里只有它在调用瞬间把明文注入内存 |
| **功能清单** | ① **双模凭证**：<br>· **本地模式**：用户自录 → 本机系统凭据管理器（Windows DPAPI / macOS Keychain）→ **永不上传**<br>· **云端托管**：管理员统一配置 → 管控面加密存储 → 下发后**仅本地解密**<br>② **三类模型 Key 统一托管**：LLM / Embedding / Rerank（双源合并逻辑见 `dasep-model-router`）<br>③ **业务系统凭证**：连接器实例只绑 `credentialRef`，永不存明文<br>④ **优先级**：个人凭证 >（有授权时）管理员统一凭证<br>⑤ **本地加密**：本机密钥派生；明文**仅在发起请求瞬间注入内存**，不落盘、不进日志、不进遥测载荷<br>⑥ **云端密钥不用于代调**：只在客户端解密后使用，**管控面永不拿它调业务系统**（L-1 / L-2）<br>⑦ **轮换与吊销**：强制轮换、离职清理、泄露应急吊销<br>⑧ **使用审计**：只记 `credentialRef + connectorId + userId + 时间`，永不记明文<br>⑨ **泄露兜底**：`scrub()` 扫描日志 / 异常 / 遥测导出前的凭证并打码<br>⑩ **BYO 向量库凭证**（1.6 模式 A）：客户自有 pgvector / Milvus 口令 |
| **数据所有权** | `vault_secret`（托管密文来自云端属 A 类；个人凭证在系统凭据管理器属 B 类） |
| **对外服务** | `resolve(ref, userId)` / `setPersonal()` / `removePersonal()` / `setManaged()` / `rotate()` / `revoke()` / `scrub(obj)` |
| **硬依赖** | `dasep-store-sql`、本机凭据管理器 |
| **内核扩展点** | 宿主凭据服务挂载点（模型 Key 与业务凭证同一保险箱） |
| **边界（不做）** | ❌ 不存业务数据 ❌ 不管资产权限 ❌ 不发网络请求 ❌ 不把明文交给任何持久化通道 |

#### 10. `dasep-entitlement` — 会员权益与配额执行

| 项 | 内容 |
|---|---|
| **定位** | 商业权益在客户端的**唯一执行点**。与 `rbac` 取交集：一个管"授权"，一个管"买了没" |
| **功能清单** | ① **订阅快照**：从 `control-plane.subscription()` 拉取，缓存 + 版本标记<br>② **功能门**：按订阅等级裁剪可用插件与资产类目（未订阅插件在 UI 与运行时均不可见）<br>③ **配额执行**：`token/月`、`并发会话数`、`知识库数`、`向量总量`、`连接器实例数`<br>④ **三个强制点**：资产安装前（功能门）、模型调用前（Token）、知识库摄取前（存储）<br>⑤ **降级优先于拒绝**：超配额依次 `关 rerank → 降小模型 → 关向量库`；无降级空间才拒绝并提示可购买<br>⑥ **本地版无订阅概念**：全部配额视为无限（`tier: 'local'`）<br>⑦ **订阅变更即时生效**：发 `dasep/entitlement/changed`，各强制点热更新 |
| **数据所有权** | 无（订阅数据属 A 类，经 `control-plane` 读） |
| **对外服务** | `tier()` / `check(dimension)` / `remaining(dimension)` / `can(feature)` / `onChanged(cb)` |
| **硬依赖** | `dasep-control-plane` |
| **边界（不做）** | ❌ 不做计费结算（纯服务端）❌ 不判组织权限（→ `rbac`）❌ 不阻断已开始的会话（仅阻断新调用）❌ 不做审核决策 |

---

### L2 · 资产与授权层（5 个）

> 核心规则：**用户可以随便安装内核支持的 Skill，但必须管理员授权才能使用。**

#### 11. `dasep-asset-hub` — 资产中心

| 项 | 内容 |
|---|---|
| **定位** | 6 类资产的**本地生命周期中枢**：注册、装卸、启用、版本、依赖、可见性 |
| **功能清单** | ① **统一资产注册**：6 类客体（skill / prompt / connector / agent-pack / knowledge-base / model-key）元数据 CRUD<br>② **AssetHandler SPI**：各类型的安装/卸载/校验/渲染由对应插件提供（Skill → skill-registry，Prompt → prompt-library，Connector → dasep-connector-core）<br>③ **Agent 角色包**：复合资产 = Skill 集合 + 系统提示词 + **知识库绑定** + 模型配置<br>④ **★ 知识库绑定（三层作用域）**：<br>· **会话级**：临时挂载，结束即失效<br>· **用户级**：该用户默认绑定的知识库<br>· **资产级**：Skill / 角色包声明所需知识库，安装时校验可见性<br>· **自动路由**：未显式绑定时，按问题语义在可见知识库中自动选库（`autoRoute`）<br>⑤ **版本管理**：安装、升级、降级、冲突检测、失败回滚<br>⑥ **依赖解析**：角色包 → Skill + 知识库 + 模型 的依赖闭包<br>⑦ **授权对接**：**安装 ≠ 可用**；`canUse(assetId, userId)` 交 `dasep-rbac`<br>⑧ **可见性裁剪**：会话启动时按授权过滤后注入<br>⑨ **企业私有资产**：`visibility: 'private'` 只在本企业内分发，不上架公开市场<br>⑩ **本地资产目录**：本地资产/模板落 `config/assets/`，支持导入导出<br>⑪ **市场对接**：接收 `dasep-asset-market` 的安装指令 |
| **数据所有权** | `asset`、`asset_install`、`kb_binding` |
| **对外服务** | `register()` / `install()` / `uninstall()` / `enable()` / `list(kind)` / `canUse()` / `bindKnowledgeBase(scope)` / `resolvePack()` / `exportBundle()` |
| **硬依赖** | `dasep-rbac`、`dasep-entitlement`、`dasep-store-sql` |
| **边界（不做）** | ❌ 不执行资产内部逻辑 ❌ 不做授权判定（→ `rbac`）❌ 不做市场交易（→ `asset-market`）❌ 不做内容检索（→ `rag-bridge`） |

#### 12. `dasep-asset-market` — 资产市场客户端

> 面向各行业企业的 prompt / skill / 连接器 / Agent 交易**与开源市场**（如各版本 ERP 连接器、法律合同 Skill）。

| 项 | 内容 |
|---|---|
| **定位** | 资产**发现与领用**通道，只对接目录与分发，不管理本地安装生命周期 |
| **功能清单** | ① **类目**：提示词包 / Skill / 连接器模板 / Agent 角色包 / 开源项目<br>② **双轨制**：<br>· **商业轨**：付费单品 / 订阅包 / 免费领用；交易、订单、佣金在服务端<br>· **开源轨**：`license: 'open-source'` —— 免费下载、版本公开、**明确标注"社区适配，非原厂官方"**<br>③ **行业维度**：制造 / 商贸 / 金融 / 法律 / 医疗 / 政企 / 财税 / 人事 / 生产 / 客服，支持行业标签与场景检索<br>④ **领用与采购**：资产绑定当前租户<br>⑤ **分发落地**：下载模板 → 本地资产目录 → 调 `asset-hub` 安装<br>⑥ **第三方资产开关**：租户级开关，高安全租户只允许【平台官方】+【开源】<br>⑦ **元数据校验**：`依赖权限列表`、`适配场景`、`版本号`、`已知限制`；**声明权限与实际行为不符则拒绝安装**<br>⑧ **扫描结论消费**：静态扫描在服务端，客户端读结论并执行拒绝 / 告警<br>⑨ **版本更新推送**与冲突处理<br>⑩ **标签与免责声明透传**：【平台官方】/【第三方服务商】/【开源社区】<br>⑪ **企业内二次修改**：允许本地改模板，**禁止对外上架**<br>⑫ **无管控面模式**：读本地清单，可手动导入市场模板 |
| **数据所有权** | `market_record`（领用记录，类别 A） |
| **对外服务** | `browse()` / `detail()` / `acquire()` / `listInstalled()` / `setThirdPartyPolicy()` / `checkUpgrade()` / `browseByIndustry()` |
| **硬依赖** | `dasep-control-plane`、`dasep-asset-hub` |
| **边界（不做）** | ❌ 不执行商品逻辑 ❌ 不做交易结算与佣金（纯服务端）❌ 不存版权信息 ❌ 不管理安装生命周期（→ `asset-hub`） |

#### 13. `dasep-skill-registry` — Skill 注册与审核

| 项 | 内容 |
|---|---|
| **定位** | Skill 的**入库闸门**：能不能进、什么版本、风险多高 |
| **功能清单** | ① **导入**：Web 上传 / CLI 上传 / 市场安装；`SKILL.md`（约束型）与 `yaml + PTC`（可执行型）<br>② **格式识别与归类**<br>③ **风险分级**：低 / 中 / 高（可执行型默认不低于「中」）<br>④ **静态扫描**：硬编码密钥、高危域名、shell 命令、可疑外联地址<br>⑤ **白名单管理**：管理员手动增删<br>⑥ **版本快照**：保存、查看历史、版本对比、一键回滚<br>⑦ **审核流**：提交 → 通过 / 驳回 → 记录留存；**未通过不注册到内核**<br>⑧ **对接内核**：通过后暴露给 Agent 使用<br>⑨ **调用统计**：次数、失败率、人工审核次数 |
| **数据所有权** | `skill`、`skill_version`（类别 B：本地资产） |
| **对外服务** | `submit()` / `approve()` / `reject()` / `list()` / `snapshot()` / `diff()` / `rollback()` / `stats()` |
| **硬依赖** | `dasep-rbac`、`dasep-store-sql` |
| **边界（不做）** | ❌ 不执行 Skill 脚本 ❌ 不做白名单生效（→ `skill-guard`）❌ 不做运行时拦截 |

#### 14. `dasep-skill-guard` — Skill 权限护栏

| 项 | 内容 |
|---|---|
| **定位** | 把 Skill 里声明的 `allow_tools` **真正变成运行时的工具过滤器**，并对写类操作强制审核 |
| **功能清单** | ① **声明解析**：读 `allow_tools`，编译为工具过滤器<br>② **白名单落地**：在 Agent scope 内施加工具限制，**必须用 scoped 上下文**<br>③ **越权拦截**：未声明工具 → 拒绝 + 审计<br>④ **写入类强制审核**：写类工具（POST/PUT/DELETE、单据增改、数据删除、导出）→ 强制审核策略 = `approve`，**Skill 不可自行关闭**（C-5）<br>⑤ **只读可关**：查询类允许配置化免审<br>⑥ **凭证隔离**：源码出现疑似密钥 → 拦截，改走 `credentialRef`<br>⑦ **第三方 Skill 权限取交集**：市场安装权限 = 声明 ∩ 租户授权，租户侧二次确认<br>⑧ **子智能体传播**：过滤器随 scope 继承，子级不可剥离 |
| **数据所有权** | `tool_allowlist`（类别 C，可重算） |
| **对外服务** | `applyTo(agentScope, decl)` / `isWriteTool(name)` / `classify(toolCall)` |
| **硬依赖** | `dasep-rbac`、`dasep-skill-registry` |
| **内核扩展点** | 工具过滤器、工具守卫、审核策略注入 |
| **边界（不做）** | ❌ 不实现审核 UI 与状态机（→ `approval`）❌ 不做内容注入防御（→ `guardrail`）❌ 不做权限判定（→ `rbac`）❌ 不做内容脱敏 |

#### 15. `dasep-prompt-library` — 提示词包

| 项 | 内容 |
|---|---|
| **定位** | 提示词资产的**内容与渲染**中枢：成套、模板化、参数化 |
| **功能清单** | ① 导入 / 管理 / 版本（成套：财务、生产、采购、人事、法务、客服、销售、合同）<br>② 变量声明与渲染（`{{var}}` 模板 + 参数 schema + 校验）<br>③ 供 Skill / 会话 / 工作流调用，也可注册为斜杠命令<br>④ 授权与可见性（接 `rbac` + `asset-hub`）<br>⑤ 行业标签与检索<br>⑥ 显式标注"效果依赖模型版本与业务场景，不保证开箱即用"<br>⑦ 作为 `AssetHandler` 供 `asset-hub` 调用 |
| **数据所有权** | `prompt_pack`（类别 B：本地资产） |
| **对外服务** | `render(packId, vars)` / `list()` / `preview()` / `install()` |
| **硬依赖** | `dasep-rbac`、`dasep-asset-hub` |
| **边界（不做）** | ❌ 不做向量检索 ❌ 不存模型密钥 ❌ 不做效果优化 ❌ 不管注入时机（→ `session`） |

---

### L3 · AI 能力层（5 个）

#### 16. `dasep-model-router` — 模型路由与密钥托管

> 承接："从云端同步三类模型 API Key 存到本地，与内核原有用户自定义配置合并存储，用户可自配也可用管理员统一 Key"
> 承接："用户请求大模型是客户端直接与三方模型 API 交互，不走 SaaS 转接"

| 项 | 内容 |
|---|---|
| **定位** | 客户端的**模型配置路由层**。只做"选哪个模型、用哪个 Key、够不够量"，**绝不代理流量** |
| **功能清单** | ① **三类模型统一纳管**：LLM / Embedding / Rerank，各自独立 provider 与端点<br>② **★ 双源密钥合并（核心）**：<br>· 云端托管 Key（管理员统一配置，密文下发，本地解密）<br>· 本地自定义 Key（用户自行添加）<br>· 两者**并存**、各带来源标记，用户**自由选择**使用哪一套（可设优先级 / 默认源，随时切换）<br>· ⚠️ **两类 Key 落点不同，这是设计定论不是实现细节**：<br>　· **LLM** —— 路由档案（`provider` / `baseURL` / `models[]` / `api` / `displayName` / `apiKeyEnv`）**合入 DSH settings**（非机密、落盘，进程重启后模型列表仍在）；`apiKeyEnv` 存的是一个**标记串**（形如 `DASEP_CLOUD_LLM_<id>`）而非密钥，用来判定"这条是云端统管还是用户自配"；真 Key **零落盘**<br>　· **Embedding / Rerank** —— **完全不进 DSH**（DSH 全仓无此二类模型类型，见 [`dsh-capability.zh.md §2.3`](./dsh-capability.zh.md)）；三类模型的权威副本**一律驻内存**（含明文 Key）<br>· ⚠️ **调用时拦截注入**：LLM 调用前按标记串判定，命中则注入内存中的真 Key；**不写回 DSH 凭据存储**（写入即明文落进 `.credentials.yaml`，且完全无必要——DSH 的 `apiKeyEnv` 本就是每请求解析，见 [`dsh-capability.zh.md §2.3`](./dsh-capability.zh.md)）<br>③ **多基座 provider 注册**：DeepSeek / 通义 / 豆包 / 本地推理（vLLM、Ollama）<br>④ **模型路由**：按 用户 / 角色 / Skill / Agent 角色包解析目标模型；**资产不绑死基座**，运行时可切<br>⑤ **直连三方 API**：**无任何流量中转层**（L-1）<br>⑥ **配额预检**：按 用户/角色/Skill 检查 Token 配额，交 `dasep-entitlement` 执行<br>⑦ **用量上报**：Token 用量报 `dasep-telemetry`（只转发，不统计）<br>⑧ **密钥健康检查**：连通性探测、失效提示、轮换提醒<br>⑨ **出网纳管**：模型 API 端点纳入 `dasep-guardrail` 出网白名单<br>⑩ **★ 配置同步入口（主动拉取）**：桌面版**每次重启 / 登录后主动调接口**取最新三类模型配置（不做服务端推送），经 `dasep-model-router` 的 `refreshModelConfig` 应用——同步逻辑只有这一个入口，幂等且带 bundle 版本号；内存凭据桥（方案①）见 [`dsh-capability.zh.md §2.8.1`](./dsh-capability.zh.md) |
| **数据所有权** | 无（Key 归 `dasep-vault`；路由偏好归 `app_config`；**三类模型的权威副本驻进程内存**，进程退出即消失） |
| **对外服务** | `providers(kind)` / `resolveKey(kind, pref)` / `route(modelPref)` / `precheckQuota()` / `testKey()` / `setPreferredSource(kind, source)` / `applyCloudConfig(bundle)` / `refreshModelConfig(ctx, { fetchRegistry })`（幂等，桌面版主动拉取时调用） |
| **硬依赖** | `dasep-vault`、`dasep-rbac`、`dasep-entitlement`、`dasep-telemetry` |
| **边界（不做）** | ❌ **不中转推理流量** ❌ 不自建流式封装 ❌ 不自建异常包装（内核已有重试）❌ 不做计费结算（只计量）❌ **不落盘 Key 明文**（明文只在内存，见 [`crypto.zh.md §6`](./crypto.zh.md)）❌ **不把云端 Key 写进 DSH 凭据存储**（L-6）❌ **不把 embedding/rerank 塞进 DSH**（DSH 无此二类模型类型）❌ 不做重排逻辑（只提供 Rerank 模型） |

#### 17. `dasep-doc-pipeline` — 解析 / OCR / 切片 / Embedding

| 项 | 内容 |
|---|---|
| **定位** | **纯产出**层：把任意文档变成"切片 + 向量 + 全文索引 + 溯源元数据"四件套，**不关心存哪** |
| **功能清单** | ① **多格式解析**：PDF / Word / Excel / PPT / 图片 / Markdown / HTML / TXT<br>② **版式与表格还原**：表格结构、合并单元格、多栏排版、页眉页脚剔除<br>③ **本地 OCR**：票据 / 表单 / 扫描件 / 合同 → 结构化字段提取<br>④ **语义清洗**：断词连字符、编码修复、页码噪声<br>⑤ **文本切片**：按语义边界分块，**保留溯源元数据**（文件、页码、坐标、章节）<br>⑥ **本地 Embedding**：本机算力生成向量，**原始文档永不上传**（L-3）<br>⑦ **★ 全文/BM25 索引**：与向量**同源**产出，供 1.9.1 的 L2 关键词降级使用<br>⑧ **输出契约**：切片 + 向量 + 全文索引 + 溯源元数据 四件套<br>⑨ **临时文件治理**：中间产物落 `temp/`，用后即清（`dasep-janitor` 兜底）<br>⑩ **作为工具暴露**：Agent 直调仅暴露 `extractFields` / `ocr` 等提取类子能力；全套切片 / 向量 / 索引产出只经 `knowledge-ingest` 编排落库 |
| **数据所有权** | 无（**不落库**） |
| **对外服务** | `parse(file)` / `ocr(image)` / `chunk(text)` / `embed(chunks)` / `buildKeywordIndex(chunks)` / `extractFields(file)` |
| **硬依赖** | `dasep-model-router`（Embedding） |
| **边界（不做）** | ❌ 不管知识库生命周期（→ `knowledge-ingest`）❌ 不做检索（→ `rag-bridge`）❌ **不落库**（落库由 ingest 统一编排，见 2.3）❌ 不把原始文件传出内网 |

#### 18. `dasep-knowledge-ingest` — 知识摄取

> 承接："本地授权用户可以在指定目录下放公司各类知识文档，系统会定时向量化存储"

| 项 | 内容 |
|---|---|
| **定位** | 知识**进入向量世界**的唯一通道。决定"扫什么、切完写哪、多久扫一次" |
| **功能清单** | ① **知识源注册**：本地指定目录（多目录）、NAS / SMB 共享盘、单文件上传、连接器远程知识源（`SourceProvider` SPI）<br>② **目录扫描**：递归、扩展名黑白名单、大小与数量上限<br>③ **定时向量化**：可配周期（默认空闲触发 + 定时兜底），**增量扫描**（mtime + size + 内容哈希）<br>④ **管线编排**：扫描 → `doc-pipeline` 解析/切片/Embedding → **统一落库**（本地副本 + 权威库）<br>⑤ **★ 写入目标断言**：按 1.6 三态决定写入目的地；**模式 A 下只允许写客户 endpoint**，越界即拒绝并告警<br>⑥ **上传边界（硬约束）**：只上传切片与向量，**绝不上传原始文件**（L-3）<br>⑦ **删除与归档**：源文件删除 → 副本同步清理；软删除保留 N 天可恢复<br>⑧ **同步状态**：每源文档数、失败数、上次同步时间、失败原因<br>⑨ **变更事件**：`dasep/knowledge/indexed` / `stale`，通知关联知识库与角色包<br>⑩ **多知识库隔离**：按 知识库 × 部门 分区<br>⑪ **配额预警**：80% 触发 `quota-warning`（接 `entitlement` + `janitor`）<br>⑫ **重建支持**：切换向量三态或换 Embedding 模型时一键全量重建 |
| **数据所有权** | `vector_source`、`ingest_state`（类别 A） |
| **对外服务** | `addSource()` / `removeSource()` / `scan()` / `sync()` / `status()` / `reindex()` |
| **硬依赖** | `dasep-doc-pipeline`、`dasep-store-vector`、`dasep-control-plane`、`dasep-entitlement`、`dasep-guardrail` |
| **边界（不做）** | ❌ 不做检索 ❌ 不做解析算法 ❌ 不做权限判定（接 `rbac` 结论）❌ 不存原始文档 ❌ 不实现向量引擎（→ `store-vector`） |

#### 19. `dasep-rag-bridge` — 检索桥接

| 项 | 内容 |
|---|---|
| **定位** | 上层 Agent 与检索世界之间**唯一**的门。所有 RAG 需求只依赖它 |
| **功能清单** | ① **统一检索接口**：`query()` / `retrieve()`，上层 Agent 只依赖本插件<br>② **三级检索顺序**：本机缓存副本 →（开中继）内网中继副本 → 权威向量库；**弱一致，缓存缺失自动降级**<br>③ **权限前置过滤**：按 租户-部门-用户 + 知识库归属过滤（部门级隔离）<br>④ **Rerank**：调用 Rerank 模型（配置来自 `model-router`），Top-N 精排<br>⑤ **溯源返回**：引用片段 + 原文定位（文件、页码、坐标）+ 来源标识<br>⑥ **调用监控**：耗时、命中率、空结果率、Top-K 分布<br>⑦ **★ 降级链执行**：严格实现 1.9.1 的 L0→L3，**任何降级都显式标注并上报 `dasep/rag/degraded`**<br>⑧ **限流**：单用户 QPS、排队超时转降级<br>⑨ **上下文组装**：把检索结果交给 `dasep-session` 注入 |
| **数据所有权** | `rag_stat`（类别 C） |
| **对外服务** | `query()` / `retrieve()` / `stats()` / `setTopK()` / `setFilters()` / `degradationState()` |
| **硬依赖** | `dasep-store-vector`、`dasep-rbac`、`dasep-model-router` |
| **边界（不做）** | ❌ 不做向量化 ❌ 不做切片 ❌ 不做解析 ❌ 不做重排模型管理（→ `model-router`）❌ 不直连向量库实现细节 ❌ 不决定上下文注入时机 |

#### 20. `dasep-guardrail` — 安全护栏

| 项 | 内容 |
|---|---|
| **定位** | 内容与出网的**唯一闸门**：进出的内容都要过它，所有出网目的地都要过它 |
| **功能清单** | ① **提示注入防御**（输入侧）<br>② **敏感信息脱敏**（入参 + 出参）：身份证、手机号、银行卡、密码、密钥、合同金额<br>③ **越权预检**：配合 `skill-guard`，危险操作判定「直接拦 / 转审核 / 放行」<br>④ **合规词表过滤**<br>⑤ **★ 出网管控**：出站目的地白名单；BYO 模式下只允许客户 endpoint + 三方模型 API<br>⑥ **★ 零存储断言**：出网审计 + 一键自检（列出所有出网目的地，确认无我方域名）；发 `dasep/egress/assertion`<br>⑦ **策略热更新**：来自管控面，本地缓存<br>⑧ **拦截审计**：所有拦截交 `dasep-audit`<br>⑨ **落地**：工具守卫 + 工具执行前置检查 |
| **数据所有权** | `guardrail_policy`（类别 A） |
| **对外服务** | `guardFactory(policy)` / `redact(text)` / `scan(text)` / `classifyRisk(toolCall)` / `egressCheck(host, kind)` / `assertNoEgress()` / `updatePolicy()` |
| **硬依赖** | `dasep-control-plane`、`dasep-rbac` |
| **内核扩展点** | 工具守卫、工具执行前置检查 |
| **边界（不做）** | ❌ 不做人工审批（→ `approval`）❌ 不做权限判定（→ `rbac`）❌ 不做内容生成 ❌ 不配置出网目的地（策略来自管控面，C-5） |

---

### L4 · 执行与协同层（5 个）

#### 21. `dasep-session` — 会话与 Agent 编排接入

| 项 | 内容 |
|---|---|
| **定位** | 会话是"用户 + 授权 + 资产 + 记忆 + 模型"的装配现场。本插件负责**装配时机与顺序** |
| **功能清单** | ① 会话生命周期：创建、恢复、结束、fork、标题生成<br>② 上下文管理：窗口裁剪、压缩、**挂载用户记忆**（内容来自 `preference`）<br>③ 会话隔离：按 用户 / 部门 / 租户 隔离，互不可见<br>④ **三层前置校验**：执行 `dasep-rbac` 白名单 + 角色权限 + 员工开关，**不过则不注入资产**<br>⑤ **资产注入**：按授权组装系统提示词（提示词包 + 角色包 + 知识库绑定 + 模型配置）<br>⑥ **配额前置**：新会话前调 `dasep-entitlement`<br>⑦ Agent 绑定：会话 → Agent 实例、模型、Skill 集合<br>⑧ 会话持久化：委托内核会话持久化；**不存云端**<br>⑨ 记忆与提示注入：系统提示组装阶段落地 |
| **数据所有权** | `session_binding`（类别 C） |
| **对外服务** | `open()` / `close()` / `list()` / `fork()` / `bindAgent()` / `injectableAssets()` |
| **硬依赖** | `dasep-rbac`、`dasep-asset-hub`、`dasep-rag-bridge`、`dasep-model-router`、`dasep-entitlement` |
| **边界（不做）** | ❌ 不做多渠道入站（→ `dasep-channel`）❌ 不做检索实现（→ `rag-bridge`）❌ 不存记忆内容（→ `preference`）❌ 不存会话原文到云端 ❌ 不做授权判定 |

#### 22. `dasep-channel` — 多渠道接入

| 项 | 内容 |
|---|---|
| **定位** | 把"消息从哪来"这一维度收口到一个插件，其余插件不感知渠道差异 |
| **功能清单** | ① 入站通道：Web UI / 企业微信 / 钉钉 / 飞书 / 邮件 / 开放 API / Webhook<br>② 统一入站协议：各渠道消息 → 统一入站事件 `dasep/channel/inbound` → `dasep-session` 建会话（渠道协议适配由 `dasep-connector-oa` / `dasep-connector-mail` 等提供，channel 只做收口）<br>③ 出站推送：回复推回原渠道（接 `notify`）<br>④ 渠道身份映射：渠道用户 ↔ DASEP 用户（接 `rbac`）<br>⑤ 附件落地：渠道附件 → `doc-pipeline`<br>⑥ 卡片交互回调：IM 卡片按钮 → 审核 / 确认（接 `approval`）<br>⑦ 限流与去重：按渠道 QPS + 消息去重 |
| **数据所有权** | `channel_binding`（类别 A：渠道用户映射属组织数据） |
| **对外服务** | `register(adapter)` / `dispatch()` / `reply()` |
| **硬依赖** | `dasep-session`、`dasep-notify` |
| **边界（不做）** | ❌ 不做会话管理 ❌ 不做审批状态机 ❌ 不做渠道专属协议实现（→ `dasep-connector-oa` / `dasep-connector-mail`）❌ 不存消息原文 |

#### 23. `dasep-approval` — 审核中心 ★

| 项 | 内容 |
|---|---|
| **定位** | "这一次要不要人批"的**唯一裁决者**。核心设计是**注册式回答器**——它定义插槽，不知道谁会来填（2.3 无环依赖的关键） |
| **功能清单** | ① **内核桥接**：审核阻塞在工具调用链上，**未审核数据不进模型上下文**<br>② **★ 策略引擎**：加载 1.8 四层规则（连接器实例 / 动作 / 参数模式 / 风险默认），命中即判定 `pass/approve/redact/limit/block`<br>③ **内部审核收件箱**：待审列表、详情、批量处理、通过 / 驳回 / 转交 / 加签<br>④ **★ 注册式回答器**：`registerAnswerer(channel)` —— 桌面端收件箱、IM、外部 OA **各自注册**，审批插件不反向依赖任何连接器<br>⑤ **外部 OA 桥接**：泛微 / 蓝凌等，发起审批 + 回调 + 状态查询<br>⑥ **审核单标准化**：业务类型、单据、金额、风险级别、附件、变更前后差异<br>⑦ **数据边界**：`redact` 动作先脱敏再返回；原始返回报文明文不落盘（L-5）<br>⑧ **超时与升级**：`onTimeout: reject`（fail-closed）+ 超时升级到上级<br>⑨ **幂等**：不重复推送、不重复计票<br>⑩ **审核人鉴权**：审核人须持该资产授权，越权审核直接拒绝并审计<br>⑪ **留痕**：全过程进 `dasep-audit` |
| **数据所有权** | `approval_task`（类别 C：审核运行态） |
| **对外服务** | `request(spec)` / `classify(toolCall)` / `inbox()` / `decide(id, result)` / `registerAnswerer(ch)` / `pending()` / `updatePolicy()` |
| **硬依赖** | `dasep-notify`、`dasep-rbac`、`dasep-store-sql` |
| **边界（不做）** | ❌ 不做连接器协议适配 ❌ **不依赖任何具体连接器**（靠注册式）❌ 不实现外部审批系统的业务流 ❌ 不做权限判定（→ `rbac`）❌ 不存被审核数据原文 |

#### 24. `dasep-notify` — 消息触达

| 项 | 内容 |
|---|---|
| **定位** | 全系统**唯一的对外发声口**。任何需要"告诉人"的事都发事件给它 |
| **功能清单** | ① 多通道触达：站内、邮件（`dasep-connector-mail`）、企微/钉钉/飞书（`dasep-connector-oa`）<br>② 事件订阅：审核待办、护栏拦截、任务失败、配额超限、实例离线、资产更新、知识库同步失败、**磁盘水位**、**向量配额预警**、**检索降级**、**工作流完成**<br>③ 模板渲染：事件 → 文案 + 变量 + 深度链接到审核收件箱<br>④ 触达策略：按事件/级别路由、免打扰时段、值班升级<br>⑤ 可靠性：幂等键、重试、失败降级（**绝不阻塞主流程**） |
| **数据所有权** | `notify_template`（类别 C） |
| **对外服务** | `subscribe()` / `send()` / `notify(event)` / `bindInbound()` |
| **硬依赖** | `dasep-telemetry`（可选）、`dasep-store-sql` |
| **边界（不做）** | ❌ 不发未脱敏敏感数据到公网 ❌ 不做业务消息营销 ❌ 不做审批决策（→ `approval`）❌ 不做入站收口（→ `dasep-channel`）❌ 插件间一律走事件调用（`send()` 仅限桌面端 / 本地 UI 使用） |

#### 25. `dasep-workflow` — 自动化编排

| 项 | 内容 |
|---|---|
| **定位** | 把"多步骤、需要人参与、可断点续跑"的流程从会话里拿出来，做成可复用的编排 |
| **功能清单** | ① DAG 编排：多步骤业务流程定义（YAML / 表单）<br>② 触发源：手动、会话内、**定时（cron）**、事件（webhook / 连接器回调 / 审核结果 / 知识库变更）<br>③ 步骤类型：Skill 调用、连接器调用、条件分支、循环、子工作流、人工节点、**等待审核**<br>④ 断点续跑：失败 / 重启后从检查点恢复<br>⑤ 重试与幂等：步骤级重试、幂等键防重复提交写操作<br>⑥ 上下文传递：步骤间变量绑定与数据映射<br>⑦ 运行态可观测：当前步骤、耗时、失败原因、完整轨迹<br>⑧ 通知：节点级成功 / 失败（发事件给 `notify`） |
| **数据所有权** | `workflow_run`、`workflow_run_state`（类别 C：运行态） |
| **对外服务** | `define()` / `run()` / `resume()` / `cancel()` / `status()` / `history()` |
| **硬依赖** | `dasep-skill-registry`、`dasep-connector-core`、`dasep-approval`、`dasep-notify` |
| **边界（不做）** | ❌ 不做 Agent 主循环（→ `session`）❌ 不做可视化编辑器 ❌ 不实现业务算法（→ Skill / 连接器）❌ 不存业务数据 |

---

### L5 · 连接器层（8 个，`dasep-plugins/connectors/`）

> 划分的两条关键理由：① **模板化 adapter 才能做市场商品**，代码化 connector 做不出商品生态（C-7）；② **公共机制必须收口**（HTTP、鉴权、限流、映射、工具暴露），否则每个连接器重复实现且质量不可控。

#### 26. `dasep-connector-core` — 连接器公共引擎 ★

| 项 | 内容 |
|---|---|
| **定位** | 所有连接器的**唯一公共机制层**，也是"action 变成 Agent 工具"的唯一地点 |
| **功能清单** | ① 统一 HTTP 引擎：封装、超时、重试、指数退避、连接池<br>② 鉴权适配器：bearer / basic / apiKey header / query token / 自定义签名（HMAC、时间戳+nonce、body 摘要）<br>③ 凭证获取：统一走 `dasep-vault`<br>④ 限流熔断：QPS、并发、失败率熔断、半开探测、降级返回（防 Agent 循环打垮 ERP）<br>⑤ 字段映射引擎：路径映射、枚举转换、类型转换、日期格式、单位换算<br>⑥ 报文转换：厂商响应 → 统一模型；错误码 → 统一连接器错误<br>⑦ 分页抽象：offset / cursor / page 统一为迭代器<br>⑧ 遥测上报：每次调用报 `dasep-telemetry`（**只发元数据**）<br>⑨ 实例注册中心：连接器实例注册 / 查询 / 启停<br>⑩ **★ action → Tool 桥接**：把每个 action 注册为 Agent 工具 —— **这是连接器生态能否成立的分水岭；只提供 service 而不暴露 tool，等于没有连接器**<br>⑪ **审核声明**：每个 action 可声明 `requiredPermissions` 与建议审核动作，交 `dasep-approval` |
| **数据所有权** | `connector_instance`（类别 B：实例配置含私有 endpoint，属本机私有） |
| **对外服务** | `register(instance)` / `get(id)` / `list()` / `invoke(id, action, args, ctx)` / `test(id)` / `unregister(id)` / `declareAudit(instance)` |
| **硬依赖** | `dasep-vault`、`dasep-rbac`、`dasep-entitlement`、`dasep-telemetry`、`dasep-approval`（声明式） |
| **边界（不做）** | ❌ 不写厂商业务语义 ❌ **不存业务数据**（L-5）❌ 不做授权判定（→ `rbac`）❌ 不做工具白名单（→ `skill-guard`）❌ 不做审核状态机 |

#### 27. `dasep-connector-generic` — 动态通用连接器

| 项 | 内容 |
|---|---|
| **定位** | **运行时后台 UI 动态创建连接器实例，无需编译发布**。长尾业务系统的接入方式 |
| **功能清单** | ① UI 动态创建实例：名称、endpoint、鉴权、action 列表（method/path/headers/query/body 模板）、字段映射、枚举转换<br>② 每实例独立开关 + 独立 `credentialRef`<br>③ 实例配置存储：一期全局覆写配置；二期独立存储<br>④ 连接器测试：连通性 + 样例请求回放<br>⑤ 高危标注：**默认不对普通用户开放**，仅管理员按需授权<br>⑥ action → tool 自动生成：实例配置即时生效<br>⑦ 限流继承：实例级覆盖 core 默认<br>⑧ 进程隔离选项：默认共享进程，提供独立进程开关 |
| **数据所有权** | 无（入 `connector_instance`） |
| **对外服务** | `createInstance(spec)` / `listInstances()` / `testInstance(id)` |
| **硬依赖** | `dasep-connector-core` |
| **约束（须进产品文档）** | 只适合普通 HTTP 接口；特殊签名 / OAuth 自动刷新 / 复杂业务转换 → 需专用 adapter 或 suite 插件 |
| **边界（不做）** | ❌ 不做 OAuth 自动刷新 ❌ 不做复杂签名 ❌ 不做业务逻辑 |

#### 28. `dasep-connector-suite` — 业务系统适配模板包

| 项 | 内容 |
|---|---|
| **定位** | **把 8 大领域的企业系统适配做成"配置化 adapter 商品"**。收敛"每厂商一个插件"的做法 |
| **功能清单** | ① 领域套件：crm / erp / mes / wms / srm / lowcode / cms / ticket<br>② adapter 形态：**配置 + 少量转换脚本**（非硬编码 TS）—— C-7 的直接落地<br>③ 厂商 profile 区分：用友 U8 / U9 / BIP、金蝶云星空 / 星辰 —— **同厂商多产品线参数化，这是代码化 adapter 无法规模化的根因**<br>④ 预置 adapter：yonyou-BIP、yonyou-U8、kingdee-云星空、kingdee-星辰<br>⑤ **开源化**：每个 adapter 可作为 `license: 'open-source'` 的市场商品发布，**明确标注"社区适配，非原厂官方"**<br>⑥ 只读优先（MVP）：仅封装查询类（Token 刷新、HTTP 封装、分页、错误码翻译）<br>⑦ 写入类后置（V3），且写入类默认强制审核（由 `skill-guard` 落实） |
| **adapter 声明结构** | `{ id, vendor, productLine, version, auth, endpoints: [{ key, method, path, paging, params }], mappings, errorCodes, readOnly, requiredPermissions, auditAction }` |
| **数据所有权** | `adapter_profile`（类别 B：本地资产） |
| **对外服务** | `listAdapters()` / `instantiate(adapterId, params)` / `describe(adapterId)` |
| **硬依赖** | `dasep-connector-core` |
| **边界（不做）** | ❌ 不做业务逻辑 ❌ 不做单据写入（V3 前）❌ **不硬编码厂商** ❌ 不做事务补偿 |

#### 29. `dasep-connector-commerce` — 销售订单与客服

| 项 | 内容 |
|---|---|
| **定位** | 电商店铺与客服两条强相关链路合并：订单源于客服会话，客服产生订单 |
| **功能清单** | ① 三方销售平台：抖音小店 / 淘宝 / 京东 / 拼多多 / 有赞 —— 订单同步、退换货、对账<br>② 平台 Webhook / 轮询：增量拉取 + 平台回调<br>③ 智能客服接管：接待会话由 `dasep-channel` 统一入站，本插件提供客服台业务（AI 辅助接待、人工一键接管）<br>④ 工单联动：接待 → 工单（suite/ticket）<br>⑤ 全渠道会话：并入 `dasep-channel` 统一入站<br>⑥ **订单 / 客户数据导出默认需审核**（按 1.8 L2 规则预置） |
| **数据所有权** | 无（数据不落盘，L-5） |
| **对外服务** | `listShops()` / `syncOrders()` / `takeoverSession()` / `createTicket()` |
| **硬依赖** | `dasep-connector-core`、`dasep-channel` |
| **边界（不做）** | ❌ 不做平台运营规则 ❌ 不做物流（后置）❌ 不存订单数据 |

#### 30. `dasep-connector-oa` — OA + IM 通道

| 项 | 内容 |
|---|---|
| **定位** | 两条通道合一：**组织架构数据源**（供 `rbac` / 本地 `org` 域）+ **IM 交互通道**（供 `notify` / `channel`） |
| **功能清单** | ① OA 审批：泛微、蓝凌 —— 发起审批、查询状态<br>② **组织架构**：部门 / 人员 / 岗位查询，实现 `OrgSourceProvider` 契约并**注册**给 `dasep-control-plane` 本地实现（本地模式真实用户元数据的重要来源；注册式反向，不构成硬依赖，见 2.5 #14）<br>③ 公文摘要：正文抽取 + 摘要（调 `model-router`）<br>④ IM 通道：企微 / 钉钉 / 飞书 —— 发消息、收消息、卡片交互回调<br>⑤ **注册式回答器**：向 `dasep-approval` 注册"通过 IM 回审核结论"的能力（**不建立反向依赖**）<br>⑥ 入站事件化：收到 IM / webhook 消息后调用 `dasepChannel` 服务交给 `dasep-channel` 统一收口（统一事件 `dasep/channel/inbound` 由 channel 发出）<br>⑦ webhook 回调接收：平台回调入站（签名校验） |
| **数据所有权** | `oa_mapping`（渠道用户 ↔ DASEP 用户映射，类别 A） |
| **对外服务** | `fetchOrg()` / `startApproval()` / `queryApproval()` / `sendIM()` / `onCardAction()` |
| **硬依赖** | `dasep-connector-core` |
| **边界（不做）** | ❌ 不实现审批状态机（→ `approval`）❌ 不做授权判定（→ `rbac`）❌ 不存公文正文 |

#### 31. `dasep-connector-mail` — 邮箱（IMAP / SMTP）

| 项 | 内容 |
|---|---|
| **定位** | 邮件的收发与解析。注意：**它是 Agent 的输入源与输出审计对象，不是自动发信工具** |
| **功能清单** | ① IMAP 收信：多文件夹、增量拉取（UID 游标）、过滤规则<br>② SMTP 发信：发信、回复、转发、抄送、草稿<br>③ 邮件解析：MIME 多部分、正文净化、编码处理、附件提取<br>④ 附件落地：PDF / 图片 → `doc-pipeline`（合同、发票、报表）<br>⑤ 鉴权：密码 / OAuth2（Exchange、QQ 企业邮、163、Gmail）<br>⑥ 事件化：新邮件调用 `dasepChannel` 服务交给 `dasep-channel` 统一收口（统一事件 `dasep/channel/inbound`，可触发 Skill / 工作流）<br>⑦ 业务联动：AI 生成回复草稿 → **人工或审核确认后**由 SMTP 发出 |
| **数据所有权** | 无（邮件原文不落业务库） |
| **对外服务** | `fetchMail()` / `sendMail()` / `saveDraft()` / `extractAttachments()` |
| **硬依赖** | `dasep-connector-core`、`dasep-doc-pipeline` |
| **边界（不做）** | ❌ 不托管企业邮箱 ❌ 不做反垃圾 ❌ **不自动发信**（必须人工或审核确认）❌ 不做营销邮件 |

#### 32. `dasep-connector-wiki` — 远程知识源

| 项 | 内容 |
|---|---|
| **定位** | 把已有的企业 Wiki 变成知识源。**只做"源适配"，不进入知识管线之后** |
| **功能清单** | ① 平台适配：语雀、飞书知识库、钉钉知识库、Confluence<br>② **只实现 `SourceProvider` 契约**：列举文档、目录查询、取回正文与附件、增量游标<br>③ 接入管线：交给 `knowledge-ingest` 统一扫描与向量化<br>④ **权限求交**：源站权限 ∩ DASEP 权限，防越权检索<br>⑤ 多租户空间映射 |
| **数据所有权** | `wiki_space_map`（类别 A） |
| **对外服务** | 作为知识源 provider，供 `knowledge-ingest` 注册 |
| **硬依赖** | `dasep-connector-core` |
| **边界（不做）** | ❌ 不做 RAG ❌ 不做向量化 ❌ 不长期存文档正文 ❌ 不做切片（→ `doc-pipeline`）❌ 不做权限判定（→ `rbac`） |

#### 33. `dasep-connector-mcp` — MCP 双向桥接

| 项 | 内容 |
|---|---|
| **定位** | 让 DASEP 既能**吃**外部 MCP 工具，又能**被**外部 MCP 客户端使用，一次打通生态 |
| **功能清单** | ① **入站**：外部 MCP Server 工具聚合进 DASEP 工具集<br>② **出站**：DASEP 连接器实例 / action 导出为 MCP Server（出站监听默认仅本机回环；需对外 / 内网暴露时显式开启并鉴权，不受 §7.1 一刀切约束）<br>③ 传输：stdio / SSE / Streamable HTTP<br>④ 工具名空间隔离：`connectorId.action` 前缀，避免撞名<br>⑤ 权限映射：MCP 工具 → `AssetRef`，纳入 `rbac` + Skill `allow_tools`<br>⑥ 凭证走 vault，不进配置<br>⑦ 健康检查与熔断：不可用时工具自动摘除 |
| **数据所有权** | `mcp_server`（类别 B：本地连接配置） |
| **对外服务** | `importServer()` / `exportServer()` / `listTools()` |
| **硬依赖** | `dasep-connector-core`、`dasep-rbac` |
| **边界（不做）** | ❌ 不自研 MCP 协议实现（内核已有 MCP 能力）❌ 不做权限判定（→ `rbac`）❌ 不绕过 `skill-guard` 暴露未声明工具 |

---

### L6 · 观测层（2 个）

> 两个插件的分工本质是**"可聚合"与"不可篡改"**的区别：telemetry 服务于运营与优化，audit 服务于合规与追溯。

#### 34. `dasep-telemetry` — 统一观测

| 项 | 内容 |
|---|---|
| **定位** | 全系统**唯一的"跑得怎么样"数据出口**。硬约束：**内容零载荷** |
| **功能清单** | ① **统一事件入口** `emit()`：所有插件统一上报口<br>② **★ 全链路追踪（Trace）**：以"一次会话"为根 span，逐轮次展开，聚合总耗时、每轮耗时、模型、**Token（入/出/缓存命中）**、工具调用次数与耗时、错误数、模型切换次数、降级事件<br>③ **★ 内容零载荷（硬约束）**：遥测事件**只含元数据**（名称、耗时、大小、状态、错误码），**绝不含 prompt 文本、工具入参/返回、切片内容**；字段走**白名单**，非白名单一律丢弃<br>④ **统一指标**：调用次数、错误率、错误码分布、耗时 P50/P95/P99、队列深度、连接器健康、检索命中率与降级分布<br>⑤ **Token 计量**：接收 `model-router` 上报，按 `会话/用户/角色/部门/实例/Agent/Skill/模型` 八维统计<br>⑥ 聚合与时间窗口：分钟 / 小时 / 天 + 实时窗口<br>⑦ 阈值告警：用量、配额占用率、错误率突增、实例离线、连接器熔断、磁盘水位、向量配额<br>⑧ **Exporter 机制**：`local-db` / `otlp` / `http-webhook`（重试 + 退避 + 事件类型过滤 + 多目标）<br>⑨ 查询与看板数据接口：用量 / 成本趋势、ROI<br>⑩ 事件类型注册表：统一命名与 schema<br>⑪ **★ 会话链路遥测上报（已落地）**：采集 DSH `ctx.sessionTelemetry` 的 ledger 记录 → `ConversationCollector` 按会话聚合（会话 Id / userId / merchantId / departmentId / 起止 / 每次模型请求 provider·model·token·耗时·interrupted / tool call 成功空·失败记错 / skills·connectors 聚合；**无对话正文**）→ 会话结束经 `dasep-remote-client` 的 `TelemetrySdk` 上报 `/api/v1/telemetry/conversation`（**免 MAC 签名**——遥测上报安全级别低，见 `request-mac.ts EXEMPT_API_PARTS`）；DTO 与路径常量在 `dasep-common` |
| **数据所有权** | `telemetry_event`、`metric_agg`（类别 C；上报汇总为 A） |
| **对外服务** | `emit()` / `trace()` / `recordToken()` / `query()` / `alert()` / `addExporter()` / `setEnabled(false)` |
| **硬依赖** | `dasep-store-sql`（可选） |
| **边界（不做）** | ❌ 不做计费结算 ❌ **不保存任何业务内容** ❌ 不保存凭证明文 ❌ 不被 `notify` 反向依赖（告警走事件）❌ 不做合规留痕（→ `audit`） |

#### 35. `dasep-audit` — 审计与操作日志（双通道）

> 对应元数据域 #8 操作日志 与 #9 审计日志 —— **两者定义与通道必须分离**

| 项 | 内容 |
|---|---|
| **定位** | 合规与追溯的落点。**append-only + hash chain，不可篡改**。与 `telemetry` 的区别是"可聚合 vs 不可篡改" |
| **功能清单** | ① **通道 A · 操作日志**（配置变更视角）：授权变更、模型配置变更、插件启停、资产安装卸载、连接器增删、策略变更 → `operation_log`<br>② **通道 B · 审计日志**（数据访问视角）：谁通过哪个 Skill/连接器**读取/写入**了什么、批了什么、导出过什么 → `audit_log`<br>③ **消费内核会话事件**：工具调用与结果、审核询问/决定/策略、沙箱模式、权限预置、Agent 创建/销毁/错误、子智能体、LLM 重试<br>④ **消费 dasep 事件**：`dasep/grant/*`、`dasep/asset/*`、`dasep/egress/assertion`、凭证使用（仅 `credentialRef`）<br>⑤ **★ 工具载荷捕获**：`captureToolPayload` 开关，**捕获后必须脱敏**再落库；口径见 1.4.4<br>⑥ **落点**：本地 `storage/`（类别 A；SaaS 模式下同步上报云端，受租户开关控制）<br>⑦ **双模式**：租户可关闭云端上报，**仅本地留存**，且本地保留期更长<br>⑧ **保留策略 + 归档冷存**：按天 / 按月分区、超期归档<br>⑨ **查询与导出**：界面查询 + 批量导出<br>⑩ **合规报表**：高危操作专项、离职用户操作追溯<br>⑪ **完整性**：append-only + hash chain |
| **数据所有权** | `operation_log`、`audit_log`（类别 A） |
| **对外服务** | `recordOperation()` / `recordAudit()` / `queryOperation()` / `queryAudit()` / `export()` / `complianceReport()` / `setCloudReport(false)` / `setRetention(days)` / `setPayloadCapture(bool)` |
| **硬依赖** | `dasep-store-sql`、`dasep-telemetry`（可选） |
| **边界（不做）** | ❌ 不存会话原文到云端 ❌ 不实现冷存后端 ❌ 不做告警通知（→ `notify`）❌ 不自建指标聚合（→ `telemetry`）❌ 不存凭证明文 |

---

### L7 · 持久化层（2 个，`dasep-plugins/store/`）

> 划分理由：把**机制**（引擎）与**内容**（业务表）分开，让"换存储实现"与"加业务表"互不影响；同时保证"**只有一处能建表**"（C-2）。

#### 36. `dasep-store-sql` — 业务域仓储

| 项 | 内容 |
|---|---|
| **定位** | **全系统唯一允许建业务表的地方**。存储的"业务面" |
| **功能清单** | ① **业务域表**（本插件拥有）：`user_preference` `installation` `profile` `grant` `subject` `resource` `asset` `asset_install` `kb_binding` `prompt_pack` `skill` `skill_version` `tool_allowlist` `connector_instance` `adapter_profile` `mcp_server` `vault_secret` `control_plane_cache` `vector_source` `ingest_state` `rag_stat` `guardrail_policy` `telemetry_event` `metric_agg` `operation_log` `audit_log` `approval_task` `notify_template` `channel_binding` `oa_mapping` `wiki_space_map` `market_record` `workflow_run` `workflow_run_state` `janitor_stat` `session_binding` 等（`app_config` 为本机全局配置，落 `config/` 经 `IAppConfigStore`，见 3.5）<br>② **Schema 迁移**：版本号、向前迁移、失败回滚<br>③ **事务与连接池**：批量写审计 / 遥测的事务边界<br>④ **域仓储 API**：按域暴露增删改查，供业务插件消费<br>⑤ **引擎注入**：启动时实例化并暴露 `IAppDb` / `IAppConfigStore` / `IFileCache`<br>⑥ **崩溃恢复**：WAL 模式、备份策略<br>⑦ **表元数据登记**：每表声明 A/B/C/D 类别与权威源（铁律 DB-1） |
| **数据所有权** | 全部业务表 |
| **对外服务** | `dasepStore`（域仓储 API）+ 三个引擎实例 |
| **硬依赖** | `dasep-storage` |
| **边界（不做）** | ❌ 不做多驱动选择（客户端单一引擎）❌ 不存向量（→ `store-vector`）❌ 不存会话原文 ❌ 不自研存储引擎 ❌ 不含业务逻辑 |

#### 37. `dasep-store-vector` — 向量持久化

| 项 | 内容 |
|---|---|
| **定位** | 向量的**唯一读写通道**，与 `knowledge-ingest`（决定写哪）和 `rag-bridge`（决定查什么）严格分离 |
| **功能清单** | ① 向量读写 primitive：`upsert()` / `query()` / `deleteBySource()` / `stats()`<br>② **★ 三态驱动**：本地 / 平台托管 / 客户自有 BYO<br>③ **本地副本双写**：本地缓存副本 + 权威库；**本地副本明确非权威源**（C 类）<br>④ **出网断言**：BYO 模式下写入目标必须在 `guardrail` 出网白名单内，越界拒绝并告警<br>⑤ 集合与分区：按 租户/部门/知识库/文档 分区<br>⑥ 索引管理：维度对齐、索引类型、距离度量<br>⑦ 弱一致增量同步 + 版本标记<br>⑧ 副本容量治理：LRU 淘汰、磁盘水位（发事件给 `janitor`）<br>⑨ 配额执行：集合数 / 向量数上限，80% 预警，超限按策略执行（接 `entitlement`）<br>⑩ **中继同步钩子**：供可选内网中继复制副本<br>⑪ 维度保护：换 Embedding 模型时拒绝混写，提示重建 |
| **数据所有权** | 向量集合元数据（类别 A） |
| **对外服务** | `upsert()` / `query()` / `deleteBySource()` / `collections()` / `sync()` / `evict()` / `mode()` / `health()` |
| **硬依赖** | `dasep-vault`、`dasep-store-sql`（集合元数据） |
| **边界（不做）** | ❌ 不做重排 ❌ 不做权限过滤 ❌ 不做切片 ❌ 不做 Embedding ❌ **不决定写入目的地**（→ `knowledge-ingest`）❌ 不做检索编排（→ `rag-bridge`） |

---

## 5. 模式与开关矩阵

| 插件 | 纯本地单机 | 官方 SaaS | 客户自研管控面 | 备注 |
|---|---|---|---|---|
| `dasep-control-plane` | ✅ 内置本地实现（**权威**） | ✅ 远程实现（**缓存**） | ✅ 客户实现（**缓存**） | 三种模式共用同一 SPI |
| `dasep-remote-client` | ❌ 关 | ✅ 开 | ✅ 开 | 客户自研平台同样用它 |
| `dasep-store-sql` | ✅ **权威数据层** | ✅ **纯缓存层** | ✅ 纯缓存层 | 同一引擎，不同语义（1.4） |
| `dasep-store-vector` | ✅ mode=local | ⭕ mode=platform / **byo** | ⭕ mode=byo | 三态 |
| `dasep-entitlement` | `tier='local'`（配额无限） | ✅ 按订阅 | ✅ 按客户定义 | |
| L0 / L2 / L3 / L4 / L5 / L6 | ✅ | ✅ | ✅ | **完全共享，模式切换不改 Agent 运行时逻辑** |
| 可选内网中继 | ⭕ | ⭕ | ⭕ | 增值能力，默认关，不计入 37 |

> **三模式差异仅三处**：管控面实现、本地关系库语义（权威 vs 缓存）、向量库三态。**业务插件与 Agent 运行时完全一致。**

---

## 6. 依赖与加载顺序总图

> 箭头 `A ← B` 表示 **B 硬依赖 A**。所有可选依赖不画在图上（缺失即降级）。

```
[顶层库 · 非插件]
  dasep-common     类型契约 + 路径（无副作用）
  dasep-storage    存储引擎：IAppDb / IFileCache / IAppConfigStore
  dasep-sdk        管控面协议 SDK（供客户自研管控面）

[L7 持久化]
  dasep-store-sql        ← dasep-storage
  dasep-store-vector     ← dasep-vault, dasep-store-sql

[L1 管控]
  dasep-vault            ← dasep-store-sql, 本机凭据管理器
  dasep-installation     ← dasep-vault, dasep-store-sql
  dasep-control-plane    ← dasep-store-sql（本地实现）/ dasep-remote-client（远程实现）
  dasep-remote-client    ← dasep-vault, dasep-installation（指令经 dasep/remote/command 事件下发给 manager）
  dasep-rbac             ← dasep-control-plane, dasep-store-sql
  dasep-entitlement      ← dasep-control-plane

[L0 底座]
  dasep-manager          ← dasep-store-sql（可选）, dasep-telemetry（软依赖）
  dasep-janitor          ← dasep-storage, dasep-store-sql

[L6 观测]
  dasep-telemetry        ← dasep-store-sql（可选）
  dasep-audit            ← dasep-store-sql, dasep-telemetry（可选）

[L2 资产]
  dasep-skill-registry   ← dasep-rbac, dasep-store-sql
  dasep-skill-guard      ← dasep-rbac, dasep-skill-registry
  dasep-prompt-library   ← dasep-rbac, dasep-asset-hub
  dasep-asset-hub        ← dasep-rbac, dasep-entitlement, dasep-store-sql
  dasep-asset-market     ← dasep-control-plane, dasep-asset-hub

[L3 AI]
  dasep-model-router     ← dasep-vault, dasep-rbac, dasep-entitlement, dasep-telemetry
  dasep-guardrail        ← dasep-control-plane, dasep-rbac
  dasep-doc-pipeline     ← dasep-model-router
  dasep-knowledge-ingest ← dasep-doc-pipeline, dasep-store-vector, dasep-control-plane, dasep-entitlement, dasep-guardrail
  dasep-rag-bridge       ← dasep-store-vector, dasep-rbac, dasep-model-router
  dasep-input-gate      ←（仅 dasep-common，无插件依赖）

[L4 执行]
  dasep-notify           ← dasep-telemetry（可选）, dasep-store-sql
  dasep-approval         ← dasep-notify, dasep-rbac, dasep-store-sql
  dasep-session          ← dasep-rbac, dasep-asset-hub, dasep-rag-bridge, dasep-model-router, dasep-entitlement
  dasep-channel          ← dasep-session, dasep-notify
  dasep-workflow         ← dasep-skill-registry, dasep-connector-core, dasep-approval, dasep-notify

[L5 连接器]
  dasep-connector-core   ← dasep-vault, dasep-rbac, dasep-entitlement, dasep-telemetry, dasep-approval（声明式）
  dasep-connector-generic / dasep-connector-suite / dasep-connector-commerce / dasep-connector-oa / dasep-connector-mail / dasep-connector-wiki / dasep-connector-mcp  ← dasep-connector-core
  dasep-connector-commerce  ← dasep-channel（客服会话入站）
```

**六条无环保证**（对应 2.3 与 2.2）
- `approval` **不依赖** `dasep-connector-oa`：OA 通过 `approval.registerAnswerer()` 注册
- `janitor` **不依赖** `notify`：发 `dasep/cache/pressure` 事件
- `doc-pipeline` **不依赖** `store-vector`：只产出，落库由 `knowledge-ingest` 编排
- `notify` **不被** `telemetry` 依赖：告警统一由事件转发器出
- `remote-client` **不依赖** `manager`（D-2）：远程指令经 `dasep/remote/command` 事件下发
- `store-vector → vault` 是**唯一**跨层例外（D-1），方向向下且不含业务决策，允许
- `control-plane` **不依赖** `dasep-connector-oa`：本地 org 域经 `OrgSourceProvider` 注册式消费（2.5 #14）

**加载顺序不硬性要求**：可选服务一律判空调用，缺失即降级；`dasep/control-plane/ready` 与 `dasep/remote/online` 用于消除挂载顺序依赖。

---

## 7. 部署形态职责

### 7.1 桌面客户端（开源）

| 层 | 职责 |
|---|---|
| **Tauri 外壳** | 窗口、托盘、快捷键、自动更新、内核子进程生命周期。**业务逻辑不迁 Rust** |
| **WebView** | 访问本地回环地址，复用内核 WebUI |
| **本地服务** | 插件 HTTP 端点**全部绑回环地址**，不对外暴露 |
| **凭据存储** | Windows DPAPI / macOS Keychain |
| **数据目录** | 见 8.2 |
| **生产打包** | 侧车携带预编译内核可执行文件 |

### 7.2 SaaS 服务端（闭源）

| 模块 | 职责 | 明确不做 |
|---|---|---|
| **租户与组织** | 租户/部门/用户/角色 CRUD，SSO/LDAP 同步 | — |
| **授权中心** | 资产 × 主体授权、临时授权、安装管理、批量下发 | ❌ 不在服务端执行判定 |
| **资产目录** | Skill/提示词/连接器/角色包元数据与版本 | ❌ 不存业务数据 |
| **模型密钥托管** | 三类 API Key 加密存储与**密文下发** | ❌ **不用密钥调任何业务系统** |
| **服务订阅** | 会员、到期、配额、计费状态 | ❌ 不做客户端配额执行 |
| **审核策略服务** | 四层审核规则存储与下发 | ❌ 不在服务端执行审批 |
| **策略下发** | 降级限流、护栏、审计开关 | ❌ 不在服务端执行降级 |
| **权威向量库** | 切片 + 向量（**仅 mode=platform**），部门隔离，备份归档 | ❌ **不存原始文档**；**mode=byo 下本模块为空** |
| **遥测汇总** | 多实例指标/用量汇总 | ❌ 不存业务内容 |
| **日志与审计** | 操作日志 + 审计日志双通道存储 | ❌ 租户可整体关闭 |
| **市场** | 商品、服务商、订单、佣金、领用、开源项目、静态扫描 | ❌ 不执行业务逻辑 |
| **管控面开放 API** | 1.7 十三域协议（`dasep-sdk`） | ❌ **不做任何数据面中转** |

### 7.3 可选：内网中继（增值能力，默认关）

客户内网多客户端时降低外网带宽。**默认关闭，管理员手动指定，禁止自动选举。**

| 项 | 规则 |
|---|---|
| 转发范围 | **仅向量缓存副本 + 模板资产** |
| 硬禁止 | **原始文档、业务凭证、三类模型 Key 绝对禁止经过中继** |
| 权威性 | 中继**不是**权威数据源；停机时内网节点自动降级到本地 |
| 网络 | 端口仅对内网开放，**禁止外网访问** |
| 审计 | 每次转发留痕（源、目标、资源类型、字节数） |
| 归属 | **独立可选插件**，不计入 37 个核心清单 |

---

## 8. 目录结构与数据目录

### 8.1 仓库目标结构

```
DASEP/
├─ vendor/deepseek-harness/      上游内核（独立仓库，插件宿主）
│
├─ dasep-desktop/                      Tauri 桌面外壳【开源】窗口/托盘/快捷键/更新/子进程管控
│
├─ dasep-common/                 顶层通用库【开源】纯类型契约 + 路径，无副作用
├─ dasep-storage/                顶层通用库【开源】★低层存储引擎（见 3.5）
├─ dasep-sdk/                    顶层通用库【开源】★管控面协议 SDK（客户自研云端用）
│
├─ dasep-plugins/                      ★全部插件【开源】—— 本文档范围
│   ├─ foundation/               底座与本机治理（L0）
│   ├─ control-security/         管控与安全（L1）
│   ├─ asset-authorization/      资产与授权（L2）
│   ├─ ai-capability/            AI 能力（L3）
│   ├─ execution-collaboration/  执行与协同（L4）
│   ├─ connectors/               连接器（L5）
│   ├─ observability/            观测（L6）
│   └─ persistence/              持久化（L7）
│
├─ dasep-saas/                         SaaS 服务端【闭源】api/ + frontend/
├─ marketplace/                  资产市场服务（元数据域 #6；可与 `dasep-saas/` 合并部署或独立部署）
└─ config/  docs/  deploy/  tests/  build/  assets/
```

### 8.2 本地数据目录规范

由 `dasep-common` 统一定义，插件**禁止自行拼路径**。

```
~/.dasep/                       (各平台一致，取用户主目录)
├─ config\    JSON 本机全局配置与本地资产模板        不可随意清空
├─ storage\   SQLite 业务库（缓存 + 私有 + 审计）     关键数据
├─ cache\     可重建缓存（向量副本、embedding、HTTP 响应）  可安全清空
├─ temp\      会话临时文件、文档解析中间产物             每次启动可清
└─ logs\      运行日志，按天 + 按大小轮转
```

**目录与数据类别的对应**（对应 1.4.0）

| 目录 | 承载 | 类别 | 可否清空 |
|---|---|---|---|
| `config/` | 主题、数据目录、端点、本地资产模板 | B | ❌ 否 |
| `storage/` A 类表 | 云端权威数据的本地镜像 | A | ✅ 是（可重建） |
| `storage/` B 类表 | 用户偏好记忆、个人凭证引用、连接器实例 | B | ❌ 否 |
| `storage/` C 类表 | 遥测明细、审批任务、运行状态 | C | ✅ 是 |
| `cache/` | 向量副本、BM25 索引、Embedding 缓存 | C | ✅ 是 |
| `temp/` | 解析中间产物 | C | ✅ 是 |
| `logs/` | 运行日志（按天目录 + 单文件大小上限，见 [log.zh.md](./log.zh.md)） | C | ✅ 是 |
| 用户指定目录 | 原始文档 | D（永不上云） | 由用户管理 |

---

## 9. 架构自检不变量

> 每期结束必须逐条核对。**任何一条不满足，都不允许对外发布对应能力。**

| # | 不变量 | 验证方式 |
|---|---|---|
| **A-1** | **数据面零出网**：除白名单外，客户端无任何指向我方域名的业务流量 | 出网日志扫描 + 抓包核对（1.9.3） |
| **A-2** | **SaaS 模式下本地库可整体清空且能重建** | 清空 A 类 → 重连 → 数据完全恢复（1.4.3 DB-3） |
| **A-3** | **本地模式断网全功能**：不连外网可完成建会话、授权、调连接器、检索、定时向量化 | 断网端到端走查 |
| **A-4** | **每个业务决策只有一个 owner**：授权 / 额度 / 审核 / 护栏 / 配额 / 记忆各只有一个插件说了算 | 检索决策点归属表（2.5） |
| **A-5** | **依赖图无环** | 依赖图静态检查；双向需求必须为事件或注册式（2.3） |
| **A-6** | **插件可独立启停**：任意插件禁用后系统仍能启动，仅能力降级 | 逐个禁用回归 |
| **A-7** | **内容零载荷**：遥测与审计在关闭载荷捕获时不含任何业务内容 | 事件 schema 白名单审计（1.4.4） |
| **A-8** | **零存储可验证**：BYO 模式下出网目的地只有客户 endpoint 与模型 API | 一键自检 + 出网审计断言（1.9.3） |
| **A-9** | **未审核数据不进模型上下文**：审核阻塞点在工具返回进入上下文之前 | 审核期间抓取请求体验证为空 |
| **A-10** | **资产声明权限与实际行为一致**：市场资产声明的 `requiredPermissions` 必须覆盖其真实工具调用 | 静态扫描 + 运行时行为比对（3.4） |
| **A-11** | **所有表已声明类别与权威源** | schema 登记表完整性检查（DB-1） |
| **A-12** | **写类操作强制审核不可被 Skill 关闭** | 构造恶意 Skill 验证（14 ④） |

---

## 10. 能力就绪顺序

> 顺序原则：**先让"能不能用"成立，再让"用得好"成立**。
> 每一期的终点都是一批可验证的不变量（见第 9 章），而不是"功能写完"。

| 期 | 目标 | 涉及插件 | 结束时可验证 |
|---|---|---|---|
| **P0 · 本地可用底座** | 断网状态下系统能跑、能管、能授权 | `store-sql` `store-vector` `control-plane`（本地实现）`installation` `vault` `rbac` `manager` `preference` `janitor` | A-2 A-3 A-4 A-11 |
| **P1 · 知识与检索** | 文档能进、能查、能降级 | `doc-pipeline` `knowledge-ingest` `rag-bridge` `model-router` `guardrail` | A-3 A-7 A-8 |
| **P2 · 资产与授权** | 能装但用不了，安装即受控 | `skill-registry` `skill-guard` `prompt-library` `asset-hub` | A-4 A-10 A-12 |
| **P3 · 连接器生态** | 业务系统真正能被模型调用 | `dasep-connector-core` `dasep-connector-generic` `dasep-connector-suite` `dasep-connector-oa` | A-6 A-9 |
| **P4 · 观测与审计** | 跑得清楚、查得到、赖不掉 | `telemetry` `audit` | A-7 |
| **P5 · SaaS 管控面与市场** | 管理员云端配置，用户云端授权领用 | `remote-client` `entitlement` `asset-market` `dasep-sdk` | A-1 A-2 |
| **P6 · 审核闭环与自动化** | 人工可介入、流程可重复 | `approval` `notify` `channel` `workflow` | A-9 A-12 |
| **P7 · 生态扩展** | 商业化与开放 | `dasep-connector-commerce` `dasep-connector-mail` `dasep-connector-wiki` `dasep-connector-mcp` + 可选内网中继 | 全部 A-1 ~ A-12 |

---

## 附录 · 文档维护规则

1. **本文档只描述目标架构**。任何"已实现 / 未实现"的判断不写进本文，改在 `PLAN.md` 或 issue 里跟踪。
2. **改动插件划分必须先改本文档**，并同步核对四处：2.2 分层表 → 2.6 功能清单总表 → 第 4 章详解 → 第 6 章依赖图。
3. **新增插件必须填满 2.6 的一行**，尤其是「拥有数据」与「绝不做」两栏——写不出来说明边界没想清楚。
4. **发现职责重叠先查 2.5 裁决表**；裁决表解决不了的，说明需要拆插件（按 2.4 四问）。
5. 铁律（0.1 / 1.4.3）的变更需要产品与架构双重确认，不接受"临时例外"。
