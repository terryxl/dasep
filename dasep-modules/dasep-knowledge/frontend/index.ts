/**
 * dasep-knowledge —— 知识库模块前端 bundle。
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
      caption: '知识库',
      module: 'knowledge',
      load: () => import('./workspaces/knowledge-editor'),
    })
    ctx.registerView({ id: 'kb.menu', title: '知识库', position: 'left', module: 'knowledge' })
    // 知识库设置页（双 tab：开关/目录/间隔 + 实时启停）由本模块贡献，插入壳设置弹窗；
    // 壳不再内置知识库设置页，避免菜单重复（唯一入口在这里）。
    ctx.registerSetting({
      id: 'kb.settings',
      label: '知识库',
      subtitle: '左侧个人库与定时批量摄取',
      icon: 'book',
      load: () => import('./workspaces/knowledge-editor/settings'),
    })
  },
})
