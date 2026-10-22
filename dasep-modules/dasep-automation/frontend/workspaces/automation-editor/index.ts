/**
 * 自动化模块「自动化」工作区页面入口。
 * 页面组件（Automation.tsx + 专属 components）随模块归位，壳经此 lazy import。
 * 共享资产现由 dasep-component（组件/样式/icons/hooks）与 dasep-common（日志 getDefaultLogger）提供，见仓库根 dasep-component 包。
 */
import Automation from './Automation'

// ★ 骨架阶段即随工作区产物一起导出模块 RPC 契约（channel/方法常量/hook/类型），
//   供 Automation.tsx 及后续页面对接后端时 import；避免未消费的导出被 rollup 摇树丢出产物。
export * from './services/automation.rpc'

export { Automation }
export default Automation
