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
      caption: '业务系统',
      module: 'business',
      // icon: 'layers',
      load: () => import('./workspaces/overview'),
    })
    // 左侧栏菜单入口（2026-12-11 补回，沿用 dasep-employee 的 employee.menu 模式）：
    // 壳按 module='business' 定位到上面第一个 workspace（biz.overview 全域数映），点击即打开。
    ctx.registerView({ id: 'biz.menu', title: '业务系统', position: 'left', module: 'business' })
    // `#` 弹窗候选源：由本模块注入（壳合并多源）。searchViews 检索左树（=授权投影），
    // formRefs 供 `#表单名` 引用编解码 —— 树真源见 `data/reflect.ts`（真实目录优先，
    // 后端空目录时回落 mock；加载由 ReflectPage 挂载时的 loadRealCatalog() 完成）。
    ctx.registerRefSource({
      id: 'dasep.business.reflect',
      label: '业务系统',
      // ⚠️ 真实目录原本只在 ReflectPage（全域数映页）挂载时灌入 REAL；
      // `#` 表单弹层 / 输入框「+」菜单的业务系统浮层都不经过那个页面，
      // 直接 searchViews 会拿到空树（"暂无业务系统表单"）。数据源自己负责在 load 时灌一次。
      // loadRealCatalog 幂等（内部 try/catch，失败回落空树不抛），模块级 loader 只调一次。
      load: () =>
        import('./workspaces/overview/data/reflect.ts').then(async (mod) => {
          await mod.loadRealCatalog()
          return {
            search: (keyword: string) => mod.searchViews(mod.reflectSystems(), keyword),
            formRefs: () => mod.formRefs(),
          }
        }),
    })
    // 首页桌面块：审批中心（读真单：`business/approvalList` + `ticket/respond`）。
    // 任何模块都能注册 HomeBlock，壳按注册顺序（order 升序）纵向渲染。
    ctx.registerHomeBlock({
      id: 'biz.approval-center',
      module: 'business',
      order: 1,
      load: () => import('./blocks/approval-center/approval-center'),
    })
    // 以下 5 个为「建设中」空占位 workspace（各自独立文件，逻辑后续实现）。
    // ctx.registerWorkspace({ id: 'biz.approval',     caption: '业务审批',     module: 'business', icon: 'filecheck', load: () => import('./workspaces/approval') })
    // ctx.registerWorkspace({ id: 'biz.form-assist',  caption: '业务辅助填报', module: 'business', icon: 'filetext',  load: () => import('./workspaces/form-assist') })
    // ctx.registerWorkspace({ id: 'biz.risk-control', caption: '交叉风控',     module: 'business', icon: 'shield',    load: () => import('./workspaces/risk-control') })
    // ctx.registerWorkspace({ id: 'biz.pre-audit',    caption: '单据预审',     module: 'business', icon: 'eye',       load: () => import('./workspaces/pre-audit') })
    // ctx.registerWorkspace({ id: 'biz.process',      caption: '流程治理',     module: 'business', icon: 'merge',     load: () => import('./workspaces/process') })
    // 设置页「业务系统」：一级菜单 + 页内二级导航（系统接入 / 业务审批 / 契约生成）。
    // 系统与契约属同一件事（系统 → 契约 → 可用工具），故收成一层（结构同壳的「系统管理」页）。
    // ★「业务审批」二级页**两种部署形态都渲染**（本地写操作也建单，审核人是本人，
    //   见 `config/business-approval.json`）；注册项副标题因此不提部署形态差别。
    // 随模块启停：dasep-business 不注入 → 本页连同 openapi-forge 的 11 个工具一起消失。
    ctx.registerSetting({
      id: 'business-system',
      label: '业务系统',
      subtitle: '业务系统 · 已接入系统、登录凭据与契约生成',
      icon: 'layers',
      load: () => import('./workspaces/business-system/BusinessSystemSettings'),
    })
  },
})

