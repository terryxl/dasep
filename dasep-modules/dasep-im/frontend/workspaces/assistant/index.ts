/**
 * 助理工作区页面入口。页面组件（Assistant.tsx）随模块归位，壳经此 lazy import。
 * 骨架阶段即随工作区产物一起导出模块 RPC 契约（channel / 方法常量 / hook / 类型），
 * 供 Assistant.tsx 对接后端时 import。
 */
import Assistant from './Assistant'

export * from './services/im.rpc'

export { Assistant }
export default Assistant
