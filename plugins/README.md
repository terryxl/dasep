# DASEP插件完整功能说明
>整体目录结构：`plugins/`
> ├─`connectors/`【第三方系统连接器插件集合】
> ├─`store/`【持久化插件组：dasep‑store‑sql / dasep‑store‑vector】
> └─顶层各个内核业务插件（dasep-*）

## 两种部署模式（本地开源免费 / SaaS 增值收费）
DASEP 是基于 DSH 二次开发的桌面版，**核心智能体执行全部在本地运行**；插件层通过启用集合与 `store` 配置切换两套互斥的部署模式：

### 模式一 · 本地开源模式（免费）
- 启用 `dasep-local-manager`（单机版本地管理后端 API），**关闭 `dasep-saas-manager`**
- 用户在 `store` 自行配置数据源：本地 SQLite / 自有云端数据库（mysql 等）；业务数据持久化由 `dasep-store-sql` / `dasep-store-vector` 落盘到用户指定存储
- 完全开源、企业自助部署，无需向我们付费，数据库自维护

### 模式二 · SaaS 增值模式（收费）
- 启用 `dasep-saas-manager`（对接我们云端 SaaS API 的节点侧客户端插件），**关闭 `dasep-local-manager`**（Web 后台由上层 SaaS 控制面提供）
- `store` 配置走我们运营的数据存储，企业用户无需自己维护数据库
- `dasep-saas-manager` 是收费增值服务的核心：节点身份凭证、远程指令下发、遥测与 token 计量上报均经此插件与云端交互
- 本地仍负责智能体执行，仅管控 / 存储 / 运营能力上云

> 两套模式共享同一 cordis 插件内核；模式切换仅由「启用插件集合 + `store` 配置」决定，不改变 Agent 运行时逻辑。

## 📂connectors目录（第三方连接器插件组）
### 1. dasep‑connector‑cms
**作用：CMS内容管理系统连接器**
- 支持主流CMS（JEECMS、WordPress等多厂商适配器）
- 能力：AI生成内容发布、文章查询、栏目素材读取；Agent可以读取资讯、向CMS推送生成稿件
- 职责：厂商鉴权、API调用、报文映射转换、遥测上报；对外暴露cordis服务给AI调用
- 不做：内容业务逻辑，只做协议适配层

### 2. dasep‑connector‑crm
**作用：CRM客户关系管理连接器**
- 适配纷享销客、销售易、腾讯企点等厂商
- 能力：查询客户档案、商机信息；新建客户；AI生成拜访纪要回写CRM；读取跟进记录
- 职责：维护各厂商适配器，http通信、鉴权、字段模型转换、异常封装、遥测

### 3. dasep‑connector‑erp
**作用：ERP企业资源连接器**
- 适配用友、金蝶云星空等ERP厂商
- 能力：查询销售订单、库存、采购申请、单据查询；进销存数据给AI做分析
- 职责：各厂商独立adapter，签名鉴权、报文转换；抛出统一ConnectorError；上报调用遥测

### 4. dasep‑connector‑generic
**作用：通用动态HTTP连接器【无硬编码厂商】**
>重点：**运行时后台UI动态创建连接器实例，无需编译发布**
- 能力：支持http基础调用、bearer/basic/固定header鉴权；配置化请求动作；简单字段映射、枚举转换；每个实例独立开关
- 约束：只适合普通http接口；特殊签名、OAuth自动刷新token、复杂业务转换需要专用connector插件；全部实例共享本插件进程，故障会互相影响
- 配置存储：一期复用全局覆写配置；二期独立存储连接器配置

### 5. dasep‑connector‑lowcode
**作用：低代码平台连接器**
- 适配简道云、宜搭、氚云、YonBuilder等低代码PaaS
- 能力：读取表单数据、提交表单；AI分析表单业务数据；创建表单记录
- 职责：各个低代码平台适配器、鉴权、表单字段映射转换

### 6. dasep‑connector‑mes
**作用：MES制造执行系统连接器**
- 适配鼎捷、用友MES等制造系统
- 能力：查询生产工单进度、质检报告、车间报工数据；AI生成车间简报；生产异常分析
- 面向制造业客户场景

### 7. dasep‑connector‑oa
**作用：OA办公连接器**
- 适配泛微、蓝凌、钉钉/飞书开放API
- 能力：发起审批、查询审批状态；读取组织架构人员；公文摘要解析；消息推送
>注意：钉钉飞书除OA能力，还具备IM消息通道能力

### 8. dasep‑connector‑srm
**作用：SRM供应商管理连接器**
- 适配用友SRM、金蝶SRM、甄云SRM
- 能力：供应商档案查询、询比价数据读取、对账信息获取；AI做供应商数据分析

### 9. dasep‑connector‑ticket
**作用：客服工单系统连接器**
- 适配智齿、网易七鱼、美洽工单系统
- 能力：工单查询、工单摘要、辅助生成客服回复内容；AI辅助客服场景

### 10. dasep‑connector‑wiki
**作用：知识库文档连接器**
- 适配语雀、飞书知识库、钉钉知识库、Confluence
- 能力：拉取文档内容，输出给RAG做私有知识上下文；查询知识库目录文档；作为Agent外部知识源

### 11. dasep‑connector‑wms
**作用：WMS仓储管理连接器**
- 适配用友、鼎捷WMS
- 能力：查询库存、库位信息；出入库单据、盘点数据读取；仓储数据给AI分析

---

# plugins顶层插件（内核插件，不在connectors子文件夹）
### 1. dasep‑approval‑bridge
**审批桥接插件**
>本身不实现审批业务；作为DASEP与外部OA审批之间的一层桥接服务
- 职责：统一封装Agent发起审批、接收审批回调事件；标准化审批入参出参；对接底层oa‑connector；对上层Agent提供统一审批服务接口；接收外部审批回调，转换为DASEP内部事件分发

### 2. dasep‑common
**公共基础库包（工具&类型定义）**
>⚠️这是公共依赖包，不是业务运行插件，各个插件都依赖它
- 存放：通用TS类型定义，IExternalAdapter、ConnectorError异常定义；通用工具函数、遥测工具、动态字段映射引擎类型；常量、通用工具类；无cordis业务入口，供其他插件import引用

### 3. dasep‑event‑forward
**事件转发插件（事件网关）**
- 职责：DASEP内部事件总线对外转发；把系统事件（工具调用事件、审批事件、遥测事件、Agent执行事件）http推送到外部业务系统；支持配置多个事件订阅目标；过滤事件类型；重试推送；事件推送遥测统计；接收外部事件回传到DASEP内部事件总线

### 4. dasep‑local‑manager
**本地实例管理器（单机本地部署业务后端）**
>DASEP私有化单机部署实例的本地业务后端服务；SaaS 节点模式一般不启用
- 职责：提供本地 Web 管理后台 API 接口（连接器配置管理、RAG 管理、会话管理、系统配置管理）；动态通用连接器 CRUD 接口；插件状态管理 API；管理后台业务逻辑
- 持久化：业务数据读写委托 `dasep‑store‑sql` / `dasep‑store‑vector` 完成，**本插件不含 DB 实现**
- 与 `dasep‑manager` 分工：`dasep‑manager` 对外暴露 `dasepFacade` 门面（系统能力入口），`dasep‑local‑manager` 通过 store 插件落地具体业务存储逻辑

### 5. dasep‑manager
**DASEP管控核心插件（原dasep‑manager）**
>系统管控中枢，对应之前的dasepFacade
- 职责：插件生命周期管控、插件启停；全局配置管理；插件状态维护；统一遥测入口；对外暴露dasepFacade服务接口（全局覆写配置读写、插件状态控制、遥测事件上报接口）

### 6. dasep‑saas‑manager
**SaaS 节点管理器（节点侧客户端插件）**
>节点侧插件，不是 SaaS 控制面本身，是 DASEP 工作节点对接上层 SaaS 控制平面客户端插件；单机本地部署建议默认关闭
- 职责：与 SaaS 控制平面建立 WebSocket/HTTP 长连接；接收远程指令（插件启停、配置更新）转发调用 dasepFacade 执行本地动作；上报节点/插件状态、遥测汇总、token 计量数据；维护节点身份凭证 nodeId/nodeSecret、令牌刷新、断线重连退避

### 7. dasep‑model‑proxy
**大模型代理插件**
- 职责：作为DASEP访问LLM的代理层；统一封装对各家大模型服务调用；请求转发；统一鉴权；请求限流；统一异常包装；token用量透传给token‑meter；流式输出封装；支持多模型配置切换；做模型访问隔离，上层Agent不直接对接大模型API

### 8. dasep‑rag‑bridge
**RAG知识库桥接插件**
>DASEP Agent检索增强桥接层，不自己做向量库存储，做桥接适配
- 职责：对外统一RAG检索接口；对接外部向量库，也可调用wiki‑connector拉取文档；把文档交给检索服务；返回检索片段给Agent；RAG调用监控统计；隔离底层向量实现，上层Agent只调用本插件服务

### 9. dasep‑session‑gateway
**会话网关插件**
- 职责：会话管理；会话上下文维护；会话鉴权；会话隔离；会话生命周期；多渠道会话接入（web、IM消息）；会话事件分发；会话状态持久化；Agent实例与会话绑定

### 10. dasep‑telemetry‑monitor
**遥测监控插件**
- 职责：统一收集全系统遥测事件；各个插件（connector、agent）通过dasepFacade上报遥测事件；本插件做遥测聚合；指标统计（调用次数、错误率、耗时）；遥测数据输出，可以落库或者转发外部监控系统；提供监控指标查询接口

### 11. dasep‑token‑meter
**Token用量计量插件**
- 职责：统计大模型输入输出token消耗；接收model‑proxy上报token数据；按会话、用户、Agent维度统计用量；用量查询；简单用量阈值告警；不做计费，只做计量统计

# 持久化插件组（store/）
### dasep‑store‑sql
**SQL 持久化插件**
- 职责：业务关系数据读写（mysql/sqlite）；被 `dasep‑local‑manager`、`dasep‑session‑gateway` 等调用完成持久化
### dasep‑store‑vector
**向量持久化插件**
- 职责：向量数据读写；支撑 `dasep‑rag‑bridge` 检索增强的底层向量存储

---

# 整体分层简要
1. **dasep‑common：基础类型&工具库，所有插件依赖**
2. **dasep‑manager（系统底座/dasepFacade门面+事件总线+插件生命周期）、dasep‑local‑manager、dasep‑saas‑manager（节点侧，单机默认关闭）、session‑gateway：系统管控、会话、后台业务API层**
3. **model‑proxy / rag‑bridge / approval‑bridge：AI能力桥接层**
4. **connectors/*：第三方系统适配层（静态专用连接器 + generic动态连接器）**
5. **telemetry‑monitor、token‑meter、event‑forward：监控计量事件转发基础设施层**
6. **store/*（dasep‑store‑sql、dasep‑store‑vector）：持久化层，被 local‑manager / session‑gateway / rag‑bridge 调用**

如果你需要，我可以画mermaid架构图展示插件之间依赖关系。

---

# 规划中插件（已建骨架，待实现）
> 以下插件骨架已创建（目录 + package.json + cordis.yml + tsconfig + src 占位 + README），代码待实现；命名/结构与现有插件一致。权限(entitlement)与身份(identity)不单列插件，已并入 dasep-manager（见第 5 节）。

## 顶层内核插件（plugins/）
- dasep-knowledge-ingest：本地知识库摄取（扫描/解析/分块/embed）
- dasep-notify：消息触达（审批/告警推送，补齐领导终端审核闭环）
- dasep-guardrail：安全护栏（注入防御/脱敏/合规/越权拦截）
- dasep-automation：自动化/工作流编排
- dasep-channel-gateway：全渠道接入网关
- dasep-audit：审计日志（合规轨迹）
- dasep-analytics：运营分析/BI（用量/成本/ROI）

## 连接器插件（plugins/connectors/）
- dasep-connector-order：三方销售平台订单（抖音/淘宝/京东/拼多多/有赞）
- dasep-connector-cs：智能客服接管/全渠道接待
- dasep-connector-marketplace：连接器市场/目录服务

> 暂缓（可选，未建骨架）：connector-esign 电子签、connector-logistics 物流（与 order 强相关，后置）；prompt/skill 内容库（V2，分配/启停已并入 manager 配置）。


# 重构建议

# DASEP 目标插件架构 · 功能责任清单

## 分层原则

L0 无业务 / L1 管控与安全 / L2 资产与授权 / L3 AI 能力 / L4 业务执行 / L5 系统适配 / L6 观测 / L7 持久化 / L8 部署形态

每个插件统一规范：**定位 · 依赖 · 职责 · 暴露服务 · 明确不做 · 关键配置 · 内核扩展点**

# L0 · 基础库（非插件）

## dasep\-common

**定位**：纯类型契约 \+ 无副作用工具，没有任何 cordis 入口。所有插件的公共依赖。

**职责**

- 公共 TS 类型：连接器模型、模型登记表、遥测事件、存储契约

- 统一门面契约 `IDasepFacade`：getGlobalOverrideConfig / setGlobalOverrideConfig / getPluginControlState / setPluginControlState / acceptTelemetryEvent

- DasepHttpClient：节点 → SaaS 的 HTTP 客户端（超时/重试/token 注入）

- ConnectorError 统一异常语义

- 路径常量（DSH\_HOME、数据目录、缓存目录）

- DSH 宿主服务最小声明（DshSettingsService / DshCredentialService）

**剥离业务**：`IGlobalOverrideConfig / IPluginControlState / IDasepFacade` 属于 manager 业务契约，移出到 `dasep-manager/src/contracts.ts`

**修正**：lifecycle\.ts 的 onStart/onStop 双注册是过渡 hack。统一使用 DSH 的 `ctx.effect() + apply()` 返回 disposer，删除该文件

**不做**：不含任何 service、不注册 hook、不读配置、不做鉴权

# L1 · 管控与安全

## dasep\-node 🆕 节点身份与设备准入

吸收原 dasep\-manager 的节点管控职责

**依赖**：dasep\-vault、dasep\-store\-sql、saas/local\-manager 之一

**职责**

- 节点身份：nodeId（设备唯一 ID，硬件指纹\+安装 UUID）、nodeName、绑定 tenantId

- 首次注册/激活：管理员下发设备授权码 → 节点换取 nodeId/nodeSecret → 交 vault 加密落盘

- 设备准入授权：消费云端下发的 capability 集合 —— documentIngest / ocr / embedding / connectorCall / apiForward / relayRole

- 版本管理：客户端版本号上报、版本不匹配告警、静默升级包下载与校验

- 插件开关下发：接收云端 pluginControlState，转换为本节点插件启停动作

- 心跳与在线态：状态上报、断线退避、节点离线告警

- 能力广播：发 dasep/node\-online、dasep/node\-offline、dasep/node\-capability 事件

**暴露服务**：dasepNode：getId\(\) / getTenantId\(\) / getCapabilities\(\) / isAllowed\(cap\) / heartbeat\(\) / onCapabilityChange\(cb\)

**不做**：不做用户/角色权限（→ dasep\-rbac）、不存业务数据、不做凭证加解密（→ dasep\-vault）

**关键配置**：deviceAuthCode、nodeId、heartbeatIntervalMs、capabilityOverrides、autoUpdate

**内核扩展点**：无

## dasep\-rbac 🆕 四级权限（租户\-部门\-设备\-用户）

从 manager 拆出，对应 STRUCYURE 3\.5 / P1 阶段

**依赖**：dasep\-store\-sql、dasep\-saas\-manager / dasep\-local\-manager

**职责**

- 四级模型：tenant → department → device → user 资源隔离与继承

- 主体管理：用户、角色、部门、设备租户级增删改查、SSO/LDAP 同步

- 客体建模：Skill、连接器实例、提示词包、Agent 角色包、知识库、工具，统一`ResourceRef {type,id,tenantId,deptId}`

- 授权判定：allow/deny 双向，deny 优先；部门默认 → 用户覆盖 → 角色并集

- 可见性裁剪：`filterVisible()` 在资产注入 Agent 前做权限过滤

- 三层前置校验：白名单校验 → 角色权限校验 → 员工状态校验

- 高危能力默认关闭：通用连接器、shell、文件写入、凭证读取默认拒绝

- 离职一键回收：禁用用户并回收其全部资产授权

- 授权变更审计：所有 grant/revoke 接入 dasep\-audit

**暴露服务**：dasepRbac：can\(\) / filterVisible\(\) / grant\(\) / revoke\(\) / revokeUser\(\) / switchPolicy\(\)

**关键配置**：defaultPolicy、fourLevelEnforce、highRiskResources、deptIsolation

**内核扩展点**：agent/pre\-step 裁剪、tools/guard

**不做**：不存凭证、不做审批流、不解释授权语义

## dasep\-vault 🆕 双模凭证保险箱（最高优先）

STRUCYURE 3\.1 / 293 / 348\-349，核心差异化壁垒

**依赖**：dasep\-store\-sql、OS 凭据管理器

**职责**

- 模式 B（个人凭证）：员工自录密钥存入本机 OS 凭据，不上云

- 模式 A（全局凭证）：管理员统一密钥云端加密、本地解密使用

- 优先级：个人凭证优先，无则校验全局凭证权限

- 本地加密：内存解密、调用瞬间注入，不落盘、不进日志

- 连接器凭证统一引用：实例绑定 credentialRef，由 vault 解析

- 云端密文不参与业务调用，仅本地解密使用

- 凭证轮换、吊销、离职清理、泄露应急处置

- 凭证使用审计：仅记录引用 ID，不记录明文

- 全局脱敏扫描：日志/遥测自动打码

**暴露服务**：dasepVault：resolve\(\) / setPersonal\(\) / removePersonal\(\) / hasGlobal\(\) / rotate\(\) / scrub\(\)

**关键配置**：personalStore、masterKeySource、globalCredentialTtl、allowPersonal

**内核扩展点**：ctx\.credentials（大模型 Key 统一托管）

**不做**：不存业务数据、不管理资产权限、不做网络请求

## dasep\-manager（瘦身保留）

剥离：节点身份、RBAC、凭证管理，仅保留中枢调度能力

**依赖**：dasep\-telemetry、dasep\-node

**职责**

- hook\-router：DSH 内核事件映射 DASEP 系统钩子

- 全局覆写配置：功能开关、模型策略、护栏、RAG 参数热更新

- 统一遥测入口：转发事件至 dasep\-telemetry

- 模型下发：拉取管理员 LLM/Embedding/Rerank 配置

- 本地插件启停与状态查询 API

- dasepFacade 全局门面入口

**暴露服务**：dasepFacade、dasepConfig

**必须修复**

- 修复 hook\-router 空 disposer 问题

- 清理废弃内核路径引用

- 统一生命周期为 `ctx.effect() + apply()`

**不做**：不管节点身份、不做 RBAC、不解密凭证、不做资产安装

# L2 · 资产与授权（商业化核心）

## dasep\-asset\-market 🆕 AI 资产市场客户端

对应 STRUCYURE 第五章、P6 阶段

**依赖**：dasep\-saas\-manager、dasep\-rbac、dasep\-skill\-registry、dasep\-prompt\-library、dasep\-connector\-core

**职责**

- 市场客户端：浏览、详情、版本、服务商信息展示

- 四类资产：提示词包 / Skill / 连接器模板 / Agent 角色包

- 免费领用、付费下单（交易全在云端）

- 资产下载、本地落盘、节点分发

- 资产安装/卸载/启用/停用（幂等执行）

- 租户第三方资产开关：一键屏蔽非官方资产

- 资产元数据安全校验、依赖合规校验

- 版本更新、冲突处理、失败回滚

- 资产标签、免责声明透传

- 支持本地二次修改、禁止私自上架

**暴露服务**：dasepAssetMarket：browse\(\) / detail\(\) / install\(\) / uninstall\(\) / enable\(\) / listInstalled\(\) / setThirdPartyPolicy\(\) / checkUpgrade\(\)

**关键配置**：marketBaseUrl、allowThirdPartyAssets、autoInstallOfficial、assetCacheDir

**不做**：不做交易结算、佣金、云端版权存储

## dasep\-skill\-registry 🆕 Skill 注册与审核

PLAN\.md 一期核心

**依赖**：dasep\-rbac、dasep\-audit、dasep\-store\-sql

**职责**

- Skill 上传导入、格式识别、类型归类

- 风险分级：低/中/高，可执行型默认中风险起

- 静态安全扫描：硬编码密钥、高危域名、shell 检测

- 管理员白名单管理

- 版本快照、历史记录、版本对比、一键回滚

- 审核流：提交\-通过\-驳回\-留痕

- RBAC 角色绑定、员工 Skill 开关

- Skill 调用统计、失败率、审批次数统计（V2）

- 审核通过后注册至内核 Skill 体系

**暴露服务**：dasepSkillRegistry：submit\(\) / approve\(\) / reject\(\) / list\(\) / snapshot\(\) / diff\(\) / rollback\(\) / grantToRole\(\) / scanReport\(\)

**关键配置**：scanLevel、requireApproval、highRiskAutoDisable、skillDir

**不做**：不执行 Skill、不落地工具白名单、不绑定知识库

## dasep\-skill\-guard 🆕 Skill 权限护栏

落地内核 `ctx.tools.restrict` 白名单机制

**依赖**：dasep\-rbac、dasep\-audit

**职责**

- 解析 Skill 声明的 allow\_tools，编译为内核工具过滤器

- Agent 作用域内强制工具白名单隔离

- 未声明工具调用拦截 \+ 审计记录

- 写入类工具强制断点确认，不可关闭

- 只读工具支持配置关闭断点

- Skill 源码密钥拦截，强制走 vault 凭证引用

- 第三方 Skill 权限取「声明 ∩ 租户授权」交集

- 子智能体权限继承，禁止逃逸

**暴露服务**：dasepSkillGuard：applyTo\(\) / classify\(\) / isWriteTool\(\)

**关键配置**：forceApprovalOnWrite、denyOnUndeclared、allowSubagentEscape

**内核扩展点**：ctx\.tools\.restrict\(\) / ctx\.tools\.guard\(\) / approval/policy

**不做**：不实现审批 UI、不做注入防御

## dasep\-prompt\-library 🆕 提示词包

**依赖**：dasep\-rbac、dasep\-asset\-market

**职责**

- 行业提示词包版本化管理、成套维护

- 模板变量声明、参数 Schema、动态渲染

- 供 Skill / 会话直接调用、支持命令挂载

- RBAC 授权可见性控制

- 行业标签检索、效果免责声明

**暴露服务**：dasepPrompts：render\(\) / list\(\) / install\(\) / preview\(\)

**不做**：不做向量检索、不存模型密钥

# L3 · AI 能力（内核补齐 \+ 本地算力下沉）

## dasep\-model\-proxy（瘦身重构）

从自建代理改为内核 Provider 适配层

**依赖**：dasep\-vault、dasep\-rbac、dasep\-telemetry

**职责**

- 多基座模型 Provider 注册（DeepSeek/通义/豆包/本地推理）

- 模型密钥统一走 vault \+ ctx\.credentials

- 多维度模型路由：用户/角色/Skill/Agent

- Token 配额预检、超限降级

- Token 用量上报遥测

- Embedding/Rerank 模型全局登记，供上层组件复用

**暴露服务**：dasepModelProxy：registerProviders\(\) / route\(\) / precheckQuota\(\) / getRegistry\(\)

**明确删除**：自建 LLM 转发、流式封装、异常包装（内核已实现）

**关键配置**：llmSettingsNs、llmProviderId、quotaPolicy、fallbackModel

**内核扩展点**：registerConfigurableProviders / agent/request waterfall

## dasep\-rag\-bridge（保留）

补齐内核无检索能力缺口

**依赖**：dasep\-store\-vector、dasep\-connector\-wiki、dasep\-rbac、dasep\-model\-proxy

**职责**

- 统一检索门面：query / retrieve

- 三级检索优先级：本地副本 → 内网中继 → 云端主库

- 租户/部门权限前置过滤，向量数据隔离

- Rerank 重排能力封装

- 溯源信息返回：页码、坐标、来源

- 检索指标监控：命中率、空结果率、耗时

- 结果组装注入 Agent 上下文

**暴露服务**：dasepRag：query\(\) / retrieve\(\) / stats\(\) / setTopK\(\)

**关键配置**：topK、rerankEnabled、tenantIsolation、cacheFirst

**不做**：不解析文档、不切片、不向量化、不直接操作向量库底层

## dasep\-doc\-tool 🆕 本地解析/OCR/切片/Embedding

本地算力下沉核心组件，降低云端成本

**依赖**：dasep\-model\-proxy、dasep\-store\-vector、dasep\-guardrail

**职责**

- 多格式文档解析：PDF/Word/Excel/图片/Markdown/HTML

- 表格、多栏版式还原，合并单元格解析

- 本地 OCR 票据、表单、扫描件结构化提取

- 文本清洗：页眉页脚、断词、编码修复

- 语义切片、保留章节/页码溯源元数据

- 本地 Embedding 生成，原始文档不上云

- 向量\+切片本地双写、增量上报云端

- 临时文件自动清理、敏感文件不留残留

- 作为可调用 Tool 开放给 Agent

**暴露服务**：dasepDocTool：parse\(\) / ocr\(\) / chunk\(\) / embed\(\) / ingest\(\)

**关键配置**：ocrEngine、ocrLang、chunkSize、embedConcurrency、uploadChunksToCloud

**不做**：不管理知识库生命周期、不做检索、不上传原文件

## dasep\-knowledge\-ingest（瘦身重构）

**依赖**：dasep\-doc\-tool、dasep\-store\-vector、dasep\-saas\-manager

**职责**

- 多知识源注册：本地目录/NAS/连接器拉取/手工上传

- 增量扫描、哈希去重、变更/删除处理

- 知识管线编排：扫描→解析→切片→向量化→落库

- 同步状态监控、失败重试

- 文档变更事件通知，刷新 Agent 上下文

- 云端增量同步、删除同步

- 注册为内核知识源 Provider

**暴露服务**：dasepKnowledgeIngest：addSource\(\) / scan\(\) / sync\(\) / status\(\) / removeSource\(\)

**关键配置**：watchEnabled、scanIntervalMs、sourceRoots、batchSize

**明确删除**：自研解析、切片、Embedding 逻辑（全部下沉 doc\-tool）

**不做**：不做检索、不做权限判定

## dasep\-guardrail（极致瘦身）

核心逻辑约20行，依托内核扩展点实现

**依赖**：dasep\-manager

**职责**

- Prompt 注入攻击识别与拦截

- 身份证/手机号/密钥等敏感信息脱敏

- 配合 skill\-guard 二次越权拦截

- 行业合规词表过滤

- 防护策略热更新（全局配置下发）

- 基于 `tools/pre-execute` 与 `ctx.tools.guard` 实现拦截

- 拦截事件统一审计落库

**暴露服务**：dasepGuardrail：guardFactory\(\) / redact\(\) / scan\(\) / updatePolicy\(\)

**关键配置**：enableInjectionDefense、enableRedaction、complianceDict、redactionPolicy

**不做**：不做人工审批、不做权限判定

# L4 · 业务执行编排

## dasep\-workflow（原 dasep\-automation）

**依赖**：dasep\-skill\-registry、dasep\-connector\-core、dasep\-approval\-bridge、dasep\-notify

**职责**

- DAG 业务流程编排、YAML 流程定义

- 多触发源：手动/会话/定时/事件回调

- 步骤类型：Skill调用、连接器调用、条件、循环、子流程、人工审批

- 断点续跑、失败恢复、状态持久化

- 步骤级重试、幂等防重

- 步骤上下文变量传递、数据映射

- 运行态可观测、轨迹追溯

- 联动通知组件推送结果

**暴露服务**：dasepWorkflow：define\(\) / run\(\) / resume\(\) / cancel\(\) / status\(\) / history\(\)

**关键配置**：maxConcurrency、retryPolicy、checkpointEnabled、cronEnabled

**不做**：不接管 Agent 主循环、不做可视化编辑器

## dasep\-approval\-bridge（瘦身桥接层）

**依赖**：dasep\-connector\-oa、dasep\-notify、dasep\-audit

**职责**

- 桥接内核原生 ApprovalService 能力，不重复造轮子

- 多 OA/IM 远程审批人适配，收集审批结果回灌内核

- 审批单标准化结构体定义

- 外部审批回调适配、事件分发

- 审批超时、降级、故障闭环策略

- 审批请求幂等防重

- 全流程审计留痕

- 单次动作临时授权语义封装

**暴露服务**：dasepApprovalBridge：request\(\) / registerAnswerer\(\) / decide\(\) / pending\(\)

**明确删除**：自建工具阻塞、自建审批闸门

**关键配置**：defaultPolicy、timeoutMs、failClosed、autoApproveMaxRisk

**内核扩展点**：approval/request waterfall、ApprovalService

## dasep\-notify（保留）

**依赖**：dasep\-connector\-oa、dasep\-guardrail、dasep\-telemetry

**职责**

- 多通道触达：系统通知、邮件、企业IM

- 系统事件订阅：审批、拦截、失败、离线、资产更新

- 通知模板渲染、变量替换、深度链接

- 触达策略、免打扰、值班升级

- 消息幂等、重试、降级不阻塞主流程

- IM 入站消息反向驱动会话/审批

**暴露服务**：dasepNotify：subscribe\(\) / send\(\) / notify\(\) / bindInbound\(\)

**关键配置**：channels、defaultChannel、quietHours、escalationPolicy

**不做**：不推送未脱敏敏感数据、不做营销消息

# L5 · 系统适配（连接器收敛层）

## dasep\-connector\-core 🆕 连接器公共引擎

所有连接器统一底座，消除重复代码

**依赖**：dasep\-vault、dasep\-telemetry、dasep\-rbac

**职责**

- 统一 HTTP 引擎：超时、重试、退避、连接池

- 多范式鉴权适配器：Bearer/Basic/ApiKey/HMAC 签名

- 统一凭证解析（依赖 vault，不碰明文）

- 限流熔断、并发控制、故障降级（防打垮业务系统）

- 通用字段映射、类型转换、枚举、日期、单位换算

- 厂商报文统一标准化、错误码统一翻译

- 三种分页模式统一迭代器封装

- 调用全链路遥测上报

- 连接器实例注册中心、启停管理

- Action 自动注册为 DSH 可调用工具（解决模型无法调用连接器痛点）

**暴露服务**：dasepConnectorCore：register\(\) / get\(\) / list\(\) / invoke\(\) / test\(\)

**关键配置**：defaultTimeoutMs、maxRetries、rateLimit、circuitBreaker、maskSecretsInLog

**不做**：不实现厂商业务语义、不存储业务数据

## dasep\-connector\-generic（主力保留）

**依赖**：dasep\-connector\-core、dasep\-local\-manager、dasep\-rbac

**职责**

- UI 可视化动态创建 HTTP 连接器，无需编码发布

- 实例独立配置、独立鉴权、独立开关、独立凭证引用

- 接口模板、请求头、参数、Body、映射规则可视化配置

- 连通性测试、样例回放

- 高危权限标记、默认受控授权

- 配置即时生效、自动生成 Agent 工具

- 继承 core 限流熔断，支持实例级覆盖

**约束**：仅适配通用 HTTP；复杂签名/OAuth 需 suite 专用适配器

**不做**：不自动刷新 OAuth、不做复杂签名、不写业务逻辑

## dasep\-connector\-suite 🆕 领域适配器收敛

收敛 8 个老旧硬编码连接器为可商品化模板适配器

**覆盖领域**：crm / erp / mes / wms / srm / lowcode / cms / ticket

**依赖**：dasep\-connector\-core

**职责**

- 厂商产品线 profile 差异化适配（用友/U8/金蝶多版本）

- 声明式适配器：配置\+轻量脚本，无硬编码业务

- 统一错误码、分页、鉴权、重试封装

- 可上架市场、版本化分发

- V1 只读优先，规避写入复杂度

**不做**：不做事务、不做单据写入、不硬编码厂商逻辑

## dasep\-connector\-oa（保留）

**依赖**：dasep\-connector\-core、dasep\-vault

**职责**：OA审批发起、组织架构同步、公文摘要、IM 消息收发、回调事件化

**明确删除**：自建审批状态机（移交 approval\-bridge）

## dasep\-connector\-mail 🆕 邮箱适配

**依赖**：dasep\-connector\-core、dasep\-doc\-tool、dasep\-notify

**职责**：IMAP 收信、SMTP 发信、邮件解析、附件提取、AI 草稿生成、邮件事件驱动

## dasep\-connector\-mcp 🆕 MCP 双向桥接

**依赖**：内核 mcp group、dasep\-vault、dasep\-rbac

**职责**：外部 MCP 工具纳入 DASEP、DASEP 能力对外暴露 MCP、命名空间隔离、权限映射、凭证托管、熔断摘除

**明确删除**：自研 MCP 协议（复用内核）

## dasep\-connector\-wiki（保留）

**依赖**：dasep\-connector\-core、dasep\-knowledge\-ingest

**职责**：多知识库平台适配、增量同步、权限求交、接入知识管线

# L6 · 观测与审计

## dasep\-telemetry 🆕 三合一合并

合并：telemetry\-monitor \+ token\-meter \+ analytics \+ event\-forward

**依赖**：dasep\-store\-sql

**职责**

- 全插件统一事件上报入口

- 调用指标、耗时、错误率、熔断状态统计

- 八维 Token 用量计量（会话/用户/角色/设备等）

- 时间窗口聚合、实时指标计算

- 阈值告警、异常突降突增检测

- 多目标 Exporter：本地库/OTLP/Webhook

- 大盘查询、用量趋势、ROI 视图

**不做**：不做计费结算、不存敏感会话内容

## dasep\-audit（瘦身保留）

只消费事件、只做落库，不自建采集管道

**依赖**：dasep\-telemetry、dasep\-store\-sql、dasep\-guardrail

**职责**

- 消费 DSH 内核会话、工具、审批、Agent 事件

- 消费 DASEP 权限、资产、配置、凭证操作事件

- 本地/云端双模式落库、可关闭云端上报

- 数据脱敏、防篡改链式存储

- 日志归档、过期清理、合规报表、追溯导出

# L7 · 底层持久化

## dasep\-store\-sql（保留）

**职责**：SQL 驱动适配（SQLite/MySQL）、版本迁移、事务连接池、业务域数据表存储、崩溃恢复、WAL 备份

**不做**：不存向量、不接管内核会话存储

## dasep\-store\-vector（保留）

**职责**：向量基础读写、本地/云端双写、租户分区、索引管理、LRU 缓存淘汰、维度校验、中继同步能力

**不做**：不做切片、不做重排、不做权限过滤

# L8 · 部署形态与组网

## dasep\-saas\-manager（保留）

SaaS 云端管控对接层

**职责**：长连接保活、凭证托管、远程指令接收、状态上报、令牌轮换、配置冲突处理

## dasep\-local\-manager（保留）

本地单机管理后台，二选一替代 saas\-manager

**职责**：本地管理 API、连接器/资产/权限/系统配置可视化管理

## dasep\-relay 🆕 内网中继节点

P7 增值内网隔离能力

**职责**：内网向量/资产中继分发、白名单严格限流、流量节省、故障降级、转发审计

**硬约束**：禁止转发原文档、密钥、大模型数据

# 模式互斥矩阵

|插件|本地开源模式|SaaS 增值模式|备注|
|---|---|---|---|
|dasep\-local\-manager|✅ 开启|❌ 关闭|本地独立后台|
|dasep\-saas\-manager|❌ 关闭|✅ 开启|云端管控对接|
|dasep\-relay|⭕ 可选|⭕ 可选|内网增值能力|
|dasep\-store\-sql|SQLite|MySQL|自动适配|
|dasep\-store\-vector|本地副本优先|云端主库优先|存储策略差异化|
|其余 L0\-L7|✅ 通用|✅ 通用|运行时逻辑无差异|

# 依赖与加载顺序（Cordis 规范）

L0 dasep\-common（基础库）

L7 dasep\-store\-sql、dasep\-store\-vector

L1 dasep\-vault

L1 dasep\-rbac

L8 dasep\-saas\-manager / dasep\-local\-manager（二选一）

L1 dasep\-node

L6 dasep\-telemetry

L6 dasep\-audit

L1 dasep\-manager

L3 dasep\-model\-proxy

L3 dasep\-doc\-tool

L3 dasep\-knowledge\-ingest

L3 dasep\-rag\-bridge

L3 dasep\-guardrail

L2 dasep\-skill\-registry

L2 dasep\-skill\-guard

L2 dasep\-prompt\-library

L4 dasep\-notify

L4 dasep\-approval\-bridge

L2 dasep\-asset\-market

L5 dasep\-connector\-core

L5 各业务连接器

L4 dasep\-workflow

L8 dasep\-relay

# 新旧架构变更对照

- **保留**：dasep\-common、dasep\-manager、dasep\-local\-manager、dasep\-saas\-manager、dasep\-audit、dasep\-rag\-bridge、dasep\-notify、store\-sql、store\-vector、connector\-oa、connector\-wiki

- **更名**：dasep\-automation → dasep\-workflow

- **合并重构**：telemetry\-monitor \+ token\-meter \+ analytics \+ event\-forward → dasep\-telemetry

- **瘦身重构**：model\-proxy、knowledge\-ingest、guardrail、approval\-bridge

- **彻底收敛**：8 个独立业务连接器 → connector\-suite 模板包

- **全新新增**：node、rbac、vault、asset\-market、skill\-registry、skill\-guard、prompt\-library、doc\-tool、connector\-core、connector\-mail、connector\-mcp、relay

# 核心落地优先级建议

1. P0：修复现有生命周期、hook 内存泄漏、依赖报错（可运行底座）

2. P1：dasep\-common 类型契约 \+ vault \+ rbac 基础安全底座

3. P2：connector\-core 统一引擎，解决模型无法调用连接器核心问题

4. P3：skill\-registry \+ skill\-guard 资产安全治理

5. P4：doc\-tool 本地算力下沉、RAG 闭环

6. P5：asset\-market 商业化生态底座

> （注：部分内容可能由 AI 生成）
