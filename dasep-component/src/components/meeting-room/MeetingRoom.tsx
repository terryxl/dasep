/**
 * MeetingRoom —— 团队会议室组件（S20，dasep-component 共享层）。
 *
 * 可复用：壳 / 模块 / 插件经 props 注入 transport（RPC 通道）与 human（当前真人发言者）。
 * 展示：会议状态 + 轮次 + transcript（按轮次分组）+ 纪要/行动项 + 真人发言 + 推进轮次 + 收会；
 * 无会议时可创建。员工发言由执行方回写（UI 只读呈现）。
 * 不绑定任何具体渠道；样式沿用胶囊 + 黑白灰（对照既有 team-chat）。
 */
import { useMemo } from 'react'
import { useMeetingRoom, type MeetingRoomTransport, type MeetingRoomHuman, type MeetingRoomTranscript } from './useMeetingRoom'
import styles from './meeting-room.module.scss'

export interface MeetingRoomProps {
    teamId: string
    human: MeetingRoomHuman
    transport: MeetingRoomTransport
    meetingId: string | null
    title?: string
}

function timeLabel(at: number): string {
    const d = new Date(at)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** transcript 按轮次分组（保持 seq 顺序）。 */
function groupByRound(rows: MeetingRoomTranscript[]): { round: number; rows: MeetingRoomTranscript[] }[] {
    const out: { round: number; rows: MeetingRoomTranscript[] }[] = []
    for (const row of rows) {
        const last = out[out.length - 1]
        if (last !== undefined && last.round === row.round) last.rows.push(row)
        else out.push({ round: row.round, rows: [row] })
    }
    return out
}

export function MeetingRoom(props: MeetingRoomProps) {
    const { teamId, human, transport, meetingId, title } = props
    const room = useMeetingRoom(teamId, human, transport, meetingId)
    const humanKey = useMemo(() => `human:${human.id}`, [human])
    const isMine = (r: MeetingRoomTranscript) => `${r.speakerKind}:${r.speakerId}` === humanKey
    const meeting = room.detail?.meeting ?? null

    return (
        <div className={styles.roomWrap}>
            {title !== undefined && <div className={styles.roomTitle}>{title}</div>}
            {room.loading && <div className={styles.hint}>加载中…</div>}

            {/* 无会议：创建入口 */}
            {!room.loading && meeting === null && (
                <div className={styles.createBox}>
                    <div className={styles.createLabel}>发起团队会议</div>
                    <input
                        className={styles.input}
                        placeholder="会议标题，如：新品上市对齐会"
                        value={room.creatingDraft.title}
                        onChange={(e) => room.setCreatingDraft({ ...room.creatingDraft, title: e.target.value })}
                    />
                    <input
                        className={styles.input}
                        placeholder="议题，如：敲定首发城市与预算"
                        value={room.creatingDraft.agenda}
                        onChange={(e) => room.setCreatingDraft({ ...room.creatingDraft, agenda: e.target.value })}
                    />
                    <button
                        type="button"
                        className={styles.primaryBtn}
                        disabled={room.creating || room.creatingDraft.title.trim() === '' || room.creatingDraft.agenda.trim() === ''}
                        onClick={() => void room.create()}
                    >
                        {room.creating ? '创建中…' : '创建会议'}
                    </button>
                </div>
            )}

            {/* 会议面板 */}
            {!room.loading && meeting !== null && (
                <>
                    <div className={styles.head}>
                        <div className={styles.headMain}>
                            <span className={styles.title}>{meeting.title}</span>
                            <span className={meeting.status === 'open' ? styles.badgeOpen : styles.badgeClosed}>
                                {meeting.status === 'open' ? '进行中' : '已结束'}
                            </span>
                            <span className={styles.round}>第 {meeting.round}/{meeting.meetingPolicy.maxRounds} 轮</span>
                        </div>
                        <div className={styles.agenda}>议题：{meeting.agenda}</div>
                    </div>

                    {/* transcript：按轮次分组 */}
                    <div className={styles.scroll}>
                        {room.detail !== null && room.detail.transcript.length === 0 && (
                            <div className={styles.hint}>暂无发言，请真人发言或推进轮次邀请员工。</div>
                        )}
                        {room.detail !== null &&
                            groupByRound(room.detail.transcript).map((g) => (
                                <div key={`round-${g.round}`} className={styles.roundGroup}>
                                    <div className={styles.roundLabel}>第 {g.round} 轮</div>
                                    {g.rows.map((r) => (
                                        <div key={r.id} className={isMine(r) ? `${styles.row} ${styles.mine}` : styles.row}>
                                            <div className={styles.meta}>
                                                <span className={styles.name}>
                                                    {isMine(r) ? '我' : r.speakerName}
                                                    {r.speakerKind === 'employee' && <span className={styles.empTag}>员工</span>}
                                                </span>
                                                <span className={styles.time}>{timeLabel(r.createdAt)}</span>
                                            </div>
                                            <div className={styles.bubble}>{r.content}</div>
                                        </div>
                                    ))}
                                </div>
                            ))}
                        <div ref={room.bottomRef} />
                    </div>

                    {/* 纪要（closed） */}
                    {meeting.status === 'closed' && meeting.summary !== null && (
                        <div className={styles.summaryBox}>
                            <div className={styles.summaryHead}>会议纪要</div>
                            {meeting.summary.conclusion !== null && (
                                <div className={styles.summaryLine}>结论：{meeting.summary.conclusion}</div>
                            )}
                            {meeting.summary.actionItems.length === 0 && <div className={styles.summaryLine}>无行动项标注。</div>}
                            {meeting.summary.actionItems.map((a, i) => (
                                <div key={`action-${i}`} className={styles.actionItem}>
                                    <span className={styles.actionTag}>行动项</span>
                                    {a.owner !== null && <span className={styles.actionOwner}>@{a.owner}</span>}
                                    <span className={styles.actionTask}>{a.task}</span>
                                </div>
                            ))}
                        </div>
                    )}

                    {/* 真人发言 + 操作（open） */}
                    {meeting.status === 'open' && (
                        <>
                            <div className={styles.opBar}>
                                {meeting.meetingPolicy.allowVote === true && (
                                    <>
                                        <button
                                            type="button"
                                            className={styles.ghostBtn}
                                            disabled={room.responding}
                                            onClick={() => void room.vote('agree')}
                                        >
                                            同意
                                        </button>
                                        <button
                                            type="button"
                                            className={styles.ghostBtn}
                                            disabled={room.responding}
                                            onClick={() => void room.vote('disagree')}
                                        >
                                            反对
                                        </button>
                                        <button
                                            type="button"
                                            className={styles.ghostBtn}
                                            disabled={room.responding}
                                            onClick={() => void room.vote('abstain')}
                                        >
                                            弃权
                                        </button>
                                    </>
                                )}
                                <button
                                    type="button"
                                    className={styles.ghostBtn}
                                    onClick={() => void room.advanceRound()}
                                >
                                    推进到第 {meeting.round + 1} 轮（邀请员工）
                                </button>
                                <button type="button" className={styles.ghostBtn} onClick={() => void room.close()}>
                                    收会（出纪要）
                                </button>
                            </div>
                            <form
                                className={styles.inputBar}
                                onSubmit={(e) => {
                                    e.preventDefault()
                                    void room.respond().then((ok) => {
                                        if (ok) room.setDraft('')
                                    })
                                }}
                            >
                                <input
                                    className={styles.input}
                                    value={room.draft}
                                    placeholder="以真人身份发言…"
                                    onChange={(e) => room.setDraft(e.target.value)}
                                />
                                <button
                                    type="submit"
                                    className={styles.primaryBtn}
                                    disabled={room.responding || room.draft.trim() === ''}
                                >
                                    {room.responding ? '发言中…' : '发言'}
                                </button>
                            </form>
                        </>
                    )}
                </>
            )}

            {room.error !== null && <div className={styles.error}>{room.error}</div>}
        </div>
    )
}
