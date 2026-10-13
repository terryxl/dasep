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
export * from './utils/index.ts'
export * from './http/index.ts'
export * from './session/index.ts'

// ---------- 配置体系：契约 + 纯函数（口径见 docs/dasep/config.zh.md）----------
export * from './config/index.ts'

// ---------- 权限体系：三档矩阵契约 + 加载器 + 纯判定引擎
//            （口径见 docs/dasep/permission-model.zh.md；真源 config/permission-matrix.json）----------
export * from './permission/index.ts'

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
