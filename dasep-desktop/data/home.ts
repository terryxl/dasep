/** DASE 首页 mock 数据 —— 全部文案/结构对齐 design/home-v2.html，供 React 组件消费。 */

export type TagType = "write" | "conn" | "export" | "skill";

export interface TopNavItem {
  id: string;
  label: string;
  icon: string;
}

/** 顶部主导航（10 项），icon 对应 components/icons.tsx 的 ICONS 键。 */
export const topNav: TopNavItem[] = [
  { id: "home", label: "首页", icon: "house" },
  { id: "workspace", label: "工作空间", icon: "layers" },
  { id: "favorites", label: "我的收藏", icon: "bookmark" },
  { id: "approval", label: "业务审批", icon: "shield" },
  { id: "form", label: "业务辅助填报", icon: "filetext" },
  { id: "risk", label: "交叉风控", icon: "activity" },
  { id: "workflow", label: "工作流编排", icon: "merge" },
  { id: "precheck", label: "单据预审", icon: "filecheck" },
  { id: "governance", label: "流程治理", icon: "sliders" },
  { id: "auth", label: "我的授权", icon: "key" },
];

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

/** 侧栏 · 业务审批卡片（7 条） */
export interface ApprSideItem {
  title: string;
  tag: string;
  type: TagType;
}

export const sidebarApprovals: ApprSideItem[] = [
  { title: "起草供应商催款函", tag: "写操作", type: "write" },
  { title: "删除过期库存记录 236 条", tag: "写操作", type: "write" },
  { title: "批量更新供应商主数据", tag: "连接器", type: "conn" },
  { title: "导出《9 月费用明细》", tag: "导出", type: "export" },
  { title: "调整客户信用额度上限", tag: "写操作", type: "write" },
  { title: "同步跨境电商订单至总账", tag: "连接器", type: "conn" },
  { title: "重置成员数据访问范围", tag: "写操作", type: "write" },
];

/** 侧栏 · 工作空间 */
export interface Session {
  id: string;
  title: string;
  time: string;
  hot?: boolean;
}

export interface WorkspaceGroup {
  name: string;
  count: number;
  collapsed: boolean;
  sessions: Session[];
}

export const workspaces: WorkspaceGroup[] = [
  {
    name: "财务一部",
    count: 7,
    collapsed: false,
    sessions: [
      { id: "ws1", title: "7 月供应商对账与质损汇总", time: "09:35" },
      { id: "ws2", title: "检索「电子承兑汇票背书规则」", time: "09:12" },
      { id: "ws3", title: "起草供应商催款函", time: "审批中", hot: true },
      { id: "ws4", title: "汇总本月采购对账单", time: "08:58" },
      { id: "ws5", title: "检查供应商履约风险", time: "昨天" },
      { id: "ws6", title: "导出 Q3 应收账龄表", time: "昨天" },
      { id: "ws7", title: "发票稽核异常清单复核", time: "周一" },
    ],
  },
  {
    name: "生产一部",
    count: 3,
    collapsed: true,
    sessions: [
      { id: "ws8", title: "上周生产复盘报告", time: "周四" },
      { id: "ws9", title: "产线良率波动归因", time: "周三" },
      { id: "ws10", title: "清理过期库存记录", time: "审批中", hot: true },
    ],
  },
  {
    name: "产品研发",
    count: 2,
    collapsed: true,
    sessions: [
      { id: "ws11", title: "API 网关限流方案评审", time: "上周" },
      { id: "ws12", title: "检索「灰度发布规范」", time: "上周" },
    ],
  },
];

/** 侧栏 · 徽章数字 */
export const knowledgeCount = 4;
export const workspaceCount = 12;
export const approvalSideCount = 5;

/** 快捷指令行（chips） */
export const quickCommands: string[] = [
  "汇总本月采购对账单",
  "生成上周生产复盘报告",
  "检查供应商履约风险",
  "查询库存健康度",
];

/** 「工作空间」工具条循环切换序列 */
export const wsCycle: string[] = ["财务一部", "生产一部"];

/** 模型选择（mock）：icon 对应 components/icons.tsx 的 ICONS 键 */
export interface ModelItem {
  id: string;
  label: string;
  icon: string;
}

export const models: ModelItem[] = [
  { id: "deepseek-chat", label: "DeepSeek Chat", icon: "sparkles" },
  { id: "deepseek-r1", label: "DeepSeek R1", icon: "sparkles" },
  { id: "gpt-5", label: "GPT-5.2", icon: "sparkles" },
  { id: "claude-sonnet", label: "Claude Sonnet 4.6", icon: "sparkles" },
  { id: "qwen-max", label: "Qwen3-Max", icon: "sparkles" },
  { id: "glm-5", label: "GLM-5", icon: "sparkles" },
  { id: "kimi-k2", label: "Kimi-K2", icon: "sparkles" },
  { id: "gemini-pro", label: "Gemini 3 Pro", icon: "sparkles" },
];

/** 企业/组织/用户（品牌与身份） */
export const brand = { name: "宏图科技", dept: "财务一部", logo: "D" };

export const user = { name: "张伟", role: "部门管理员 · 财务一部", avatar: "张" };

export const overview = {
  greeting: "张伟",
  date: "今天 9月30日 周三 · 待办从这里开始，指令从这里发出",
};