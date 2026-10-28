/**
 * dasep-im —— IM 通道模块前端 bundle。
 * defineBundle 声明可装配单元；注册左侧菜单「助理」view + 助理 workspace。
 * 页面组件（workspaces/assistant）随模块归位，通过 workspace.load 懒加载。
 */
import { defineBundle } from '@dasep-ai/common'

export default defineBundle({
  id: 'dasep.im',
  version: '0.1.0',
  requires: [],
  activate(ctx) {
    ctx.registerView({ id: 'im.menu', title: '助理', position: 'left', module: 'im' })
    ctx.registerWorkspace({
      id: 'im.assistant',
      caption: '助理',
      module: 'im',
      load: () => import('./workspaces/assistant'),
    })
  },
})
