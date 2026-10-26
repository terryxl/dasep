/**
 * video-hub —— 内容素材库前端 bundle。
 * 单工作区「素材库」（hub.materials）承载主页（粘贴 URL → 下载/提信息 → 历史列表）与
 * 详情视图（结果展示 + 一键拷贝）；能力①②走 RPC 直调 python sidecar，不依赖大模型。
 */
import { defineBundle } from '@dasep-ai/common'

export default defineBundle({
  id: 'video.hub',
  version: '0.1.0',
  requires: [],
  activate(ctx) {
    ctx.registerWorkspace({
      id: 'hub.materials',
      caption: '素材库',
      module: 'video-hub',
      load: () => import('./workspaces/hub-materials'),
    })
    // 「分析记录」独立页：壳按 view.module 绑定到同 module 的第一个 workspace，
    // 故用独立 module 键 video-hub-history，让左侧「分析记录」菜单打开本页而非素材库主页。
    ctx.registerWorkspace({
      id: 'hub.history',
      caption: '分析记录',
      module: 'video-hub-history',
      load: () => import('./workspaces/hub-history'),
    })
    ctx.registerView({ id: 'hub.menu', title: '内容素材库', position: 'left', module: 'video-hub' })
    ctx.registerView({ id: 'hub.history.menu', title: '分析记录', position: 'left', module: 'video-hub-history' })
  },
})
