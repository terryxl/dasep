/**
 * 会议纪要纯函数（S19，dasep-common 共享层）—— 确定性产出，不依赖 LLM：
 *   - `extractActionItems`：从 transcript 提取「行动项/行动/TODO/Action」标注行 → 行动项
 *     （owner 归属：`@成员名` 或 `负责人:xxx` 或 `[行动项] xxx` 前缀后首词；无标记 = null 由主持人分配）；
 *   - `buildMeetingSummary`：确定性纪要（议题 + 发言概览 + 结论行/表决统计 + 行动项）；
 *   - `detectConsensus`：共识判定（显式「表决」统计 / 末轮无异议且达 minAgree）。
 *
 * ⚠️ 口径：这是**确定性兜底**（离线可测）；真实 LLM 纪要与行动项抽取归 S23 后由
 * 主持人（Lead）会话生成，本组函数仍作为校验/降级路径。
 */
import type { MeetingSummary, MeetingTranscript, MeetingActionItem } from './types'

/** 行动项行匹配前缀（中文优先；大小写不敏感）。 */
const ACTION_PREFIX_RE = /^\s*(?:\[行动项\]|行动项[:：]|\[行动\]|行动[:：]|TODO[:：]|Action[:：])\s*(.*)$/i
/** owner 归属标记：`@姓名` 或 `负责人:姓名` 或 `负责人：姓名`。 */
const OWNER_AT_RE = /@([\p{L}\p{N}_-]{1,24})/u
const OWNER_LABEL_RE = /负责人[:：]\s*([\p{L}\p{N}_-]{1,24})/u
/** 表决行：`表决: 同意` / `表决:反对` / `表决：同意`。 */
const VOTE_RE = /表决[:：]\s*(同意|反对|弃权)/u
/** 结论行：`结论: xxx` / `结论：xxx`。 */
const CONCLUSION_RE = /^\s*结论[:：]\s*(.+)$/u

/** 从发言文本提取单条行动项（无 → null）。 */
export function actionItemOf(content: string): MeetingActionItem | null {
    const m = ACTION_PREFIX_RE.exec(content)
    if (m === null) return null
    const rest = (m[1] ?? '').trim()
    if (rest === '') return null
    let task = rest
    let owner: string | null = null
    const at = OWNER_AT_RE.exec(task)
    const label = OWNER_LABEL_RE.exec(task)
    if (label !== null) {
        owner = label[1]
        task = task.replace(OWNER_LABEL_RE, '').replace(/^[,，\s]+/, '').trim()
    } else if (at !== null) {
        owner = at[1]
        task = task.replace(OWNER_AT_RE, '').replace(/^[,，\s]+/, '').trim()
    }
    return { owner, task: task === '' ? rest : task }
}

/** 从 transcript 提取全部行动项（保序）。 */
export function extractActionItems(transcript: readonly MeetingTranscript[]): MeetingActionItem[] {
    const out: MeetingActionItem[] = []
    for (const t of transcript) {
        const item = actionItemOf(t.content)
        if (item !== null) out.push(item)
    }
    return out
}

/** 表决统计：{ 同意, 反对, 弃权 }（按发言人去重，防同一人重复投）。 */
export function tallyVotes(transcript: readonly MeetingTranscript[]): { agree: number; disagree: number; abstain: number } {
    const seen = new Set<string>()
    let agree = 0
    let disagree = 0
    let abstain = 0
    for (const t of transcript) {
        const m = VOTE_RE.exec(t.content)
        if (m === null) continue
        const key = `${t.speakerKind}:${t.speakerId}`
        if (seen.has(key)) continue
        seen.add(key)
        if (m[1] === '同意') agree += 1
        else if (m[1] === '反对') disagree += 1
        else abstain += 1
    }
    return { agree, disagree, abstain }
}

/** 末轮发言（按 seq 升序取最后一轮）。 */
export function lastRoundTranscript(transcript: readonly MeetingTranscript[]): MeetingTranscript[] {
    if (transcript.length === 0) return []
    const lastRound = transcript[transcript.length - 1]!.round
    return transcript.filter((t) => t.round === lastRound)
}

/** 从末轮提取「结论」行文本（无 → null）。 */
export function conclusionOf(transcript: readonly MeetingTranscript[]): string | null {
    for (const t of lastRoundTranscript(transcript)) {
        const m = CONCLUSION_RE.exec(t.content)
        if (m !== null) return m[1]!.trim()
    }
    return null
}

/**
 * 共识判定（确定性）：
 *   - allowVote && 有表决行 → 同意 ≥ minAgree 且 反对为 0 → 共识（反之未达成）；
 *   - 无表决 → 末轮发言数 ≥ minAgree 且无「异议/反对」字样 → 共识；
 *   - 空 transcript → false。
 */
export function detectConsensus(
    transcript: readonly MeetingTranscript[],
    policy: { minAgree?: number; allowVote?: boolean },
): boolean {
    if (transcript.length === 0) return false
    const minAgree = Math.max(policy.minAgree ?? 2, 1)
    if (policy.allowVote === true) {
        const votes = tallyVotes(transcript)
        if (votes.agree + votes.disagree + votes.abstain === 0) return false
        return votes.agree >= minAgree && votes.disagree === 0
    }
    const last = lastRoundTranscript(transcript)
    if (last.length < minAgree) return false
    return !last.some((t) => /异议|反对|不同意/u.test(t.content))
}

/** 确定性纪要：议题 + 发言概览（人数/轮次）+ 结论 + 行动项。 */
export function buildMeetingSummary(transcript: readonly MeetingTranscript[]): MeetingSummary {
    const speakers = new Set(transcript.map((t) => `${t.speakerKind}:${t.speakerId}`))
    const rounds = transcript.length === 0 ? 0 : transcript[transcript.length - 1]!.round
    const conclusion = conclusionOf(transcript)
    const actionItems = extractActionItems(transcript)
    const agenda = transcript[0]?.content ?? ''
    const parts: string[] = []
    parts.push(`发言 ${transcript.length} 条 · ${speakers.size} 人参与 · ${rounds} 轮`)
    if (conclusion !== null) parts.push(`结论：${conclusion}`)
    if (actionItems.length > 0) parts.push(`行动项 ${actionItems.length} 条（见清单）`)
    else parts.push('无行动项标注（可手动补充）')
    return {
        agenda: agenda.length > 200 ? `${agenda.slice(0, 200)}…` : agenda,
        conclusion,
        actionItems,
    }
}
