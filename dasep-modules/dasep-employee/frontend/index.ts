/**
 * dasep-employee —— 数字员工模块前端 bundle。
 * defineBundle 声明可装配单元；页面组件（workspaces/employees）随模块归位，
 * 通过 workspace.load 懒加载，由桌面壳 createApp（dasep-common 装配核心）驱动渲染。
 */
import { defineBundle } from '@dasep-ai/common'
import EmployeeMarketCard from './market/EmployeeMarketCard'
import EmployeeMarketDetail from './market/EmployeeMarketDetail'

export default defineBundle({
  id: 'dasep.employee',
  version: '0.1.0',
  requires: [],
  activate(ctx) {
    ctx.registerWorkspace({
      id: 'employee.employees',
      caption: '数字员工',
      module: 'employee',
      load: () => import('./workspaces/employees'),
    })
    ctx.registerView({ id: 'employee.menu', title: '数字员工', position: 'left', module: 'employee' })
    // S27：数字员工市场 tab（壳市场页按注册渲染卡片/详情；数据/采纳走模块 RPC）
    ctx.registerMarket({
      id: 'employee',
      label: '数字员工',
      color: '#f59e0b',
      module: 'employee',
      listEndpoint: 'dasep-employee/employee/listMarket',
      adoptEndpoint: 'dasep-employee/employee/adoptFromMarket',
      components: {
        card: EmployeeMarketCard,
        detail: EmployeeMarketDetail,
      },
    })
  },
})
