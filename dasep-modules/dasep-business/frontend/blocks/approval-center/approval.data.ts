/**
 * 审批中心 · 首页桌面块 mock 数据（原 dasep-desktop/data/home.ts 的审批部分，随块迁移）。
 * 审批待办真源在云端 / 审批中枢（dasep_approval_task），此处为首页卡片演示数据。
 */

export type TagType = "write" | "conn" | "export" | "skill";

/** 审批中心条目 */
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
    who: "张三 · 市场一部",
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
    who: "王敏 · 市场一部",
    time: "08:45",
    tag: { text: "连接器 · 金蝶云星空", type: "conn" },
  },
  {
    key: "in4",
    icon: "download",
    title: "导出《对账单一期》Excel",
    who: "张三 · 市场一部",
    time: "08:20",
    tag: { text: "导出 · 脱敏后交付", type: "export" },
  },
];

export const approvalOut: ApprovalItem[] = [
  {
    key: "out1",
    icon: "chart",
    title: "周生产复盘报告 · 数据校验",
    who: "张三 · 06-30 09:05",
    tag: { text: "发起 · Skill 生产复盘", type: "skill" },
    status: "wait",
  },
  {
    key: "out2",
    icon: "swap",
    title: "批量同步供应商账期",
    who: "张三 · 06-29 16:40",
    tag: { text: "发起 · 金蝶云星空", type: "conn" },
    status: "doing",
  },
];
