/** DASEP 首页 mock 数据 —— 全部文案/结构对齐 design/home-v2.html，供 React 组件消费。 */

// 顶部业务导航已迁 dasep-business：桌面顶栏从 registry.workspaces()（module=business）
// 取 biz.* workspace 动态渲染，不再内置 topNav。
// 审批中心（首页桌面块）已迁 dasep-business：approvalIn/approvalOut/ApprovalItem 随块归位，
// 由模块 registerHomeBlock 注入，壳在首页按注册顺序渲染。此处仅保留顶栏杂项角标 pendingApprovals。

/** 顶栏右侧杂项（mock 数字）。 */
export const pendingApprovals = 3;

/** 快捷指令行（chips） */
export const quickCommands: string[] = [
  "汇总本月采购对账单",
  "生成上周生产复盘报告",
  "检查供应商履约风险",
  "查询库存健康度",
];

/** 「工作空间」工具条循环切换序列 */
export const wsCycle: string[] = ["财务一部", "生产一部"];

// 模型清单不在前端写死：对话页「选择模型」弹层的数据来自 DSH 真实目录
// （`session/modelCatalog` → 用户配好凭据的 provider 与其可用模型），
// 见 src/hooks/useModelCatalog.ts 与 src/components/chat/ModelPicker.tsx。

/** 企业/组织/用户（品牌与身份） */
export const brand = { name: "宏图科技", dept: "财务一部", logo: "D" };

export const user = { name: "张伟", role: "部门管理员 · 财务一部", avatar: "张" };

export const overview = {
  greeting: "张伟",
  date: "今天 9月30日 周三 · 待办从这里开始，指令从这里发出",
};