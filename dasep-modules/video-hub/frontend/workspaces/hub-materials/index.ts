/**
 * 素材库工作区入口（主页 + 详情）。页面组件经壳 lazy import，RPC 契约随产物导出防摇树。
 */
import Materials from './Materials'

export * from '../shared/video.rpc'

export { Materials }
export default Materials
