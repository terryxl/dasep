/** DASEP 首页 mock 数据 —— 全部文案/结构对齐 design/home-v2.html，供 React 组件消费。 */

export type TagType = "write" | "conn" | "export" | "skill";

// 顶部业务导航已迁 dasep-business：桌面顶栏从 registry.workspaces()（module=business）
// 取 biz.* workspace 动态渲染，不再内置 topNav。

/** 顶栏右侧杂项（mock 数字）。 */
export const pendingApprovals = 3;

/** 审批中心 */
export interface ApprovalItem {
  key: string;
  icon: string;
  title: string;
  who: string;
  time?: string;
  tag?: { text: string; type: TagType };
  status?: "wait" | "doing";
}

export const approvalIn: ApprovalItem[] = [
  {
    key: "in1",
    icon: "mail",
    title: "起草供应商催款函",
    who: "张伟 · 财务一部",
    time: "09:30",
    tag: { text: "写操作 · 发送邮件", type: "write" },
  },
  {
    key: "in2",
    icon: "trash",
    title: "删除过期库存记录 236 条",
    who: "李娜 · 生产一部",
    time: "09:12",
    tag: { text: "写操作 · 影响 4 个表", type: "write" },
  },
  {
    key: "in3",
    icon: "db",
    title: "批量更新供应商主数据",
    who: "王敏 · 财务一部",
    time: "08:45",
    tag: { text: "连接器 · 金蝶云星空", type: "conn" },
  },
  {
    key: "in4",
    icon: "download",
    title: "导出《对账单一期》Excel",
    who: "张伟 · 财务一部",
    time: "08:20",
    tag: { text: "导出 · 脱敏后交付", type: "export" },
  },
];

export const approvalOut: ApprovalItem[] = [
  {
    key: "out1",
    icon: "chart",
    title: "周生产复盘报告 · 数据校验",
    who: "张伟 · 06-30 09:05",
    tag: { text: "发起 · Skill 生产复盘", type: "skill" },
    status: "wait",
  },
  {
    key: "out2",
    icon: "swap",
    title: "批量同步供应商账期",
    who: "张伟 · 06-29 16:40",
    tag: { text: "发起 · 金蝶云星空", type: "conn" },
    status: "doing",
  },
];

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