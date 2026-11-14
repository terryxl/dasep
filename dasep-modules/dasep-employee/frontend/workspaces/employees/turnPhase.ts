/**
 * 员工单聊「执行阶段」纯函数（2026-11-14）。
 *
 * 用户要求：数字员工在创建团队 / 做任务（含管家单聊、任务对话）时，关键节点要有
 * **互动状态信息**，参考主程序「思考执行」执行块的阶段语义，但只显示关键节点：
 *
 *   上下文准备中 · 装配记忆与可用能力   ← 刚提交 / 首帧未到（含会话冷恢复装配）
 *   思考中 · 分析任务并规划下一步       ← 模型推理进行中（思考已产出、正文未开写）
 *   工具执行中 · <动作>                ← 运行中的工具节点（读 / 搜 / 写 / 跑命令 …）
 *   上下文压缩中 · 自动折叠历史对话     ← 轮内自动压缩步骤
 *   结果整理中 · 正在输出最终答复       ← 正文流式输出中
 *
 * 数据源与主程序执行块同源（会话事件投影 `TurnProjection`），只取**运行中轮**的
 * 末端活动判定当前阶段；投影缺数据时按「准备中」兜底，绝不显示成空白或卡死。
 *
 * 纯函数约束：不依赖 React / RPC；`TurnProjection` 只 `import type`（避免给
 * keepExportsAtRuntime 增加运行时导出负担）。
 */
import type { TurnProjection } from '@dasep-ai/component'

/** 一个执行阶段的展示信息。 */
export interface TurnPhase {
  /** 阶段键（stable，测试 / 样式钩子用）。 */
  key: 'preparing' | 'thinking' | 'tool' | 'compaction' | 'summarizing'
  /** 主状态文案（一句话）。 */
  label: string
  /** 补充说明（可选；与主文案用「 · 」拼接展示）。 */
  detail?: string
}

/** 工具名 → 动作短语（与主程序执行块「折叠动词」同口径的精简版；未知工具给通用文案）。 */
function toolActionOf(name: string): string {
  const n = name.trim().toLowerCase()
  if (n === 'grep') return '搜索文件内容'
  if (n === 'glob') return '查找文件'
  if (n === 'read' || n === 'read_image' || n === 'view_image') return '读取文件'
  if (n === 'write') return '写入文件'
  if (n === 'edit' || n === 'apply_patch') return '编辑文件'
  if (n === 'bash' || n === 'pwsh' || n === 'run_code') return '运行命令'
  if (n === 'web_search') return '网页搜索'
  if (n === 'web_fetch') return '网页获取'
  if (n === 'read_profile' || n === 'list_profiles') return '读取员工档案'
  if (n === 'assign_task' || n === 'task_assign') return '派发任务'
  if (n === 'plan') return '制定计划'
  if (n === 'ask' || n === 'question') return '等待确认'
  return `调用 ${name.trim() || '工具'}`
}

/**
 * 判定当前执行阶段。
 * @param params.turn       运行中轮的投影（`projection.turns[projection.runningIndex]`）；无运行轮传 null。
 * @param params.streaming  正文流式输出中（`chat.streaming`）。
 * @param params.working    本轮是否在执行（`chat.working || turnRunning`；false → 返回 null 不显示状态行）。
 */
export function turnPhaseOf(params: {
  turn: TurnProjection | null | undefined
  streaming: boolean
  working: boolean
}): TurnPhase | null {
  if (!params.working) return null
  const turn = params.turn ?? null
  if (turn !== null && turn.nodes.length > 0) {
    // 1) 运行中的工具节点（末端起找第一个；优先级最高 —— 工具在跑时模型在等结果）。
    for (let i = turn.nodes.length - 1; i >= 0; i -= 1) {
      const node = turn.nodes[i]!
      if (node.kind === 'tool-call' && node.phase === 'running') {
        return { key: 'tool', label: '工具执行中', detail: toolActionOf(node.name) }
      }
    }
    // 2) 轮内自动压缩步骤（末端是压缩节点 → 正在折叠历史）。
    const last = turn.nodes[turn.nodes.length - 1]
    if (last !== undefined && last.kind === 'compaction') {
      return { key: 'compaction', label: '上下文压缩中', detail: '自动折叠历史对话' }
    }
    // 3) 正文已开写（流式输出中）→ 正在输出最终答复。
    if (params.streaming) {
      return { key: 'summarizing', label: '结果整理中', detail: '正在输出最终答复' }
    }
    // 4) 有思考产出、正文还没写 / 中间步骤刚声明工具调用 → 思考中。
    for (let i = turn.nodes.length - 1; i >= 0; i -= 1) {
      const node = turn.nodes[i]!
      if (node.kind !== 'assistant-step') continue
      if (node.text.trim() !== '') break
      return {
        key: 'thinking',
        label: '思考中',
        detail: node.hasToolCalls ? '规划下一步操作' : '分析任务并规划下一步',
      }
    }
  }
  // 5) 兜底：刚提交 / 投影未就绪 / 会话冷恢复装配中。
  return { key: 'preparing', label: '上下文准备中', detail: '装配记忆与可用能力' }
}

/** 阶段 → 一行文案（「主状态 · 补充」，无补充则只有主状态）。 */
export function phaseLabelOf(phase: TurnPhase | null | undefined): string {
  if (phase === null || phase === undefined) return '思考执行中…'
  return phase.detail !== undefined ? `${phase.label} · ${phase.detail}` : phase.label
}
