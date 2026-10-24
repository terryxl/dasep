/**
 * dasep-business —— 企业业务模块前端 bundle。
 * defineBundle 声明可装配单元；6 个业务 workspace 中仅 biz.overview（全域数映）已实现，
 * 其余 5 个（业务审批 / 业务辅助填报 / 交叉风控 / 单据预审 / 流程治理）保持为空菜单占位
 * （load 指向 workspaces/empty），后续各自实现时替换对应 load 即可。
 * 侧栏菜单由 biz.menu（position: left）承载：壳按 module=“business” 定位第一个 workspace
 * 打开（= biz.overview 全域数映）。
 */
import { defineBundle } from '@dasep-ai/common'

export default defineBundle({
  id: 'dasep.business',
  version: '0.1.0',
  requires: [],
  activate(ctx) {
    // 全域数映 —— 已实现（页面 + mock 随模块归位）。
    ctx.registerWorkspace({
      id: 'biz.overview',
      caption: '全域数映',
      module: 'business',
      icon: 'layers',
      load: () => import('./workspaces/overview'),
    })
    // `#` 弹窗候选源：由本模块注入（壳合并多源）。searchViews 检索左树（=授权投影），
    // formRefs 供 `#表单名` 引用编解码 —— 与桌面原 data/reflect.ts 同源，随模块归位。
    ctx.registerRefSource({
      id: 'dasep.business.reflect',
      label: '全域数映',
      load: () =>
        import('./workspaces/overview/data/reflect.ts').then((mod) => ({
          search: (keyword: string) => mod.searchViews(mod.REFLECT_SYSTEMS, keyword),
          formRefs: () => mod.formRefs(),
        })),
    })
    // 首页桌面块：审批中心。任何模块都能注册 HomeBlock，壳按注册顺序（order 升序）纵向渲染。
    ctx.registerHomeBlock({
      id: 'biz.approval-center',
      module: 'business',
      order: 1,
      load: () => import('./blocks/approval-center/approval-center'),
    })
    // 以下 5 个为「建设中」空占位 workspace（各自独立文件，逻辑后续实现）。
    ctx.registerWorkspace({ id: 'biz.approval',     caption: '业务审批',     module: 'business', icon: 'filecheck', load: () => import('./workspaces/approval') })
    ctx.registerWorkspace({ id: 'biz.form-assist',  caption: '业务辅助填报', module: 'business', icon: 'filetext',  load: () => import('./workspaces/form-assist') })
    ctx.registerWorkspace({ id: 'biz.risk-control', caption: '交叉风控',     module: 'business', icon: 'shield',    load: () => import('./workspaces/risk-control') })
    ctx.registerWorkspace({ id: 'biz.pre-audit',    caption: '单据预审',     module: 'business', icon: 'eye',       load: () => import('./workspaces/pre-audit') })
    ctx.registerWorkspace({ id: 'biz.process',      caption: '流程治理',     module: 'business', icon: 'merge',     load: () => import('./workspaces/process') })
    // 设置弹窗「业务审批」页：由本模块经 registerSetting 贡献（壳不再内置写死）。
    ctx.registerSetting({
      id: 'approval',
      label: '业务审批',
      subtitle: '业务审批 · 待我审批与我发起的审批',
      icon: 'bell',
      load: () => import('./workspaces/approval/settings'),
    })
  },
})
