/**
 * 数字员工「员工列表」工作区页面入口。
 * 页面组件（Employees.tsx）随模块归位，壳经此 lazy import。
 * 骨架阶段即随工作区产物一起导出模块 RPC 契约（channel/方法常量/hook/类型），
 * 供 Employees.tsx 及后续页面（群聊详情/单聊）对接后端时 import。
 */
import Employees from './Employees'

export * from './services/employee.rpc'

export { Employees }
export default Employees
