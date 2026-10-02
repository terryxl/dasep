# PROGRESS —— DASEP 插件实现进度总表

> 功能取自各插件 `README.md` 的「功能清单」；状态基于当前 `src/` 代码盘点与 `CHECKLIST.md` 落地情况。
> 状态：`已完成` = 有实质实现 + 装配/测试 · `实现中` = 部分落地或底层就绪待接线 · `待实现` = 骨架/未落地。

## infrastructure · 公共基础设施（非插件，被各插件 / 宿主依赖）

### dasep-common · 契约层（零第三方依赖）
| 功能 | 状态 |
|---|---|
| WebSocket 生命周期契约：`WsEndpointDto` / `GetWsEndpointDto`（加密 API 取连接信息）+ `WebSocketLifecycleState` 状态机 + `WebSocketLifecycle` 接口（`src/websocket/`） | 已完成 |

### dasep-core · 宿主核心实现层（依赖 dasep-common + ws）
| 功能 | 状态 |
|---|---|
| WebSocket 生命周期实现：端点获取（`WsClientOptions.endpoint` 可注入加密取值函数）→ 建连（`wss`+token）→ 心跳（ping/pong 超时判死）→ 断线指数退避重连 → 状态机派发（`src/ws/WebSocketLifecycle.ts`，基于 ws，`createWsLifecycle` 工厂） | 已完成 |
| 本地 UI ws server（UI 上抛真实传输）：`UIWsServer`（`src/ws/UIWsServer.ts`）——localhost 监听 / 前端 client 接入管理 / `broadcast(dto)` 推送；与云端 WsClient 完全独立（server 端 / 环回 / host 级生命周期随进程启停） | 已完成 |
| UI 上抛桥（发侧）：`UiMessageBus`（`src/ui/UiMessageBus.ts`）——`push` 发进程内 `dasep/ui/message` + `transport` 广播给前端；宿主装配 `ctx.dasepUi` | 已完成 |
| 网络统一检测：`NetworkMonitor`（`src/network/NetworkMonitor.ts`）——OS 网卡 + 云端探测聚合判定 `online/offline`（`probing` 防重入，云端连续失败达阈值才离线）；宿主装配 `ctx.dasepNetwork`；断网闸门经 `DasepHttpClient.networkGuard` 短路云端请求；状态变化上抛 UI（network.offline/online）+ emit `dasep/network/online\|offline` 事件 | 已完成 |
| 运行时错误收口：`ErrorReporter`（`src/error/ErrorReporter.ts`）——logger `onError` 收口 → 分级上抛 UI（限频去重 + 脱敏）+ 落盘缓冲 `~/.dasep/log/error.json`（`FileErrorStore`）→ 满 N 条 / 到期批量上传云端（`DasepLogUploadSdk.uploadErrors`），成功后清空，断网保留 + 联网补发 | 已完成 |
| 进程生命周期管理（后续扩展） | 待实现 |

## foundation · 底座与本机治理（L0）

### dasep-manager
| 功能 | 状态 |
|---|---|
| dasepFacade 门面：全局覆写配置读写 / 插件状态查询启停 / 遥测入口（`src/facade.ts`） | 已完成 |
| 事件总线：承接内核原生事件 → 广播 dasep 事件 | 已完成 |
| hook-router：订阅 DSH 内核事件翻译并扇出 7 个 dasep 钩子（`src/hook-router.ts`） | 已完成 |
| 模型配置：桌面主动拉取三类模型配置经 model-router `refreshModelConfig` 应用 | 已完成 |
| 全局覆写配置：feature flags / 护栏开关 / 限额 / 上报开关 | 已完成 |

### dasep-janitor
| 功能 | 状态 |
|---|---|
| 缓存清理：IFileCache 的 LRU + TTL + 磁盘水位清理 | 待实现 |
| 磁盘水位守护：cache/temp/logs/db 各自上限按优先级淘汰 | 待实现 |
| 临时文件清理：解析中间产物、Embedding 中间态 | 待实现 |
| 过期向量清理：源文件 / 权威库已删的本地副本 | 待实现 |
| 日志轮转：按天切分、按大小压缩、按保留期删 | 待实现 |
| 关系库维护：VACUUM、WAL checkpoint、旧会话清理 | 待实现 |
| 缓存重建：一键清空 A 类缓存并从管控面重建 | 待实现 |
| 用户可见：目录占用看板 + 一键清理 | 待实现 |
| 预警联动：dasep/cache/pressure → notify 触达 | 待实现 |

## control-security · 管控与安全（L1）

### dasep-control-plane
| 功能 | 状态 |
|---|---|
| 定义 IControlPlane SPI，13 域对齐：identity / org / grants / modelKeys / subscription / assetCatalog / market / telemetry / operationLog / auditLog / approvalPolicy / vectorConfig / instances | 实现中 |
| 本地实现（默认）：完全离线、数据落本机 | 实现中 |
| 远程实现：dasep-remote-client 接入官方 SaaS | 实现中 |
| 策略缓存：拉取后缓存，离线用快照标 stale | 实现中 |
| 一致性：策略版本号 + ETag | 实现中 |
| 模式切换：local ⇄ remote 只换实现 | 实现中 |
| 权威源声明：每域 authority local / cloud / customer | 实现中 |
| 离线预算：下发 offlineGraceHours 与缓存有效期 | 实现中 |

### dasep-installation
| 功能 | 状态 |
|---|---|
| 实例身份：instanceId / instanceName / 版本号 | 待实现 |
| 首次激活：租户邀请码 → instanceId + tenantId | 待实现 |
| 心跳与在线态：定期上报、断线指数退避 | 待实现 |
| 版本上报与升级提示 | 待实现 |
| 能力自述：声明已启用插件与已装资产 | 待实现 |
| 实例生命周期：重装 / 迁移 / 注销 / 解绑 | 待实现 |
| 多 Profile：单机多个独立 Profile 隔离 | 待实现 |
| 本机角色：管理员 / 普通用户 / 只读访客 | 待实现 |

### dasep-remote-client
| 功能 | 状态 |
|---|---|
| 长连接（WebSocket / HTTP 轮询）+ 断线指数退避 | 已完成 |
| WebSocket 装配与下行广播：`ws-endpoint-sdk`（加密取端点）→ `createWsLifecycle` 建实例挂 `ctx.dasepWs` → 下行消息解析为 `WsInboundEnvelope` 广播 `dasep/ws/message`（`src/websocket/`，单机跳过判空降级，登出 close） | 已完成 |
| 实例凭证托管：instanceId/secret 交 vault 加密落盘 | 已完成 |
| 接收远程指令 → dasep/remote/command 事件由 facade 消费 | 已完成 |
| 上报：实例/插件状态、遥测汇总、审计日志、Token 计量、版本号 | 已完成 |
| 令牌刷新：访问 + 刷新令牌轮换 | 已完成 |
| 上线广播：dasep/remote/online 让早挂载插件补跑初始化 | 已完成 |
| 冲突策略：云端 vs 本地修改覆盖规则 | 已完成 |
| 安全：传输加密、指令签名校验、重放防护 | 已完成 |

### dasep-rbac
| 功能 | 状态 |
|---|---|
| 主体：租户 → 部门 → 用户，角色正交标签 | 已完成 |
| 客体：统一 AssetRef（含知识库与模型密钥组） | 已完成 |
| 授权判定：allow/deny、deny 优先、部门默认 → 用户覆盖 → 角色并集 | 已完成 |
| 可见性裁剪：filterVisible 注入前裁剪 | 已完成 |
| 三层前置校验：资产白名单 → 角色权限 → 员工开关 | 已完成 |
| 高危默认关闭：generic connector / shell / 文件写 / 凭证读 | 已完成 |
| 模型密钥授权：公司统一 Key 可控、个人 Key 始终可用 | 已完成 |
| 知识库授权：按部门 / 个人授权、前置过滤、部门级向量隔离 | 已完成 |
| 临时授权：expiresAt 到期回收通知 | 已完成 |
| 批量授权：按部门 / 角色批量下发 | 已完成 |
| 离职一键回收：禁用用户 → 回收全部授权 | 已完成 |
| 授权变更审计：dasep/grant/* 交 audit | 已完成 |
| 策略源可切换：本地 / 远程档同一份判定 | 已完成 |

### dasep-vault
| 功能 | 状态 |
|---|---|
| 双模凭证：本地系统凭据管理器 / 云端托管下发 | 待实现 |
| 三类模型 Key 统一托管：LLM / Embedding / Rerank | 待实现 |
| 业务系统凭证：连接器只绑 credentialRef | 待实现 |
| 优先级：个人凭证 > 管理员统一凭证 | 待实现 |
| 本地加密 + 明文仅请求瞬间注入内存，不落盘 / 不进日志 / 不进遥测 | 待实现 |
| 云端密钥不用于代调：只客户端解密使用 | 待实现 |
| 轮换与吊销：强制轮换 / 离职清理 / 泄露应急吊销 | 待实现 |
| 使用审计：只记 credentialRef + connectorId + userId + 时间 | 待实现 |
| 泄露兜底：scrub() 扫描凭证并打码 | 待实现 |
| BYO 向量库凭证：pgvector / Milvus 口令 | 待实现 |

### dasep-entitlement
| 功能 | 状态 |
|---|---|
| 订阅快照：control-plane.subscription() 拉取缓存 + 版本标记 | 待实现 |
| 功能门：按订阅等级裁剪可用插件与资产类目 | 待实现 |
| 配额执行：token/月、并发会话、知识库数、向量总量、连接器实例数 | 待实现 |
| 三个强制点：资产安装前 / 模型调用前 / 知识库摄取前 | 待实现 |
| 降级优先于拒绝：关 rerank → 降小模型 → 关向量库 | 待实现 |
| 本地版无订阅概念：tier local 全无限 | 待实现 |
| 订阅变更即时生效：dasep/entitlement/changed 热更新 | 待实现 |

## asset-authorization · 资产与授权（L2）

### dasep-asset-hub
| 功能 | 状态 |
|---|---|
| 统一资产注册：6 类客体元数据 CRUD | 待实现 |
| AssetHandler SPI：各类型安装 / 卸载 / 校验 / 渲染 | 待实现 |
| Agent 角色包：Skill 集合 + 系统提示词 + 知识库绑定 + 模型配置 | 待实现 |
| 知识库绑定（三层作用域）：会话级 / 用户级 / 资产级 + 自动选库 autoRoute | 待实现 |
| 版本管理：安装 / 升级 / 降级 / 冲突检测 / 失败回滚 | 待实现 |
| 依赖解析：角色包 → Skill + 知识库 + 模型 依赖闭包 | 待实现 |
| 授权对接：canUse 交 rbac | 待实现 |
| 可见性裁剪：会话启动按授权过滤注入 | 待实现 |
| 企业私有资产：visibility private 不上架 | 待实现 |
| 本地资产目录：config/assets/ 支持导入导出 | 待实现 |
| 市场对接：接收 asset-market 安装指令 | 待实现 |

### dasep-asset-market
| 功能 | 状态 |
|---|---|
| 类目：提示词包 / Skill / 连接器模板 / Agent 角色包 / 开源项目 | 待实现 |
| 双轨制：商业轨 / 开源轨 | 待实现 |
| 行业维度：制造 / 商贸 / 金融 / 法律 / 医疗 / 政企 等标签检索 | 待实现 |
| 领用与采购：资产绑定当前租户 | 待实现 |
| 分发落地：下载模板 → 资产目录 → 调 asset-hub 安装 | 待实现 |
| 第三方资产开关：高安全租户只允许官方 + 开源 | 待实现 |
| 元数据校验：声明权限与实际不符拒绝安装 | 待实现 |
| 扫描结论消费：静态扫描在服务端、客户端执行拒绝 / 告警 | 待实现 |
| 版本更新推送与冲突处理 | 待实现 |
| 标签与免责声明透传：官方 / 第三方 / 开源 | 待实现 |
| 企业内二次修改：允许本地改、禁止上架 | 待实现 |
| 无管控面模式：读本地清单手动导入 | 待实现 |

### dasep-skill-registry
| 功能 | 状态 |
|---|---|
| 导入：Web / CLI / 市场；SKILL.md 与 yaml + PTC | 待实现 |
| 格式识别与归类 | 待实现 |
| 风险分级：低 / 中 / 高 | 待实现 |
| 静态扫描：硬编码密钥 / 高危域名 / shell 命令 / 可疑外联 | 待实现 |
| 白名单管理：管理员手动增删 | 待实现 |
| 版本快照：保存 / 对比 / 一键回滚 | 待实现 |
| 审核流：提交 → 通过 / 驳回 → 记录留存 | 待实现 |
| 对接内核：通过后暴露给 Agent | 待实现 |
| 调用统计：次数 / 失败率 / 人工审核次数 | 待实现 |

### dasep-skill-guard
| 功能 | 状态 |
|---|---|
| 声明解析：读 allow_tools 编译为工具过滤器 | 已完成 |
| 白名单落地：在 Agent scope 施加工具限制 | 已完成 |
| 越权拦截：未声明工具拒绝 + 审计 | 已完成 |
| 写入类强制审核：写类工具强制 approve | 已完成 |
| 只读可关：查询类配置化免审 | 已完成 |
| 凭证隔离：疑似密钥源码拦截、走 credentialRef | 已完成 |
| 第三方 Skill 权限取交集：声明 ∩ 租户授权 | 已完成 |
| 子智能体传播：过滤器随 scope 继承 | 已完成 |

### dasep-prompt-library
| 功能 | 状态 |
|---|---|
| 导入 / 管理 / 版本（财务、生产、采购、人事、法务、客服、销售、合同） | 待实现 |
| 变量声明与渲染：{{var}} 模板 + 参数 schema + 校验 | 待实现 |
| 供 Skill / 会话 / 工作流调用、注册斜杠命令 | 待实现 |
| 授权与可见性（接 rbac + asset-hub） | 待实现 |
| 行业标签与检索 | 待实现 |
| 效果依赖模型版本与业务场景的显式标注 | 待实现 |
| 作为 AssetHandler 供 asset-hub 调用 | 待实现 |

## ai-capability · AI 能力（L3）

### dasep-model-router
| 功能 | 状态 |
|---|---|
| 三类模型统一纳管：LLM / Embedding / Rerank，各自 provider 与端点 | 已完成 |
| 双源密钥合并：云端托管 Key + 本地自定义 Key，各带来源标记可切换 | 已完成 |
| 两类 Key 落点：LLM 合入 DSH settings（apiKeyEnv 为标记串）；Embedding/Rerank 不进 DSH；权威副本驻内存 | 已完成 |
| 调用时拦截注入：LLM 调用前按标记串注入内存真 Key，不写回 DSH 凭据存储 | 已完成 |
| 配置同步入口（主动拉取）：桌面重启 / 登录后主动取配置，refreshModelConfig 幂等 | 已完成 |
| 多基座 provider 注册：DeepSeek / 通义 / 豆包 / 本地推理 | 已完成 |
| 模型路由：按用户 / 角色 / Skill / 角色包解析目标模型 | 已完成 |
| 直连三方 API：无流量中转层 | 已完成 |
| 配额预检：Token 配额交 entitlement | 待实现 |
| 用量上报：Token 用量报 telemetry | 已完成 |
| 密钥健康检查：连通性 / 失效提示 / 轮换提醒 | 待实现 |
| 出网纳管：模型 API 端点纳入 guardrail 白名单 | 待实现 |

### dasep-doc-pipeline
| 功能 | 状态 |
|---|---|
| 多格式解析：PDF / Word / Excel / PPT / 图片 / Markdown / HTML / TXT | 已完成 |
| 版式与表格还原：表格结构 / 合并单元格 / 多栏排版 / 页眉页脚剔除 | 已完成 |
| 本地 OCR：票据 / 表单 / 扫描件 / 合同 → 结构化字段提取 | 待实现 |
| 语义清洗：断词连字符 / 编码修复 / 页码噪声 | 已完成 |
| 文本切片：按语义边界分块、保留溯源元数据 | 已完成 |
| 本地 Embedding：本机算力生成向量，原始文档永不上传 | 实现中 |
| 全文 / BM25 索引：与向量同源产出 | 已完成 |
| 输出契约：切片 + 向量 + 全文索引 + 溯源元数据 四件套 | 已完成 |
| 临时文件治理：中间产物落 temp/ 用后即清 | 待实现 |
| 作为工具暴露：Agent 直调仅暴露提取类子能力 | 待实现 |

### dasep-knowledge-ingest
| 功能 | 状态 |
|---|---|
| 知识源注册：本地目录 / NAS / 单文件 / 连接器远程知识源 | 已完成 |
| 目录扫描：递归、扩展名黑白名单、大小数量上限 | 已完成 |
| 定时向量化：可配周期、增量扫描（mtime + size + 内容哈希） | 已完成 |
| 管线编排：扫描 → 解析 / 切片 / Embedding → 统一落库 | 已完成 |
| 写入目标断言：按三态决定写入目的地，越界拒绝告警 | 实现中 |
| 上传边界：只上传切片与向量，绝不上传原始文件 | 已完成 |
| 删除与归档：源删除 → 副本清理、软删除保留 | 待实现 |
| 同步状态：文档数 / 失败数 / 上次同步 / 失败原因 | 已完成 |
| 变更事件：dasep/knowledge/indexed / stale | 待实现 |
| 多知识库隔离：按知识库 × 部门分区 | 待实现 |
| 配额预警：80% 触发 quota-warning | 待实现 |
| 重建支持：切换三态或换 Embedding 模型一键重建 | 待实现 |

### dasep-rag-bridge
| 功能 | 状态 |
|---|---|
| 统一检索接口：query() / retrieve()，上层只依赖本插件 | 已完成 |
| 三级检索顺序：本机缓存 → 内网中继 → 权威向量库，弱一致降级 | 实现中 |
| 权限前置过滤：租户-部门-用户 + 知识库归属 | 已完成 |
| Rerank：调 Rerank 模型 Top-N 精排 | 已完成 |
| 溯源返回：引用片段 + 原文定位 + 来源标识 | 已完成 |
| 调用监控：耗时 / 命中率 / 空结果率 / Top-K 分布 | 待实现 |
| 降级链执行：L0→L3 严格降级、显式标注上报 | 已完成 |
| 限流：单用户 QPS、排队超时转降级 | 待实现 |
| 上下文组装：检索结果交 session 注入 | 待实现 |

### dasep-input-gate
| 功能 | 状态 |
|---|---|
| 上下文插入·偏好注入：把 ~/.dasep/storage/PREFERENCE.md 偏好加进每次大模型调用系统提示词（systemPrompt.section） | 已完成 |
| 上下文插入·注入点：DSH ctx.systemPrompt.section() 注册段，每次 step 前组装并入，空段自动消失 | 已完成 |
| 配置（app.json preference 节点）：enabled 启动级总开关 / injectPrompt / promptOrder / maxChars | 已完成 |
| 命令拦截/分发：消费 ctx.dasepCommands 识别 / @ # → 分发执行 → 按 mode 决定是否触发模型（action 纯配置不触发；intercept 插入并执行大模型） | 已完成 |
| 命令拦截结果 UI 上抛（发侧）：action 命令短路上抛 `ctx.dasepUi.push`（kind=`command.<name>`、channel=chat） | 已完成 |

### dasep-guardrail
| 功能 | 状态 |
|---|---|
| 提示注入防御（输入侧） | 待实现 |
| 敏感信息脱敏（入参 + 出参）：身份证 / 手机号 / 银行卡 / 密码 / 密钥 / 合同金额 | 待实现 |
| 越权预检：配合 skill-guard 判定直接拦 / 转审核 / 放行 | 待实现 |
| 合规词表过滤 | 待实现 |
| 出网管控：出站目的地白名单 | 待实现 |
| 零存储断言：出网审计 + 一键自检 | 待实现 |
| 策略热更新：来自管控面、本地缓存 | 待实现 |
| 拦截审计：所有拦截交 audit | 待实现 |
| 落地：工具守卫 + 工具执行前置检查 | 待实现 |

## execution-collaboration · 执行与协同（L4）

### dasep-session
| 功能 | 状态 |
|---|---|
| 会话生命周期：创建 / 恢复 / 结束 / fork / 标题生成 | 待实现 |
| 上下文管理：窗口裁剪 / 压缩 / 挂载用户记忆 | 待实现 |
| 会话隔离：按用户 / 部门 / 租户互不可见 | 待实现 |
| 三层前置校验：rbac 白名单 + 角色权限 + 员工开关 | 待实现 |
| 资产注入：按授权组装系统提示词 | 待实现 |
| 配额前置：新会话前调 entitlement | 待实现 |
| Agent 绑定：会话 → Agent 实例 / 模型 / Skill 集合 | 待实现 |
| 会话持久化：委托内核、不存云端 | 待实现 |
| 记忆与提示注入：系统提示组装阶段落地 | 待实现 |

### dasep-channel
| 功能 | 状态 |
|---|---|
| 入站通道：Web UI / 企微 / 钉钉 / 飞书 / 邮件 / 开放 API / Webhook | 待实现 |
| 统一入站协议：渠道消息 → dasep/channel/inbound → session 建会话 | 待实现 |
| 出站推送：回复推回原渠道 | 待实现 |
| 渠道身份映射：渠道用户 ↔ DASEP 用户 | 待实现 |
| 附件落地：渠道附件 → doc-pipeline | 待实现 |
| 卡片交互回调：IM 卡片按钮 → 审核 / 确认 | 待实现 |
| 限流与去重：按渠道 QPS + 消息去重 | 待实现 |

### dasep-approval
| 功能 | 状态 |
|---|---|
| 内核桥接：审核阻塞在工具调用链，未审核不进模型上下文 | 待实现 |
| 策略引擎：加载四层规则判定 pass / approve / redact / limit / block | 待实现 |
| 内部审核收件箱：待审列表 / 详情 / 批量处理 / 转交 / 加签 | 待实现 |
| 注册式回答器：registerAnswerer 多通道注册 | 待实现 |
| 外部 OA 桥接：泛微 / 蓝凌发起审批 + 回调 + 状态查询 | 待实现 |
| 审核单标准化：业务类型 / 单据 / 金额 / 风险 / 附件 / 差异 | 待实现 |
| 数据边界：redact 先脱敏、明文不落盘 | 待实现 |
| 超时与升级：onTimeout reject + 升级上级 | 待实现 |
| 幂等：不重复推送 / 计票 | 待实现 |
| 审核人鉴权：持授权才可审、越权拒绝审计 | 待实现 |
| 留痕：全过程进 audit | 待实现 |
| **下行接收 + UI 上抛（发侧）**：订阅 `approval.pending`（待审数据→inbox）/ `approval.result`（审批结果→notification）ws 下行，收到 `ctx.dasepUi.push` 上抛 + 记日志（`src/sections/ws-inbound.ts`） | 已完成 |

### dasep-notify
| 功能 | 状态 |
|---|---|
| 多通道触达：站内 / 邮件 / 企微 / 钉钉 / 飞书 | 待实现 |
| 事件订阅：审核待办 / 护栏拦截 / 任务失败 / 配额超限 / 实例离线 / 资产更新 / 知识库同步失败 / 磁盘水位 / 向量配额 / 检索降级 / 工作流完成 | 待实现 |
| 模板渲染：事件 → 文案 + 变量 + 深链 | 待实现 |
| 触达策略：按事件 / 级别路由、免打扰、值班升级 | 待实现 |
| 可靠性：幂等键 / 重试 / 失败降级 | 待实现 |
| **下行接收 + UI 上抛（发侧）**：订阅 `notify.platform`（平台通知→notification）+ `dasep/notify/message`（未知 type 兜底→system）ws 下行，收到 `ctx.dasepUi.push` 上抛 + 记日志（`src/sections/ws-inbound.ts`） | 已完成 |

### dasep-workflow
| 功能 | 状态 |
|---|---|
| DAG 编排：多步骤业务流程定义（YAML / 表单） | 待实现 |
| 触发源：手动 / 会话内 / 定时 / 事件 | 待实现 |
| 步骤类型：Skill / 连接器 / 条件 / 循环 / 子流程 / 人工节点 / 等待审核 | 待实现 |
| 断点续跑：失败 / 重启后从检查点恢复 | 待实现 |
| 重试与幂等：步骤级重试、幂等键 | 待实现 |
| 上下文传递：步骤间变量绑定与数据映射 | 待实现 |
| 运行态可观测：当前步骤 / 耗时 / 失败原因 / 轨迹 | 待实现 |
| 通知：节点级成功 / 失败发事件给 notify | 待实现 |

## connectors · 连接器（L5）

### dasep-connector-core
| 功能 | 状态 |
|---|---|
| 统一 HTTP 引擎：封装 / 超时 / 重试 / 指数退避 / 连接池 | 待实现 |
| 鉴权适配器：bearer / basic / apiKey / query token / 自定义签名 | 待实现 |
| 凭证获取：统一走 vault | 待实现 |
| 限流熔断：QPS / 并发 / 失败率熔断 / 半开探测 | 待实现 |
| 字段映射引擎：路径映射 / 枚举 / 类型 / 日期 / 单位换算 | 待实现 |
| 报文转换：厂商响应 → 统一模型、错误码统一 | 待实现 |
| 分页抽象：offset / cursor / page 迭代器 | 待实现 |
| 遥测上报：每次调用报 telemetry | 待实现 |
| 实例注册中心：连接器实例注册 / 查询 / 启停 | 待实现 |
| action → Tool 桥接：每个 action 注册为 Agent 工具 | 待实现 |
| 审核声明：action 声明 requiredPermissions 交 approval | 待实现 |

### dasep-connector-generic
| 功能 | 状态 |
|---|---|
| UI 动态创建实例：endpoint / 鉴权 / action 列表 / 字段映射 / 枚举转换 | 待实现 |
| 每实例独立开关 + 独立 credentialRef | 待实现 |
| 实例配置存储：一期全局覆写、二期独立存储 | 待实现 |
| 连接器测试：连通性 + 样例请求回放 | 待实现 |
| 高危标注：默认不对普通用户开放，仅管理员授权 | 待实现 |
| action → tool 自动生成：实例配置即时生效 | 待实现 |
| 限流继承：实例级覆盖 core 默认 | 待实现 |
| 进程隔离选项：默认共享进程，可独立进程 | 待实现 |

### dasep-connector-suite
| 功能 | 状态 |
|---|---|
| 领域套件：crm / erp / mes / wms / srm / lowcode / cms / ticket | 待实现 |
| adapter 形态：配置 + 少量转换脚本 | 待实现 |
| 厂商 profile：用友 U8 / U9 / BIP、金蝶云星空 / 星辰 | 待实现 |
| 预置 adapter：yonyou-BIP / U8、kingdee-云星空 / 星辰 | 待实现 |
| 开源化：adapter 作为 open-source 市场商品 | 待实现 |
| 只读优先（MVP）：仅封装查询类 | 待实现 |
| 写入类后置（V3）且默认强制审核 | 待实现 |

### dasep-connector-commerce
| 功能 | 状态 |
|---|---|
| 三方销售平台：抖音小店 / 淘宝 / 京东 / 拼多多 / 有赞 —— 订单同步 / 退换货 / 对账 | 待实现 |
| 平台 Webhook / 轮询：增量拉取 + 平台回调 | 待实现 |
| 智能客服接管：AI 辅助接待、人工一键接管 | 待实现 |
| 工单联动：接待 → 工单 | 待实现 |
| 全渠道会话：并入 channel 统一入站 | 待实现 |
| 订单 / 客户数据导出默认需审核 | 待实现 |

### dasep-connector-oa
| 功能 | 状态 |
|---|---|
| OA 审批：泛微 / 蓝凌 —— 发起审批、查询状态 | 待实现 |
| 组织架构：部门 / 人员 / 岗位查询（OrgSourceProvider） | 待实现 |
| 公文摘要：正文抽取 + 摘要 | 待实现 |
| IM 通道：企微 / 钉钉 / 飞书 —— 发消息 / 收消息 / 卡片回调 | 待实现 |
| 注册式回答器：向 approval 注册 IM 回审核结论 | 待实现 |
| 入站事件化：IM / webhook → channel 统一收口 | 待实现 |
| webhook 回调接收：平台回调入站、签名校验 | 待实现 |

### dasep-connector-mail
| 功能 | 状态 |
|---|---|
| IMAP 收信：多文件夹 / 增量拉取 / 过滤规则 | 待实现 |
| SMTP 发信：发信 / 回复 / 转发 / 抄送 / 草稿 | 待实现 |
| 邮件解析：MIME 多部分 / 正文净化 / 编码处理 / 附件提取 | 待实现 |
| 附件落地：PDF / 图片 → doc-pipeline | 待实现 |
| 鉴权：密码 / OAuth2（Exchange / QQ 企业邮 / 163 / Gmail） | 待实现 |
| 事件化：新邮件 → channel 统一收口 | 待实现 |
| 业务联动：AI 生成回复草稿 → 审核确认后发出 | 待实现 |

### dasep-connector-wiki
| 功能 | 状态 |
|---|---|
| 平台适配：语雀 / 飞书知识库 / 钉钉知识库 / Confluence | 待实现 |
| 只实现 SourceProvider 契约：列举 / 目录 / 取回 / 增量游标 | 待实现 |
| 接入管线：交给 knowledge-ingest 统一扫描向量化 | 待实现 |
| 权限求交：源站权限 ∩ DASEP 权限防越权 | 待实现 |
| 多租户空间映射 | 待实现 |

### dasep-connector-mcp
| 功能 | 状态 |
|---|---|
| 入站：外部 MCP Server 工具聚合进 DASEP | 待实现 |
| 出站：DASEP 连接器实例 / action 导出为 MCP Server | 待实现 |
| 传输：stdio / SSE / Streamable HTTP | 待实现 |
| 工具名空间隔离：connectorId.action 前缀 | 待实现 |
| 权限映射：MCP 工具 → AssetRef 纳入 rbac + Skill allow_tools | 待实现 |
| 凭证走 vault、不进配置 | 待实现 |
| 健康检查与熔断：不可用时工具自动摘除 | 待实现 |

## observability · 观测（L6）

### dasep-telemetry
| 功能 | 状态 |
|---|---|
| 统一事件入口 emit()：所有插件统一上报口 | 已完成 |
| 全链路追踪（Trace）：会话为根 span、逐轮展开聚合耗时 / 模型 / Token / 工具 / 错误 | 已完成 |
| 内容零载荷（硬约束）：只含元数据、绝不含 prompt / 入参 / 切片内容 | 已完成 |
| 统一指标：调用次数 / 错误率 / 错误码 / 耗时分位 / 队列深度 / 连接器健康 / 检索命中 | 已完成 |
| Token 计量：按 会话/用户/角色/部门/实例/Agent/Skill/模型 八维统计 | 已完成 |
| 聚合与时间窗口：分钟 / 小时 / 天 + 实时窗口 | 已完成 |
| 阈值告警：用量 / 配额 / 错误率突增 / 离线 / 熔断 / 磁盘 / 向量配额 | 待实现 |
| Exporter 机制：local-db / otlp / http-webhook | 实现中 |
| 查询与看板数据接口：用量 / 成本趋势 / ROI | 待实现 |
| 事件类型注册表：统一命名与 schema | 待实现 |

### dasep-audit
| 功能 | 状态 |
|---|---|
| 通道 A · 操作日志（配置变更视角）：授权 / 模型 / 插件 / 资产 / 连接器 / 策略 → operation_log | 待实现 |
| 通道 B · 审计日志（数据访问视角）：谁通过 Skill/连接器读写 / 批 / 导出 → audit_log | 待实现 |
| 消费内核会话事件：工具调用 / 审核 / 沙箱 / Agent 生命周期 / LLM 重试 | 待实现 |
| 消费 dasep 事件：grant / asset / egress / 凭证使用 | 待实现 |
| 工具载荷捕获：captureToolPayload 脱敏后落库 | 待实现 |
| 落点：本地 db、SaaS 模式同步上报 | 待实现 |
| 双模式：租户可关云端上报、本地保留期更长 | 待实现 |
| 保留策略 + 归档冷存：按天 / 按月分区 | 待实现 |
| 查询与导出：界面查询 + 批量导出 | 待实现 |
| 合规报表：高危专项 / 离职追溯 | 待实现 |
| 完整性：append-only + hash chain | 待实现 |

## persistence · 持久化（L7）

### dasep-store-sql
| 功能 | 状态 |
|---|---|
| 业务域表（本插件拥有）：user_preference / installation / grant / asset / skill / connector_instance / vault_secret / telemetry_event / audit_log / approval_task / workflow_run 等 | 实现中 |
| Schema 迁移：版本号 / 向前迁移 / 失败回滚 | 实现中 |
| 事务与连接池：批量写审计 / 遥测事务边界 | 实现中 |
| 域仓储 API：按域暴露增删改查 | 实现中 |
| 引擎注入：启动实例化 IAppDb / IAppConfigStore / IFileCache | 实现中 |
| 崩溃恢复：WAL 模式、备份策略 | 实现中 |
| 表元数据登记：每表声明 A/B/C/D 类别与权威源 | 实现中 |

### dasep-store-vector
| 功能 | 状态 |
|---|---|
| 向量读写 primitive：upsert / query / deleteBySource / stats | 实现中 |
| 三态驱动：本地 / 平台托管 / 客户自有 BYO | 实现中 |
| 本地副本双写：缓存副本 + 权威库、副本非权威 | 实现中 |
| 出网断言：BYO 写入目标必须在 guardrail 白名单内 | 实现中 |
| 集合与分区：按租户 / 部门 / 知识库 / 文档分区 | 实现中 |
| 索引管理：维度对齐 / 索引类型 / 距离度量 | 实现中 |
| 弱一致增量同步 + 版本标记 | 实现中 |
| 副本容量治理：LRU 淘汰、磁盘水位 | 待实现 |
| 配额执行：集合 / 向量数上限、80% 预警 | 待实现 |
| 中继同步钩子：内网中继复制副本 | 待实现 |
| 维度保护：换 Embedding 模型拒绝混写 | 实现中 |

---

## 汇总

| 状态 | 数量 | 插件 |
|---|---|---|
| 已完成 | 11 | manager、preference、input-gate、model-router、doc-pipeline、knowledge-ingest、rag-bridge、rbac、remote-client、skill-guard、telemetry |
| 实现中 | 3 | control-plane、store-sql、store-vector |
| 待实现 | 23 | janitor、installation、vault、entitlement、asset-hub、asset-market、skill-registry、prompt-library、session、channel、approval、notify、workflow、connector-core、connector-generic、connector-suite、connector-commerce、connector-oa、connector-mail、connector-wiki、connector-mcp、guardrail、audit |

---

## 未实现的服务 / 产品面与架构能力（追加）

> 以下来自 `dasep-saas`（云端微服务）、`dasep-desktop`（桌面壳）与 `docs/dasep/architecture.zh.md`（客户业务能力）。
> 每条一项、不拆细功能，状态随开发推进更新。

### dasep-saas · 云端微服务与共享库
| 服务 | 状态 |
|---|---|
| dasep-connector-hub：三方业务系统上下行通道（定时拉取、长连接推送、审批上行） | 待实现 |
| dasep-desktop-api：桌面客户端接口（登录 / 模型配置 / 授权 / 遥测 / 知识库管理） | 待实现 |
| dasep-console-api：SaaS 管理后台（若依）扩展接口（OpenAPI 契约对接） | 待实现 |
| dasep-saas-common：三服务共享库（DTO / 领域类型 / 通用工具） | 待实现 |
| saas（若依）：SaaS 前端（ruoyi-vue）与后端管理台 | 待实现 |

### dasep-desktop · 桌面壳
| 服务 | 状态 |
|---|---|
| dasep-desktop：Tauri 客户安装版壳层与 UI | 待实现 |

### 架构客户业务能力（architecture.zh.md）
| 能力 | 状态 |
|---|---|
| 企业知识库：文档 / Wiki 扫描做 RAG、知识变更感知、本地私有 | 已完成 |
| 个人偏好：本地记住用户、偏好 / 记忆注入提示词 | 已完成 |
| 遥测与计量：会话链路观测、用量成本看板、配额降级 | 已完成 |
| 资源授权（prompt / Skill）：6 类资产统一管理与授权、未授权即拦截 | 已完成 |
| 连接器生态：8 大领域配置化连接适配、多厂商模板、写入审核 | 待实现 |
| 资产市场：技能 / 提示词 / 模板发现领用、商业 + 开源双轨 | 待实现 |
| 安全护栏：内容闸门、敏感脱敏、出网白名单、零存储断言 | 待实现 |
| 操作审计：append-only 不可篡改、双通道留痕、合规报表 | 待实现 |
| 工作流编排：DAG 多步编排、断点续跑、多触发源 | 待实现 |
| 消息通知：多渠道统一触达、事件模板化、免打扰升级 | 待实现 |
| 多系统审批待办聚合：OA / ERP / CRM / 钉钉 / 企微统一待办 | 待实现 |
| 跨系统交叉风控核验：跨系统比对、红黄绿风险标签 | 待实现 |
| 审批历史知识库：审批人自然语言问答 | 待实现 |
| 审批时效治理与分级催办：统一 SLA 看板、逾期分级催办 | 待实现 |
| 相似单据同类比对：历史同类横向比价 | 待实现 |
| 统一附件解析引擎（OCR + 文档 AI）：附件统一解析、发票比对 | 待实现 |
| AI 单据预审：核心摘要 + 风险红黄预警 | 待实现 |
| 审批意见助手：AI 生成审批意见草稿（不自动提交） | 待实现 |
| 个人审批档案：跨系统历史归档、多维检索、一键导出 | 待实现 |
| 审批路由异常预警：非预期流转 / 越权 / 反复驳回预警 | 待实现 |
| 运营智能解读（AI 分析报表）：数字转分析观点 | 待实现 |
| 内控风险巡检（定时扫描）：定时识别可疑线索出报告 | 待实现 |
| 流程治理分析：跨系统流程挖掘、瓶颈优化建议 | 待实现 |
| 项目知识沉淀：项目摘要 / 复盘提取、问答式历史 | 待实现 |
| 邮件与会议纪要智能处理：纪要自动生成、待办推 OA、邮件摘要 | 待实现 |
| 业务单据实时问答：自然语言查实时业务数据 | 待实现 |
| 业务申请辅助填报：自然语言预填表单草稿 | 待实现 |
| 合同全链路助手：起草 / 评审 / 归档检索 | 待实现 |
