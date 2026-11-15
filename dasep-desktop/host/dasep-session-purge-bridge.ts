/**
 * dasep-session-purge-bridge —— 宿主「会话落盘清理」桥的**进程内**中转（2026-11-14）。
 *
 * ## 为什么需要一层中转
 * 数字员工模块后端（`dasep-modules/dasep-employee/backend`）删员工/群/任务时，必须把该实体
 * 名下的 DSH 会话真删（jsonl / 投影缓存 / meta / 墓碑）。真正能干这事的只有
 * `dasep-session-delete` 插件（它 inject 了 `workspaceRegistry` 与 `sessionProjectionCache`）。
 *
 * 两条传递路径：
 *  1. cordis 服务（`ctx.provide('dasepSessionPurge')`）——语义正确，但服务可见性依赖
 *     两个插件的装配作用域关系（兄弟 fork 之间不一定看得见）；
 *  2. **本文件（模块级单例）**——两个 host 插件由 DSH 以 `file://` 直载，同一路径 = 同一
 *     ESM 实例，`import` 到的就是同一个模块对象，**与时序和作用域完全无关**。
 *
 * 所以以 ② 为主通道、① 仅作补充（供未来其他 cordis 消费者用）。fail-open：还没注册时
 * `getSessionPurge()` 返回 undefined，调用方记日志降级（只删业务行），不影响业务删除本身。
 *
 * ## 与 dasep-session-delete 的关系
 * 注册（`registerSessionPurge`）在该插件 apply 的 sync 段完成，先于任何一次删除请求；
 * 注销（`clearSessionPurge`）挂它的 `ctx.effect` 清理，插件卸载即失效，避免留下悬空引用。
 */
import type { DasepSessionPurgePort } from '@dasep-ai/core'

let impl: DasepSessionPurgePort | undefined = undefined

/** 注册实现（`dasep-session-delete` apply 时调一次；重复注册以最后一次为准）。 */
export function registerSessionPurge(port: DasepSessionPurgePort): void {
  impl = port
}

/** 注销（插件卸载时调；只清自己注册的那一份，避免误清后来者）。 */
export function clearSessionPurge(port: DasepSessionPurgePort): void {
  if (impl === port) impl = undefined
}

/** 取当前实现（未注册 → undefined）。调用方每次调用时现取，不要缓存。 */
export function getSessionPurge(): DasepSessionPurgePort | undefined {
  return impl
}
