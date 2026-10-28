/**
 * dasep-common —— 基础工具、常量、抽象接口类型（契约层）。
 * 定位：尽量零 runtime 依赖。不引入 sqlite/缓存实现，不实例化存储对象。
 * 存储的具体实现位于独立顶层包 `dasep-storage`。
 *
 * 本文件**只做再导出**：所有内部声明都放在各自的子模块里，
 * 根 index.ts 不承载具体实现代码。
 */

// ---------- 核心契约：类型 + 常量 + 路径 + 工具 + 客户端 ----------
export * from './types/index.ts'
export * from './dtos/index.ts'
export * from './constants/index.ts'
export * from './paths/index.ts'
export * from './workspace/index.ts'
export * from './utils/index.ts'
export * from './http/index.ts'
export * from './session/index.ts'

// ---------- 配置体系：契约 + 纯函数（口径见 docs/dasep/config.zh.md）----------
export * from './config/index.ts'

// ---------- 沙箱策略（本机执行纪律）：三档矩阵契约 + 加载器 + 纯判定引擎
//            ★ 目录原名 `permission/`，2026-10-15 改名 —— 它管「这台机器上的 agent 能做什么」
//              （工具分组 / 命令分类 / 保护路径），**不是**「谁有什么权限」
//            （口径见 docs/dasep/permission-model.zh.md；真源 config/permission-matrix.json）----------
export * from './sandbox-policy/index.ts'

// ---------- 权限 + 审批对象模型：云端下发的「当前用户权限对象模型」（资产授权 / 资产目录 /
//            审批策略 / 审核单 / 全域数映树）
//            （口径见 docs/dasep/unified-permission-rbac.zh.md §六）----------
export * from './permission-approval/index.ts'

// ---------- 日志体系：契约 + 纯函数 + ILogger 实现（口径见 docs/dasep/log.zh.md）----------
export * from './log/index.ts'

// ---------- 向量存储配置：意图层常量/类型（口径见 docs/dasep/store-vector.zh.md）---------
export * from './vector/index.ts'

// ---------- 业务敏感数据加解密：纯函数原语（口径见 docs/dasep/crypto.zh.md）----------
export * from './crypto/index.ts'

// ---------- 文档解析/切片契约（口径见 docs/dasep/rag-ingest.zh.md §4/§6）----------
export * from './doc/index.ts'

// ---------- 归档/日志打包上传契约（类型；实现层在 dasep-core）----------
export * from './archive/index.ts'

// ---------- 命令体系：契约 + 注册表 + 内置命令（口径见 docs/dasep/command.zh.md §3）----------
export * from './command/index.ts'

// ---------- WebSocket 生命周期契约（DTO + 状态机 + 接口；实现层在 dasep-core）----------
export * from './websocket/index.ts'

// ---------- 声明式资源视图：数据契约 ResourceSpec + 视图配置 ViewConfig + 合并结果 ResolvedView
//            （纯类型；编译/合并纯函数后续加入，口径见 docs/dasep/schema-form.zh.md）----------
export * from './schema/index.ts'

export * from './ui/index.ts'
export * from './network/index.ts'

// ---------- 功能模块插件契约：前后端一体化清单 / ModuleRegistry / 前端 Bundle ----------
export * from './module/index.ts'

// ---------- 通用 unary RPC 客户端（浏览器安全，任何 channel 通用）----------
export * from './rpc/index.ts'

// ---------- 聊天引用编解码：`#` 表单引用 + `<quote>` 引用块 + 斜杠菜单模型（纯函数，浏览器安全）----------
export * from './chat/index.ts'

// ---------- 自动化领域契约：AutomationInput 类型 + JSON Schema + 校验/归一化 + 翻译 Prompt
//            （几句话 → AutomationInput 转化链路的单一真源；口径见 docs/dasep/automation.zh.md）----------
export * from './automation/index.ts'

// ---------- 知识库领域契约：KnowledgeItem/Group/Space 类型（前后端共用，杜绝重复定义）----------
export * from './knowledge/index.ts'

// ---------- 数字员工/团队领域契约与能力纯函数（契约层，无实现；DAO 在 dasep-storage）----------
export * from './digital-employee/index.ts'

// ---------- IM 通道（微信 / QQ）跨前后端共用契约：通道无关传输契约（无实现）----------
export * from './im/index.ts'

// ---------- 插件安装 spec 归一化（S28）：命令文本 → DSH spec 的纯提取函数（无实现）----------
export * from './plugins/index.ts'
