/**
 * dasep-employee —— 数字员工模块前端 bundle。
 * defineBundle 声明可装配单元；页面组件（workspaces/employees）随模块归位，
 * 通过 workspace.load 懒加载，由桌面壳 createApp（dasep-common 装配核心）驱动渲染。
 */
import { defineBundle } from '@dasep-ai/common'
import EmployeeMarketCard from './market/EmployeeMarketCard'
import EmployeeMarketDetail from './market/EmployeeMarketDetail'
import PluginCard from './plugins/PluginCard'
import { startPendingWatch } from './lib/pending-watch'

export default defineBundle({
  id: 'dasep.employee',
  version: '0.1.0',
  requires: [],
  activate(ctx) {
    // 待办提醒（2026-11-01）：四类「等人点头」的待办增加时主动提示一次。
    // **必须挂在 activate 而不是员工页的 effect**：待办是后台发生的，人不打开员工页
    // 就什么都不知道（详见 lib/pending-watch.ts 顶部）。这里不 await、失败也静默 ——
    // 提醒坏掉绝不能拖住整个模块装配。
    try {
      startPendingWatch()
    } catch {
      /* 提醒是旁路：装配失败只影响提示，不影响工作台 */
    }
    ctx.registerWorkspace({
      id: 'employee.employees',
      caption: '数字员工',
      module: 'employee',
      load: () => import('./workspaces/employees'),
    })
    ctx.registerView({ id: 'employee.menu', title: '数字员工', position: 'left', module: 'employee' })
    // 设置弹窗「数字员工」页：经 registerSetting 贡献（左栏菜单 + 派发/SLA/容错/匹配/会议
    // 五组参数；落 config.yml 的 employeeModule 键，后端每轮现读，改完即生效）。
    ctx.registerSetting({
      id: 'employee',
      label: '数字员工',
      subtitle: '数字员工 · 派发 / SLA / 容错 / 匹配 / 会议',
      load: () => import('./workspaces/employee-settings/settings'),
    })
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
    // 插件市场 tab（原壳内置 S28，整条链路迁进本模块）：
    // 列表走 plugin/listMarket，启停走 plugin/setEnabled，**卸载走 plugin/remove** ——
    // 最后这条由本模块后端自己 exec `pnpm remove`（DSH 的 removeBundle 会被 pnpm 大版本
    // 升级留下的 virtual-store-dir-max-length 不一致拦死，见 backend/plugin-market-rpc.ts）。
    // 详情 layer 由卡片自己弹（要带启停/卸载/扫码这些插件专有动作），故不注册 detail 组件。
    ctx.registerMarket({
      id: 'plugin',
      label: '插件',
      color: '#10b981',
      module: 'employee',
      listEndpoint: 'dasep-employee/plugin/listMarket',
      // 契约里 adoptEndpoint 是必填；插件的「安装」不走壳的采纳按钮（由列表首位的
      // 「安装插件」入口卡自己开弹窗），这里指到 install 仅占位，前端不用它。
      adoptEndpoint: 'dasep-employee/plugin/install',
      components: {
        card: PluginCard,
      },
    })
  },
})
