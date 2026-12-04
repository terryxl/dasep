/**
 * MeetingRoom —— 群聊会议室组件（S20，dasep-employee 模块内）。
 *
 * 可复用：壳 / 模块 / 插件经 props 注入 transport（RPC 通道）与 human（当前真人发言者）。
 * 展示：会议状态 + 轮次 + transcript（按轮次分组）+ 纪要/行动项 + 真人发言 + 推进轮次 + 收会；
 * 无会议时可创建。员工发言由执行方回写（UI 只读呈现）。
 * 不绑定任何具体渠道；样式沿用胶囊 + 黑白灰（对照既有 team-chat）。
 *
 * 版式与单聊 ChatPanel 一致：消息流共用段在 ../employees.module.scss（msg* 前缀），
 * 真人发言输入盒用共用组件 ChatComposer（同款圆角盒 + 竖排圆钮）；本目录
 * module.scss 只留会议室私有段（壳/徽章/轮次/纪要/ghost 按钮/创建表单）。
 *
 * 附件：与单聊同一条暂存通路（useChatAttachments 按会议分桶 + ComposerAttachments 横条）。
 * ⚠️ transcript 落 SQLite 纯文本（无 DSH 会话上传通路），发言时附件转「📎 名称 (大小)」
 * 文本行并入 content；等后端开附件列后可升级为真文件传输。
 */
import { useMemo, useState } from 'react'
import { ComposerAttachments, useChatAttachments, addDraftAttachments } from '@dasep-ai/component'
import { useMeetingRoom, type MeetingRoomTransport, type MeetingRoomHuman, type MeetingRoomTranscript } from './useMeetingRoom'
import { ChatComposer } from '../ChatComposer'
import styles from './meeting-room.module.scss'
import shared from '../employees.module.scss'

/** 附件大小的人类可读形态（B/KB/MB）。 */
function fmtSize(n: number): string {
    if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`
    if (n >= 1024) return `${(n / 1024).toFixed(1)}KB`
    return `${n}B`
}

/** 待发送附件 → 附件文本行（📎 名称 (大小)；落 SQLite 纯文本的临时形态）。 */
function attachmentLines(names: readonly { name: string; size: number }[]): string {
    return names.map((a) => `📎 ${a.name} (${fmtSize(a.size)})`).join('\n')
}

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
    // 待发送附件（按会议分桶；无会议（创建态）时不挂载输入盒，桶键给占位值即可）
    const attachments = useChatAttachments(`meeting:${meetingId ?? 'none'}`)

    /** 发言：正文 + 附件行（📎 名称 (大小)）拼进 content；成功后清空草稿与暂存桶。
     *  composed = ChatComposer 组装好的发送文本（折叠粘贴 chip 内容拼在正文前）。 */
    const [foldCount, setFoldCount] = useState(0)
    const respondNow = (composed?: string) => {
        const text = (composed ?? room.draft).trim()
        const att = attachments.items
        if (text === '' && att.length === 0) return
        const attBlock = attachmentLines(att)
        const body = text !== '' && attBlock !== '' ? `${text}\n${attBlock}` : (text !== '' ? text : attBlock)
        // 2026-12-02：点发送即清「草稿 / 附件横条」，与输入框文本同步消失（对齐群聊 / 单聊口径）。
        // 原来挂在 respond().then(ok) 里，RPC 慢时发言已进 transcript、chip 还挂在输入盒上沿。
        room.setDraft('')
        attachments.clear()
        void room.respond(body).then((ok) => {
            if (!ok) {
                // 没受理：草稿与附件原样放回。clear 已 revoke 预览 blob，故不带 previewUrl
                // （会议室附件只转文本行、不上传，chip 显示文件名即可重发）。
                room.setDraft(text)
                if (att.length > 0) {
                    addDraftAttachments(
                        `meeting:${meetingId ?? 'none'}`,
                        att.map((it) => ({
                            id: it.id,
                            name: it.name,
                            size: it.size,
                            mediaType: it.mediaType,
                            status: it.status,
                            ...(it.hostPath !== undefined ? { hostPath: it.hostPath } : {}),
                            ...(it.error !== undefined ? { error: it.error } : {}),
                        })),
                    )
                }
            }
        })
    }

    return (
        <div className={styles.roomWrap}>
            {title !== undefined && <div className={shared.msgTitle}>{title}</div>}
            {room.loading && <div className={shared.msgHint}>加载中…</div>}

            {/* 无会议：创建入口 */}
            {!room.loading && meeting === null && (
                <div className={styles.createBox}>
                    <div className={styles.createLabel}>发起群聊会议</div>
                    <input
                        className={shared.msgInput}
                        placeholder="会议标题，如：新品上市对齐会"
                        value={room.creatingDraft.title}
                        onChange={(e) => room.setCreatingDraft({ ...room.creatingDraft, title: e.target.value })}
                    />
                    <input
                        className={shared.msgInput}
                        placeholder="议题，如：敲定首发城市与预算"
                        value={room.creatingDraft.agenda}
                        onChange={(e) => room.setCreatingDraft({ ...room.creatingDraft, agenda: e.target.value })}
                    />
                    <button
                        type="button"
                        className={shared.msgPrimaryBtn}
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
                    <div className={shared.msgScroll}>
                        {room.detail !== null && room.detail.transcript.length === 0 && (
                            <div className={shared.msgHint}>暂无发言，请真人发言或推进轮次邀请员工。</div>
                        )}
                        {room.detail !== null &&
                            groupByRound(room.detail.transcript).map((g) => (
                                <div key={`round-${g.round}`} className={styles.roundGroup}>
                                    <div className={styles.roundLabel}>第 {g.round} 轮</div>
                                    {g.rows.map((r) => (
                                        <div key={r.id} className={isMine(r) ? `${shared.msgRow} ${shared.msgMine}` : shared.msgRow}>
                                            <div className={shared.msgMeta}>
                                                <span className={shared.msgName}>
                                                    {isMine(r) ? '我' : r.speakerName}
                                                    {r.speakerKind === 'employee' && <span className={styles.empTag}>员工</span>}
                                                </span>
                                                <span className={shared.msgTime}>{timeLabel(r.createdAt)}</span>
                                            </div>
                                            <div className={shared.msgBubble}>{r.content}</div>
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
                            {/* 发言输入盒与单聊同款（共用 ChatComposer）：Enter 发送 / Shift+Enter 换行；
                                回形针 + 附件横条与单聊同一套组件 */}
                            <ChatComposer
                                value={room.draft}
                                onChange={room.setDraft}
                                onSend={(composed) => respondNow(composed)}
                                placeholder="以真人身份发言…（可点右侧回形针添加附件）"
                                sendDisabled={room.responding || (room.draft.trim() === '' && attachments.items.length === 0 && foldCount === 0)}
                                onFoldedChange={setFoldCount}
                                busy={room.responding}
                                onPickFiles={attachments.addFiles}
                                onPasteFiles={(files) => {
                                    if (files.length === 0) return false
                                    attachments.addFiles(files)
                                    return true
                                }}
                                attachmentsSlot={<ComposerAttachments items={attachments.items} onRemove={attachments.remove} />}
                            />
                        </>
                    )}
                </>
            )}

            {room.error !== null && <div className={shared.msgError}>{room.error}</div>}
        </div>
    )
}
