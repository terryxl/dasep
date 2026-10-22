/**
 * DSH unary RPC 客户端 —— 实现已提升到 dasep-common（`dasep-common/rpc`，通用调用器）。
 *
 * 本文件只做 re-export：页面 / 模块 bundle 统一 `import { createDshRpc } from 'dasep-common/rpc'`
 * （或经根 index）。线格式、401/传输层重试等行为见 common 的实现与注释。
 */
export * from 'dasep-common/rpc'
