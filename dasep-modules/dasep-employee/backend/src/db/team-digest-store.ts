/**
 * 团队历史摘要缓存 DAO —— `createTeamDigestStore`（P0-2）。
 *
 * 表：`dasep_team_digest`（见 digital-employee-schema.ts，需先 ensureDigitalEmployeeSchema）。
 *
 * 语义：群聊投喂「滑动窗口原文 + 历史 LLM 摘要」的摘要持久缓存 ——
 *   - 摘要按团队一行（PK = team_id），记录「已纳入摘要的最新历史消息 id（digest_until_id）」
 *     与摘要文本；窗口滑动 / 新消息进入历史区时，投喂链路按该边界做增量判定（after 游标）；
 *   - 群聊消息被删（teamChatDelete）→ invalidate 置失效，下次投喂整体重建（防摘要残留已删内容）；
 *   - 摘要只是投喂给模型的提示词素材，不是消息真源（真源 = dasep_chat_message）；
 *     缓存失效/丢失只会让摘要被重建，不影响群聊消息与投喂主链路（fail-open 口径）。
 */
import type { IAppDb } from '@dasep-ai/common'
import type { ITeamDigestStore, TeamDigestRow } from '../domain/index.ts'

const DIGEST_COLS = 'team_id, digest_until_id, summary, updated_at'

/** 创建团队历史摘要缓存 DAO（宿主/模块开库 + ensure 后调用一次，进程级单例）。 */
export function createTeamDigestStore(db: IAppDb): ITeamDigestStore {
    return {
        async get(teamId) {
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${DIGEST_COLS} FROM dasep_team_digest WHERE team_id = ?`,
                [teamId],
            )
            const r = rows.length > 0 ? rows[0]! : undefined
            if (r === undefined) return undefined
            return {
                teamId: String(r.team_id),
                digestUntilId: String(r.digest_until_id),
                summary: String(r.summary),
                updatedAt: Number(r.updated_at),
            }
        },

        async upsert(row: TeamDigestRow) {
            await db.exec(
                `INSERT INTO dasep_team_digest (team_id, digest_until_id, summary, updated_at)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT (team_id) DO UPDATE SET
                   digest_until_id = excluded.digest_until_id,
                   summary         = excluded.summary,
                   updated_at      = excluded.updated_at`,
                [row.teamId, row.digestUntilId, row.summary, row.updatedAt],
            )
        },

        async invalidate(teamId) {
            await db.exec('DELETE FROM dasep_team_digest WHERE team_id = ?', [teamId])
        },
    }
}
