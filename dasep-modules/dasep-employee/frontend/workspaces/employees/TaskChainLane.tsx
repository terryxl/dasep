/**
 * 任务会话的执行明细 —— 直接复用聊天窗口的推理链路（`useChatSession` + `ChainLog`）。
 *
 * 为什么单独成文件：hook 不能在循环里调 —— 审计页每条任务（主 + 子）各要一条链路，
 * 由该页按需挂载本组件（**默认折叠、展开才挂载**），一条会话一个实例。
 *
 * 取数口径与「数字员工聊天窗口 → 推理链路」**完全一致**：`useChatSession(sessionId)` 用
 * `session/follow` 的 snapshot 记录构建（`loadChain` 只构建一次，幂等），所以这里看到的
 * 每次模型调用 / 工具调用 / 请求底座就是员工实际跑过的东西，不是另算一份。
 *
 * 顶部额外给一行「工具调用」汇总（按工具名计数 + 总耗时），这是审计最关心的两个量之一
 * （另一个是 token，由上层从用量账本取）。
 */
import { useEffect, useMemo } from 'react'
import { ChainLog, useChatSession } from '@dasep-ai/component'
import styles from './employees.module.scss'

export default function TaskChainLane({ sessionId }: {
  /** 该任务的 DSH 会话 id（来自 `taskTokenUsage` 的 sessions）。 */
  sessionId: string
}) {
  const chat = useChatSession(sessionId)

  // 历史链只在展开时构建一次（loadChain 内部幂等：只把 snapshot records 转一遍）。
  // ⚠️ 必须在 **snapshot 到达之后**再调一次：挂载瞬间 records 还是空的，loadChain 会
  // 直接 return（不烧幂等守卫），只调一次的话链路永远为空 —— 这里跟着 status 变化重试。
  useEffect(() => {
    chat.loadChain()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, chat.status])

  /** 工具调用汇总：名字 → 次数（按次数降序）。 */
  const toolSummary = useMemo(() => {
    const counts = new Map<string, number>()
    for (const e of chat.chain) {
      if (e.kind !== 'tool') continue
      counts.set(e.title, (counts.get(e.title) ?? 0) + 1)
    }
    const items = [...counts.entries()].sort((a, b) => b[1] - a[1])
    const total = items.reduce((sum, [, n]) => sum + n, 0)
    return { items, total }
  }, [chat.chain])

  if (chat.status === 'loading') {
    return <div className={styles.boardState}>链路加载中…</div>
  }
  if (chat.error !== null && chat.chain.length === 0) {
    return <div className={styles.boardState}>链路读取失败：{chat.error}</div>
  }
  if (chat.chain.length === 0) {
    return <div className={styles.boardState}>该会话还没有任何模型调用记录。</div>
  }

  return (
    <>
      <div className={styles.chainToolSummary}>
        <span className={styles.chainToolSummaryLabel}>工具调用 {toolSummary.total} 次</span>
        {toolSummary.items.length > 0 && (
          <span className={styles.chainToolSummaryList}>
            {toolSummary.items.map(([name, n]) => (
              <span key={name} className={styles.chainToolChip}>{name} ×{n}</span>
            ))}
          </span>
        )}
      </div>
      <div className={styles.chainLaneBody}>
        <ChainLog chain={chat.chain} />
      </div>
    </>
  )
}
