/**
 * dasep-knowledge —— 资料库模块前端 bundle。
 * defineBundle 声明可装配单元；页面组件（workspaces/knowledge-editor）随模块归位，
 * 通过 workspace.load 懒加载，由桌面壳 createApp（dasep-common 装配核心）驱动渲染。
 */
import { defineBundle } from '@dasep-ai/common'

export default defineBundle({
  id: 'dasep.knowledge',
  version: '0.1.0',
  requires: [],
  activate(ctx) {
    ctx.registerWorkspace({
      id: 'kb.search',
      caption: '资料库',
      module: 'knowledge',
      load: () => import('./workspaces/knowledge-editor'),
    })
    ctx.registerView({ id: 'kb.menu', title: '资料库', position: 'left', module: 'knowledge' })
    ctx.registerSetting({
      id: 'kb.settings',
      label: '我的资料库',
      subtitle: '我的资料库 · 索引、检索引用与数据范围',
      icon: 'book',
      load: () => import('./workspaces/knowledge-editor/settings'),
    })
  },
})
