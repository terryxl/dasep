## dasep‑model‑proxy 大模型代理插件

1. 作为 DASEP 的**大模型业务代理层**，底层复用 DeepSeek‑Harness 模型 Provider 能力完成 LLM 实际调用，不再自行实现各厂商 LLM 原始 API 协议适配；支持两种运行模式：**saas_proxy（SaaS 云端转发）、local_direct（节点直连第三方大模型）**
2. saas_proxy 模式：大模型请求经由我方 SaaS 云端完成转发调用，API 密钥托管于 SaaS 平台；local_direct 模式：仅接收 SaaS 下发模型配置与密钥，推理流量由 DASEP 节点直接访问第三方大模型，不经过我方 SaaS 服务
3. 做业务层面请求路由管控、统一鉴权处理、业务异常包装；流式输出透传，底层流式能力交由 Harness 实现
4. 从大模型返回结果提取原始 token usage 数据，通过内部事件总线抛出`llm_token_usage`事件；**不做用量累加、持久化、告警逻辑，由 dasep‑token‑meter 订阅该事件完成计量业务**；SaaS 环境可由 token‑meter 控制是否上行同步计量数据至 SaaS 平台
5. 支持多套大模型配置管理与动态切换；配置来源分两种：SaaS 下发（SaaS 多租户场景）、本地数据库持久化（单机部署场景）
6. SaaS 多租户场景：saas_proxy 模式在 SaaS 侧实现租户隔离、限流管控；local_direct 模式仅做租户层面配置隔离，推理流量旁路 SaaS 平台
7. local_direct 模式安全处理：密钥仅保留在节点内存，禁止原始密钥输出到日志；单机环境配置由本地后台维护，节点直连大模型服务商

> 配套配置枚举说明
- `proxyMode: saas_proxy` SaaS 云端转发模式
- `proxyMode: local_direct` 节点直连第三方大模型模式

👉**结论：协议适配这一层可以复用 harness 的 provider 插件能力，我们不要再重复手写一套各家 LLM 协议转换；但是业务代理逻辑（转发模式切换、配置管理、计量、租户隔离、异常包装）依然保留在 dasep‑model‑proxy。**


# dasep‑model‑proxy改造设计
>现状：`dasep‑model‑proxy`作为节点侧大模型代理，现在逻辑是统一转发LLM请求。
>业务需求两种模式：
1. **模式1：经由我方云端转发（企业选用我方托管服务）**
请求链路：Agent → dasep‑model‑proxy → 我方SaaS云端代理 → 第三方大模型；由我方SaaS保管API‑Key，做统一调用、用量统计。
2. **模式2：企业自有模型API Key（企业自己采购大模型）**
>**我方云端仅仅做配置存储（保存各家LLM的api key，多企业内部多用户共享这套key配置），实际推理请求【客户端/节点直连第三方大模型，流量不走我方SaaS转发】**
>⚠️关键点：配置存在SaaS，推理流量旁路，不经过我方服务器。

## dasep‑model‑proxy增加模式配置项
在插件配置里面增加一个枚举 `proxyMode`，可选值：
- `saas_proxy`：SaaS云端转发模式（模式1）
- `local_direct`：本地直连第三方大模型（模式2，配置由SaaS下发，流量不走SaaS）

### ✨模式1：proxyMode = saas_proxy（走我方SaaS转发）
链路：
`Agent → dasep‑model‑proxy → SaaS平台代理接口 → 第三方LLM`
1. model‑proxy把LLM请求向上转发给我方SaaS代理接口
2. API Key保存在SaaS云端，节点不持有原始key
3. token计量由SaaS侧完成，同时下行给到节点`dasep‑token‑meter`
4. SaaS做租户隔离、限流

### ✨模式2：proxyMode = local_direct（自有key，直连三方大模型）
>**重要区分：配置下发 vs 请求流量分离**
链路：
1.【配置通道，走SaaS】：`dasep‑saas‑manager`从SaaS平台拉取本租户模型配置信息（模型地址、api‑key、参数；**SaaS只做存储下发，不参与LLM推理流量**）
2.【推理通道，旁路SaaS】：`dasep‑model‑proxy`拿到下发下来的api key，**节点本地直接请求第三方大模型服务商API，流量完全不经过我方SaaS后端**
3. token消耗：节点侧`dasep‑model‑proxy`解析LLM返回报文提取token信息，上报本地`dasep‑token‑meter`；可选择是否把计量数据上行同步给SaaS。
>⚠️安全注意：原始api‑key会下发到DASEP节点内存；节点要做好密钥保护，不要明文落本地日志。SaaS只负责存储分发密钥，**不使用密钥做调用**。

>单机本地部署场景（不接入SaaS）：`proxyMode=local_direct`，模型配置保存在`dasep‑store‑sql`，由本地后台维护api key，节点直连大模型。

## dasep‑model‑proxy插件更新后的完整功能列表
1. 统一封装各家LLM大模型API协议适配，作为DASEP访问大模型代理层
2. **支持两种工作模式：saas_proxy（SaaS云端转发） / local_direct（节点直连三方模型）**
3. 请求转发、统一鉴权、统一异常包装、流式输出封装
4. 收集token消耗信息上报给`dasep‑token‑meter`；SaaS场景可同步计量数据上行至SaaS平台
5. 多模型配置切换；配置来源二选一：SaaS下发（saas模式） / 本地数据库存储（单机模式）
6. SaaS场景：
   - saas_proxy模式：租户隔离、限流逻辑放在SaaS云端；节点透传请求
   - local_direct模式：租户隔离仅做配置层面隔离；实际大模型网络流量不走SaaS服务
7. local_direct模式安全约束：密钥仅下发到节点内存；禁止打印原始api‑key到日志；节点重启后重新拉取配置。

## SaaS平台侧需要做的改动
1. 模型配置管理页面：每个租户模型增加模式选项【SaaS云端转发｜自有Key本地直连】
2. SaaS只做配置存储：当选择`自有Key本地直连`，SaaS**不会使用这个key去调用大模型**；仅通过`dasep‑saas‑manager`把配置下发到DASEP节点。
3. 提示文案给企业客户：
>>【自有API‑Key模式说明】：我方平台仅存储您的大模型密钥并下发到您的DASEP节点；AI推理流量直接由您的节点访问第三方大模型服务商，不经过我方服务器；密钥安全责任由企业自行管理。

## 边界风险说明
1. **安全风险：local_direct模式下api key下发到客户节点内存**
>一旦客户节点环境被入侵，密钥存在泄露风险；文档需要明确告知企业该风险。SaaS端只做存储分发，不承担密钥泄露责任。
2. 网络问题：local_direct模式，DASEP节点网络必须可以访问对应大模型服务商外网地址；网络问题由客户侧自己排查，我方SaaS无法介入。
3. 计量差异：token数量由解析第三方返回报文获取，依赖各家LLM返回token字段；部分模型不返回token，会出现计量不准。

## 补充单机模式行为
>单机部署（不启用dasep‑saas‑manager），固定使用`local_direct`模式；模型配置保存在`dasep‑store‑sql`，由dasep‑local‑manager后台维护api key，节点直连大模型，没有SaaS参与。

如果你需要，我可以整理一份model‑proxy配置yaml样例。