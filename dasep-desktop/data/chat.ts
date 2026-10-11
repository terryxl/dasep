/**
 * 聊天（chat）历史 mock 数据与类型 —— 纯数据，无 React。
 *
 * 供对话页 Chat / ChatHistory 消费。session 语义：
 * - 非空：按标题匹配对应会话（对应 App.openChat(title) 进入的会话）；
 * - 为空（新建空白会话窗口）：展示 DEFAULT_CHAT 默认演示历史，让新窗口一进来就有内容可看。
 */

/** 一条聊天消息。 */
export interface ChatMessage {
  id: number;
  role: "user" | "ai";
  text: string;
  at: Date;
}

/** 一个预设会话。 */
export interface ChatSession {
  id: string;
  title: string;
  messages: ChatMessage[];
}

/** 组装消息（从 0 开始编号）。 */
const make = (
  s: Omit<ChatSession, "messages"> & { messages: Omit<ChatMessage, "id">[] },
): ChatSession => ({
  ...s,
  messages: s.messages.map((m, i) => ({ ...m, id: i })),
});

/** 新建会话窗口（session 为空）默认展示的历史。 */
export const DEFAULT_CHAT: ChatSession = make({
  id: "default",
  title: "汇总本月采购对账单",
  messages: [
    { role: "user", text: "汇总本月采购对账单", at: new Date(2026, 9, 9, 22, 39) },
    {
      role: "ai",
      text: `好的，已收到任务“汇总本月采购对账单”。\n我先核对数据范围与权限，随后会自动完成并汇报结果。`,
      at: new Date(2026, 9, 9, 22, 39),
    },
    {
      role: "ai",
      text: "已读取相关数据源并完成校验：\n• 涉及 3 个表、共 4,216 条记录\n• 风险项 1 条，待你确认后处理\n\n需要我继续执行吗？",
      at: new Date(2026, 9, 9, 22, 41),
    },
    {
      role: "user",
      text: "继续，风险项按默认规则处理。",
      at: new Date(2026, 9, 9, 22, 46),
    },
    {
      role: "ai",
      text: "已按默认规则处理完成，结果与导出文件已整理到本会话中，随时可复核。",
      at: new Date(2026, 9, 9, 22, 47),
    },
    {
      role: "user",
      text: "风险项按哪个规则处理的？先给我看规则摘要。",
      at: new Date(2026, 9, 9, 22, 49),
    },
    {
      role: "ai",
      text: "默认规则如下：\n• 金额 ≤ 5,000 元：自动放行\n• 5,000 – 50,000 元：二级审批\n• > 50,000 元：三级审批并抄送财务负责人\n\n本次风险项金额 3,280 元，落在自动放行区间，已直接处理。",
      at: new Date(2026, 9, 9, 22, 50),
    },
    {
      role: "user",
      text: "好，另外把结果同步到企业微信。",
      at: new Date(2026, 9, 9, 22, 53),
    },
    {
      role: "ai",
      text: "企业微信连接器需要授权后才能写入。我已发起授权申请，待你在「我的授权」中通过后会自动继续。",
      at: new Date(2026, 9, 9, 22, 54),
    },
    { role: "user", text: "授权通过了，继续。", at: new Date(2026, 9, 9, 23, 1) },
    {
      role: "ai",
      text: "已同步 4 条结果到企业微信「财务审批群」，并附上导出文件链接。",
      at: new Date(2026, 9, 9, 23, 2),
    },
  ],
});

/** 生产复盘会话。 */
export const CHAT_REPORT: ChatSession = make({
  id: "report",
  title: "生成上周生产复盘报告",
  messages: [
    { role: "user", text: "生成上周生产复盘报告", at: new Date(2026, 9, 9, 18, 20) },
    {
      role: "ai",
      text: "已收集上周（10/02 – 10/08）生产数据，覆盖 3 条产线、共 1,264 条工单记录。",
      at: new Date(2026, 9, 9, 18, 21),
    },
    {
      role: "ai",
      text: "复盘摘要：\n• 计划达成率 96.4%（较前周 +1.2pp）\n• 异常停机 7 次，合计 3.5 小时，集中在 B 线 10/07 夜班\n• 良率 98.1%，主要损耗来自 A 线换型\n\n报告已生成，需要我导出为 Excel 吗？",
      at: new Date(2026, 9, 9, 18, 23),
    },
    { role: "user", text: "导出，并附上 B 线停机原因明细。", at: new Date(2026, 9, 9, 18, 26) },
    {
      role: "ai",
      text: "已导出《周生产复盘报告》Excel，含停机明细 sheet。B 线 10/07 停机主因是备件缺料，已标记为高优先级跟办项。",
      at: new Date(2026, 9, 9, 18, 27),
    },
  ],
});

/** 供应商履约风险会话。 */
export const CHAT_RISK: ChatSession = make({
  id: "risk",
  title: "检查供应商履约风险",
  messages: [
    { role: "user", text: "检查供应商履约风险", at: new Date(2026, 9, 9, 16, 5) },
    {
      role: "ai",
      text: "已扫描 128 家在用供应商，按账期、交付准时率、质检合格率三档评估。",
      at: new Date(2026, 9, 9, 16, 6),
    },
    {
      role: "ai",
      text: "风险结论：\n• 高风险 3 家（交付准时率 < 85% 且账期超 60 天）\n• 中风险 7 家\n• 低风险 118 家\n\n高风险名单与建议替换供应商已整理，需要我发起预警通知吗？",
      at: new Date(2026, 9, 9, 16, 9),
    },
    { role: "user", text: "先只预警 3 家高风险，抄送采购负责人。", at: new Date(2026, 9, 9, 16, 12) },
    {
      role: "ai",
      text: "已向 3 家高风险供应商及采购负责人发出预警，并附风险明细与建议动作。",
      at: new Date(2026, 9, 9, 16, 13),
    },
  ],
});

/** 库存健康度会话。 */
export const CHAT_INVENTORY: ChatSession = make({
  id: "inventory",
  title: "查询库存健康度",
  messages: [
    { role: "user", text: "查询库存健康度", at: new Date(2026, 9, 8, 14, 30) },
    {
      role: "ai",
      text: "当前库存健康度综合评分 82 / 100。\n• 库龄超 90 天呆滞品 236 条，占 6.8%\n• 缺料风险 SKU 12 个\n• 库存周转天数 28 天",
      at: new Date(2026, 9, 8, 14, 31),
    },
    {
      role: "user",
      text: "呆滞品怎么处理？给出处置建议。",
      at: new Date(2026, 9, 8, 14, 35),
    },
    {
      role: "ai",
      text: "建议分三档处置：\n• 库龄 90–180 天：内部调拨/促销消化\n• 180–365 天：退回供应商或折价处理\n• >365 天：按呆滞报废流程处置\n\n共 236 条已打标，需要我生成待办清单吗？",
      at: new Date(2026, 9, 8, 14, 36),
    },
    { role: "user", text: "生成，负责人分给仓储部。", at: new Date(2026, 9, 8, 14, 40) },
    {
      role: "ai",
      text: "已生成 236 条呆滞品处置待办，负责人：仓储部，截止本周五。",
      at: new Date(2026, 9, 8, 14, 41),
    },
  ],
});

/** 全部预设会话，供按标题匹配。 */
export const CHAT_SESSIONS: ChatSession[] = [
  DEFAULT_CHAT,
  CHAT_REPORT,
  CHAT_RISK,
  CHAT_INVENTORY,
];

/**
 * 按 session（会话标题）取消息列表。
 * - 非空：匹配标题相同的预设会话；未命中则退回到默认演示历史；
 * - 为空（新建会话窗口）：返回默认演示历史，让新窗口一进来就有内容。
 */
export function chatMessages(session: string | null): ChatMessage[] {
  const s = session?.trim();
  if (s) {
    const hit = CHAT_SESSIONS.find((c) => c.title === s);
    if (hit) return hit.messages;
  }
  return DEFAULT_CHAT.messages;
}
