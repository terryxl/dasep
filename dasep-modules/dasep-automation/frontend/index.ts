/**
 * dasep-automation —— 自动化模块前端 bundle。
 * defineBundle 声明可装配单元；页面组件（workspaces/automation-editor）随模块归位，
 * 通过 workspace.load 懒加载，由桌面壳 createApp（dasep-common 装配核心）驱动渲染。
 */
import { defineBundle } from '@dasep-ai/common'

export default defineBundle({
  id: 'dasep.automation',
  version: '0.1.0',
  requires: [],
  activate(ctx) {
    ctx.registerWorkspace({
      id: 'automation.editor',
      caption: '自动化',
      module: 'automation',
      load: () => import('./workspaces/automation-editor'),
    })
    ctx.registerView({ id: 'automation.menu', title: '自动化', position: 'left', module: 'automation' })
    // ctx.registerSetting({
    //   id: 'automation.settings',
    //   label: '自动化',
    //   subtitle: '自动化 · 触发与运行配置',
    //   icon: 'bolt',
    //   load: () => import('./workspaces/automation-editor/settings'),
    // })
  },
})
