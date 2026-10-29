/**
 * 单聊（点击员工进入的 ChatPanel）mock 历史消息 —— 演示 / 联调用。
 *
 * 为什么放这里而不是数据库：单聊历史走的是 DSH 会话流（session/page 翻页 + follow 实时流，
 * 会话正文在 DSH 侧，不落 dasep.db），没法像群聊那样直插 SQLite。
 * 所以做**展示层兜底**：主线会话已就绪（ready）但一条消息都没有时，渲染这组 mock 气泡；
 * 用户一旦发出真实消息（chat.messages 非空），mock 自动消失，行为与真实历史一致。
 *
 * 消息形状与 dasep-component `useChatSession` 的 ChatMessage 结构对齐
 * （该类型未从包根导出，这里本地声明同构形状，结构化兼容直接传给 ChatHistory）。
 */

export interface MockChatMessage {
  id: string
  messageId: null
  role: 'user' | 'ai'
  text: string
  reasoning: null
  seq: null
  at: Date
  attachments: never[]
}

/** 剧本行：minAgo = 距今多少分钟前；role 'user' = 我发的（右侧），'ai' = 员工回复（左侧）。 */
interface ScriptLine {
  minAgo: number
  role: 'user' | 'ai'
  text: string
}

/** 通用单聊剧本（员工名由调用方注入到台词里，换员工也能用）。 */
function scriptFor(employeeName: string): ScriptLine[] {
  return [
    { minAgo: 26 * 60, role: 'user', text: '你好，先简单介绍一下你自己和你的职责范围吧。' },
    { minAgo: 26 * 60 - 2, role: 'ai', text: `你好！我是 ${employeeName}，主要负责日常任务的执行与汇报：可以帮你查资料、整理文档、跟进任务板上的事项，完成后会主动向你同步进展。有什么需要直接说就行。` },
    { minAgo: 25 * 60, role: 'user', text: '帮我梳理一下本周的待办，按优先级排个序。' },
    { minAgo: 25 * 60 - 4, role: 'ai', text: '根据当前任务板和最近的沟通，本周待办建议按这个顺序推进：\n\n1. 【高】周五线下活动的物料确认（海报已定稿，等待印刷成品）\n2. 【高】现场支持排班表确认（人事侧名单明早出）\n3. 【中】活动流程分工表更新（互动环节已调整）\n4. 【低】上周活动复盘文档归档\n\n需要我先把第 1 项的进展跟进起来吗？' },
    { minAgo: 24 * 60, role: 'user', text: '好的，就按这个顺序来。第一项完成后向我汇报。' },
    { minAgo: 24 * 60 - 1, role: 'ai', text: '收到。我现在开始跟进第 1 项物料确认，有进展会第一时间在这里同步给你；如果遇到卡点（比如印刷延期），我也会带着备选方案来汇报。' },
    { minAgo: 95, role: 'user', text: '上午进展怎么样？' },
    { minAgo: 94, role: 'ai', text: '同步一下进展：\n\n- ✅ 海报印刷成品已到手，颜色与设计稿一致\n- 🔄 易拉宝明天上午送达，到手后我拍图给你确认\n- ⚠️ 场地物料清单里少了一台备用音箱，我已联系供应商加租，预计周四到位\n\n整体进度正常，不影响周五活动。' },
  ]
}

/**
 * 构建一份 mock 历史消息（升序时间线）。
 * @param employeeName 员工名（注入 AI 台词，展示更真实）；时间基于调用时刻相对偏移。
 */
export function buildMockEmployeeChat(employeeName: string): MockChatMessage[] {
  const now = Date.now()
  return scriptFor(employeeName).map((line, i) => ({
    id: `mock-chat-${i}`,
    messageId: null,
    role: line.role,
    text: line.text,
    reasoning: null,
    seq: null,
    at: new Date(now - line.minAgo * 60_000),
    attachments: [],
  }))
}
