/**
 * 团队聊天室的 IM 镜像装饰器（2026-11-01）。
 *
 * ## 为什么用「装饰 DAO」而不是在每个发言点加一行
 *
 * 会往 `dasep_chat_message` 写员工发言的地方有十几处（协作工具 `team_chat_say`、Lead 意图播报、
 * 任务派发播报、SLA 催办、工单回执……）。逐处加回发钩子既容易漏、又会把「通道」这件事渗进
 * 业务代码里。这里只在**创建 chatStore 时包一层**：所有写入自动经过同一个出口，通道开关、
 * 合并、窗口判断全在通道内部处理，业务侧一行不用改。
 *
 * ## 只镜像员工发言
 *
 * - 真人发言（包括从 QQ 转写进来的那条）不回环 —— 用户在手机上不该看到自己刚说的话被复述；
 * - 系统回执的 `senderKind` 也是 `human`（零 UUID），同样不会镜像。
 *
 * ⚠️ 装饰器**不改任何校验**：原 DAO 的 team 存在性 / 停用员工禁言 / 长度上限全部照旧先跑，
 * 只有 `send` 成功之后才做镜像 —— 镜像失败也绝不回滚消息（`mirrorTeamSay` 内部吞异常）。
 */
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import type { ChatListOptions, ChatMessage, IChatMessageStore } from '../domain/index.ts'

const log = () => getDefaultLogger('dasep-employee.im')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/im/team-mirror.ts' }

/** 通道镜像面（只要这一个方法，避免把 QqChannel 整个类型拖进 DAO 层）。 */
export interface TeamMirrorSink {
  mirrorTeamSay(input: { teamId: string; senderName: string; content: string }): void
}

/** 把 chatStore 包一层：员工发言成功后镜像到 IM（sink 返回 null = 通道没跑，零成本）。 */
export function withTeamImMirror(
  store: IChatMessageStore,
  sink: () => TeamMirrorSink | null,
): IChatMessageStore {
  return {
    async send(
      input: {
        teamId: string
        senderKind: 'employee' | 'human'
        senderId: string
        senderName: string
        content: string
        taskIds?: string[]
      },
      options?: { allowInactiveSender?: boolean },
    ): Promise<ChatMessage> {
      const msg = await store.send(input, options)
      if (input.senderKind === 'employee') {
        try {
          sink()?.mirrorTeamSay({ teamId: msg.teamId, senderName: msg.senderName, content: msg.content })
        } catch (err) {
          log().warn('团队 IM 镜像失败（不影响消息落库）', { where: `${WHERE.file}#withTeamImMirror`, teamId: msg.teamId, err: String(err) })
        }
      }
      return msg
    },
    listByTeam(teamId: string, options?: ChatListOptions): Promise<ChatMessage[]> {
      return store.listByTeam(teamId, options)
    },
    /**
     * 批量删除透传（2026-11-01 聊天室删除功能加进 `IChatMessageStore` 后这里必须补）。
     * 刻意**不做**任何 IM 侧动作：外部通道没有「撤回已发出消息」的能力，镜像出去的已经发出去了，
     * 这里再调一次只会变成「删了本地的、手机上还在」的假象。删除只影响本地聊天室。
     */
    removeMany(teamId: string, ids: readonly string[]): Promise<number> {
      return store.removeMany(teamId, ids)
    },
    // P0-2：批量取消息透传（摘要器增量读取用；只读，无镜像语义）。
    getByIds(teamId: string, ids: readonly string[]): Promise<ChatMessage[]> {
      return store.getByIds(teamId, ids)
    },
  }
}
