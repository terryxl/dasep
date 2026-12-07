/**
 * 群聊窗口（右侧区域页面；左栏选中群聊打开）—— 从 Employees.tsx 拆出的独立组件。
 *
 * ⚠️ 变更：原「群管理」折叠区（会议室 / 成员 / 拉人进组 / IM 绑定 / 任务板 / 删除群聊）
 * 已整块移除——会议室、IM绑定、任务板各自有左栏独立页入口（不必先开群聊页）。
 *
 * 2026-10-30 新增头部动作（都在 chatHead 内）：
 *  - 名字旁「编辑笔」：弹重命名对话框（父级 RenameDialog，与左栏群聊「…」菜单共用）；
 *
 * 2026-10-31 头部动作改版：
 *  - 右上「编辑」按钮移除（群聊编辑走左栏群聊「…」菜单，聊天窗口不再放第二入口）；
 *  - 右上「任务列表」改为图标+文字幽灵按钮：不再跳任务板，而是**右侧浮动竖条**就地展示
 *    该群聊进行中的任务（标题/状态/执行耗时/执行人），行「⋮」→ 详细 / 叫停 / 引用回复。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { ICONS, createRpcClient, type SplitWorkspaceApi } from '@dasep-ai/component'
import { TeamChat } from './team-chat/TeamChat'
import { fetchTeamChainEntries } from './team-chat/teamChainRecords'
import TaskListPanel from './TaskListPanel'
import type { TeamChatTransport } from './team-chat/useTeamChat'
import type { EmployeeDetail, RosterProjection } from '@domain/index'
import type { TeamTaskWire } from './services/employee.rpc'
import { taskPhase, isTerminalPhase } from './task-status'
import { employeeDisplayName, teamDisplayName, type EmployeeRpc } from './shared'
import { useOwnerNickname } from './lib/ownerProfile'
import { avatarById, groupAvatar } from './market/employeeAvatars'
import styles from './employees.module.scss'

/** roster 里单个群聊的投影（含 lead / members）。 */
export type RosterTeam = RosterProjection['teams'][number]

export default function TeamPanel({ team, rpc, onRenameTeam, onOpenTask, onOpenEmployeeSettings, onMembersChanged }: {
  team: RosterTeam
  rpc: EmployeeRpc
  /** 名字旁「编辑笔」：弹重命名对话框。 */
  onRenameTeam?: () => void
  /** 群聊播报里的任务标题点击 → 跳任务板详情页（2026-11-04，Employees 传入）。 */
  onOpenTask?: (taskId: string, taskTitle: string) => void
  /** 员工消息 hover「设置」→ 跳该员工的编辑页（与左栏「…→设置」同源；Employees 传入）。 */
  onOpenEmployeeSettings?: (employeeId: string) => void
  /** @ 群外员工发送成功后后端会 addMember，通知父级刷新团队快照（人数 / 群名 / 群外标记）。 */
  onMembersChanged?: () => void
}) {
  /** S18 群聊聊天室数据通道（接 employee RPC）。
   *  2026-10-30 修复：发件人不再是占位 'user:local'（chatStore 强制 user:<uuid>，占位
   *  会被整条拒掉），改用与后端同源的本机真人身份 LOCAL_HUMAN_USER_ID（尾号 1，
   *  与系统回执的零 UUID 区分，避免系统回执被 isMine 判成自己发的）。 */
  const LOCAL_HUMAN_USER_ID = 'user:00000000-0000-4000-8000-000000000001'
  // 真人昵称（左栏「我」双击修改）：作为群聊发送者显示名，替换原先硬编码的「我」。
  const ownerNick = useOwnerNickname()
  // transport 是 useMemo([]) 只建一次；回调放 ref 里读，避免父级每次渲染都换 transport 引用
  // （换引用会连带重建 useTeamChat 的 send/load，甚至重复拉历史消息）。
  const onMembersChangedRef = useRef(onMembersChanged)
  onMembersChangedRef.current = onMembersChanged
  /** 群聊分屏 API（由 TeamChat 向上回传）：头部「工作目录」按钮据此在右侧分屏打开目录。 */
  const splitApiRef = useRef<SplitWorkspaceApi | null>(null)
  /** 打开当前群聊工作目录：先取后端解析后的群根目录，再在右侧分屏目录浏览视图打开。 */
  const openWorkspaceDir = async (): Promise<void> => {
    const api = splitApiRef.current
    if (api === null) return
    try {
      const res = await rpc.workspaceArtifacts(`team:${team.id}`)
      const root = res.groups[0]?.root
      if (!root) {
        window.alert('未找到该群聊的工作目录。')
        return
      }
      api.openTab({ kind: 'folder', path: root })
    } catch (err) {
      window.alert(`打开工作目录失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const teamChatTransport = useMemo<TeamChatTransport>(
    () => {
      // 宿主桥客户端：删 DSH 会话（含 jsonl）要用它，单独持一个引用即可（createRpcClient 幂等）
      const host = createRpcClient()
      return {
      list: (id, opts) => rpc.teamChatList(id, opts),
      send: async (input) => {
        const msg = await rpc.teamChatSend(input.teamId, input.content, 'human', LOCAL_HUMAN_USER_ID, ownerNick)
        // 后端 teamChatSend 返回时 addMember 已完成，但本地 team / roster 仍是发送前的快照：
        // 不刷新的话左侧人数、群名、@ 弹层的「群外（自动加入本群）」会一直停在旧值。
        onMembersChangedRef.current?.()
        return msg
      },
      // 执行中追加（2026-10-30）：查运行中员工 / 把追加排队进运行会话（session/prompt queue）
      listRunning: (id) => rpc.teamChatRunning(id),
      followup: (input) =>
        rpc.teamChatFollowup(input.teamId, input.content, input.targetEmployeeId, ownerNick).then((r) => ({ queued: r.queued })),
      // 群聊叫停（2026-11-06 方案 A·③）：唤醒占位行「停止」→ 打断该员工当前轮
      interrupt: (input) => rpc.teamChatInterrupt(input.teamId, input.employeeId),
      // 群聊 Router（2026-11-03）：目标不可用回执上的「转交」= 交给 Lead 判定
      transfer: (input) => rpc.teamChatTransfer(input.teamId, input.content, ownerNick).then((r) => ({ transferred: r.transferred })),
      queue: (id) => rpc.teamChatQueue(id).then((r) => r.groups),
      // 「本次任务拆分」卡片的数据源：按播报消息带的 taskIds 批量取最新状态
      taskStatus: (ids) => rpc.taskListByIds(ids),
      // 待确认派发（2026-12-01）：与任务板同源同接口，两处谁先处理另一处刷新即消失。
      pendingDispatch: (teamId) => rpc.taskPendingDispatch(teamId),
      // # 历史任务：主子分组与查询过滤在输入框内做（taskRef.groupTaskRefs / filterTaskRefGroups）。
      taskRefs: (teamId) => rpc.taskRefs({ teamId }),
      dispatchReview: (input) => rpc.taskDispatchReview(input.id, input.expectedRevision, input.decision, input.note),
      // 待确认里「建个人来干」：按任务预填岗位建人 → 入群 → 改派开工。
      dispatchCreateAssignee: (input) => rpc.taskDispatchCreateAssignee(input.id, input.expectedRevision),
      // 群聊推理链路（2026-11-04）：各成员群会话的投喂/回复镜像，链路 tab 数据源
      // 群聊推理链路（2026-11-04，2026-11-08 补历史轮次）：先拿会话列表，
      // 再对每个 sessionId 回放 DSH 逐事件日志 → 7 类条目齐全（请求底座/模型调用/工具结果等）。
      // team/task 会话全量回放；history 会话带本群消息锚点，只回放确实在本群产生过的轮次，
      // 员工单聊私话不会混进来。单会话失败只回退该会话的镜像链，不影响其他人。
      chain: async (id) => {
        const sessions = await rpc.teamChatChain(id)
        return Promise.all(sessions.map(async (s) => {
          const entries = await fetchTeamChainEntries(s.sessionId, s.chainKind === 'history' ? s.anchors : undefined)
          return entries === undefined ? s : { ...s, entries }
        }))
      },
      /**
       * 多选删除（2026-11-01；2026-11-02 补「清模型上下文」三步）：
       *  ① 删聊天室行 —— 群里看不见了；
       *  ② 删 DSH 会话 —— 消息当初是 `session/prompt` 投喂进员工群聊会话的，正文落在
       *     `~/.dasep/dsh/sessions/<cwd-key>/session-xxx/` 下的 jsonl；只删 ① 会出现「群里没了、员工还记得」。
       *     走宿主桥 `dasep-session/delete`（先 stopActivity 归档，再删 jsonl + 投影缓存 + meta）。
       *  ③ 清本模块的会话映射 —— 否则下次 `chatOpen` 会复用一条磁盘上已不存在的 sessionId。
       *  ② 单个失败不阻断（会话可能本来就没建过/已归档），③ 必须成功，故放在最后。
       */
      removeMessages: async (id, ids) => {
        const r = await rpc.teamChatDelete(id, ids)
        for (const sid of r.sessionIds) {
          try {
            await host.deleteSession(sid)
          } catch {
            /* 该会话没有对应磁盘目录 / 已被删：跳过即可（幂等语义） */
          }
        }
        if (r.sessionIds.length > 0) await rpc.teamChatForget(id, r.sessionIds)
        return { removed: r.removed }
      },
      }
    },
    [rpc, ownerNick],
  )

  /**
   * 花名册范围（设置页「派发 → 花名册范围」= `employeeModule.assign.intentRosterMode`）。
   *
   * **@ 弹层必须跟着设置走**，因为后端 `teamChatSend` / Lead 意图消费者的 roster 就是按它构造的：
   * 前端列出来的人 ≡ 后端能解析到的人，两边口径一旦分叉就会出现「列了却 @ 不上」或
   * 「@ 得上却没列出来」的诡异现象。
   *
   * 默认 `team-and-all`（与后端默认一致）；桥不可用（浏览器 dev / 宿主未装配）时也按默认显示。
   * 设置页保存成功会派发 `dasep:employee-settings`，群聊开着改开关即时刷新候选，不用退出重进。
   */
  const [rosterMode, setRosterMode] = useState<'team-and-all' | 'team-only'>('team-and-all')
  useEffect(() => {
    let alive = true
    const client = createRpcClient()
    const load = () => {
      client
        .getDesktopConfig()
        .then((cfg) => {
          if (!alive) return
          const mod = (cfg as Record<string, unknown>).employeeModule
          const assign = mod !== null && typeof mod === 'object' ? (mod as Record<string, unknown>).assign : undefined
          const raw = assign !== null && typeof assign === 'object' ? (assign as Record<string, unknown>).intentRosterMode : undefined
          setRosterMode(raw === 'team-only' ? 'team-only' : 'team-and-all')
        })
        .catch(() => { /* 读不到设置 → 保持默认（与后端默认一致） */ })
    }
    load()
    window.addEventListener('dasep:employee-settings', load)
    return () => {
      alive = false
      window.removeEventListener('dasep:employee-settings', load)
    }
  }, [])

  /**
   * `@` 提及候选：
   *  - `team-and-all`（默认）：本群聊成员（Lead + members）排前，**全库在职员工**补齐在后，
   *    群外的人带 `outside` 标记（弹层里显示「群外」）—— @ 群外的人后端会自动把他拉进群；
   *  - `team-only`：只列本群聊成员（@ 群外的人后端也解析不到，叫了不会有反应）。
   *
   * ⚠️ 全局岗位 / 昵称 / 头像（employee.role / nickname / avatar）仍是唯一来源：
   * 群聊成员表里的 teamRole 多为空、Lead 更被硬编码 null，用它做副标题会「只有某些人显示」。
   */
  const [allEmployees, setAllEmployees] = useState<EmployeeDetail[]>([])
  useEffect(() => {
    let alive = true
    rpc.employeeList()
      .then((list) => { if (alive) setAllEmployees(list) })
      .catch(() => { if (alive) setAllEmployees([]) })
    return () => { alive = false }
  }, [rpc])


  const mentionMembers = useMemo(() => {
    type MentionMember = {
      id: string
      name: string
      role: string | null
      nickname: string | null
      avatar: string | null
      /** 不在本群聊（仅 team-and-all 模式下会出现）：@ 他 = 顺带拉进群。 */
      outside?: boolean
    }
    const out: MentionMember[] = []
    const seen = new Set<string>()
    // 员工全局岗位 / 昵称 / 头像 = 群聊里消息副标题、名字后缀、头像的唯一来源
    // （改名 / 换头像后历史消息也显示当前形态）。
    const globalRole = new Map<string, string | null>()
    const globalNick = new Map<string, string | null>()
    const globalAvatar = new Map<string, string | null>()
    for (const e of allEmployees) {
      globalRole.set(e.id, e.role ?? null)
      globalNick.set(e.id, e.nickname ?? null)
      globalAvatar.set(e.id, e.avatar ?? null)
    }
    const all = team.lead !== null ? [team.lead, ...team.members] : team.members
    for (const m of all) {
      if (m.kind !== 'employee' || seen.has(m.id)) continue
      seen.add(m.id)
      out.push({ id: m.id, name: m.name, role: globalRole.get(m.id) ?? null, nickname: globalNick.get(m.id) ?? null, avatar: globalAvatar.get(m.id) ?? null })
    }
    // 群外补齐：只列在职员工，且只在设置允许「群聊成员 ∪ 全库」时出现。
    if (rosterMode === 'team-and-all') {
      for (const e of allEmployees) {
        if (e.status !== 'active' || seen.has(e.id)) continue
        seen.add(e.id)
        out.push({ id: e.id, name: e.name, role: e.role ?? null, nickname: e.nickname ?? null, avatar: e.avatar ?? null, outside: true })
      }
    }
    return out
  }, [team, allEmployees, rosterMode])

  // ── 「任务列表」右侧分屏视图（2026-12-05：从浮动竖条改到分屏，主子表展示）──────
  /** 分屏里任务列表 tab 的唯一 key / 标题（renderSplitCustom 与 openTab 共用同一常量）。 */
  const TASK_LIST_TAB_KEY = 'team-task-list'
  const TASK_LIST_TAB_LABEL = `任务列表 · ${teamDisplayName(team, allEmployees)}`
  /** 任务列表 tab 是否激活（决定数据轮询：只有真正在看才拉，不在后台空转）。 */
  const [tasksTabActive, setTasksTabActive] = useState(false)
  const [teamTasks, setTeamTasks] = useState<TeamTaskWire[]>([])
  const [stopBusyId, setStopBusyId] = useState<string | null>(null)
  /** 注入 TeamChat 输入盒的引用（任务列表「引用回复」）。 */
  const [injectedQuote, setInjectedQuote] = useState<{ key: string; label: string; text: string; token: number } | null>(null)
  /** 打开任务列表：在右侧分屏开一个自定义 tab（已存在则激活），同时开始拉数据。 */
  const openTaskListTab = (): void => {
    const api = splitApiRef.current
    if (api === null) return
    api.openTab({ kind: 'custom', key: TASK_LIST_TAB_KEY, label: TASK_LIST_TAB_LABEL })
    setTasksTabActive(true)
  }
  /** 同步「任务列表 tab 是否激活」：切到别的 tab / 关闭 / 收起分屏都停轮询。
   *  注意：`splitApiRef.current` 由 TeamChat 稍后经 onSplitApi 回传，挂载那一刻可能还是 null；
   *  因此每拍都从 ref 重新读最新 API，不能在首次 null 时直接 return 后就不再重试 ——
   *  否则恢复 / 预置打开的任务面板永远判为未激活，任务拉取 effect 永不触发，面板空显。 */
  useEffect(() => {
    let alive = true
    const sync = () => {
      if (!alive) return
      const api = splitApiRef.current
      if (api === null) return
      setTasksTabActive(
        api.open && api.activeTarget?.kind === 'custom' && api.activeTarget.key === TASK_LIST_TAB_KEY,
      )
    }
    sync()
    // 分屏状态是自 hook 的 useState，没有订阅：用轻量轮询跟随（与 10s 数据拉取独立，200ms 无感）。
    const t = window.setInterval(sync, 200)
    return () => { alive = false; window.clearInterval(t) }
  }, [])
  /** tab 激活才拉：10s 轮询群聊任务。 */
  useEffect(() => {
    if (!tasksTabActive) return
    let alive = true
    const load = () => {
      rpc.taskList(team.id)
        .then((l) => { if (alive) setTeamTasks(l) })
        .catch((err) => {
          // 拉失败保留旧数据；控制台留痕，避免面板空显时无从判断是「真没任务」还是「拉取失败」。
          console.warn('[TeamPanel] taskList 拉取失败，保留现有任务列表：', err)
        })
    }
    load()
    const t = setInterval(load, 10000)
    return () => { alive = false; clearInterval(t) }
  }, [rpc, team.id, tasksTabActive])
  /** 执行中（非终态）+ 历史任务（已完成 / 已叫停 / 已转死信）；执行中按开工时间倒序，历史按创建时间倒序。 */
  const { activeTasks, historyTasks } = useMemo(() => {
    const active: TeamTaskWire[] = []
    const history: TeamTaskWire[] = []
    for (const t of teamTasks) (isTerminalPhase(taskPhase(t)) ? history : active).push(t)
    active.sort((a, b) => (b.claimedAt ?? 0) - (a.claimedAt ?? 0))
    history.sort((a, b) => b.createdAt - a.createdAt)
    return { activeTasks: active, historyTasks: history }
  }, [teamTasks])
  /** 负责人标签：统一展示名 `昵称（名字）`（找不到人时给「未知员工」，不渲染空串）。 */
  const empNameOf = (id: string | null): string =>
    id === null ? '未分配' : employeeDisplayName(allEmployees.find((e) => e.id === id), '未知员工')
  const stopTask = async (t: TeamTaskWire): Promise<void> => {
    if (stopBusyId !== null) return
    if (!window.confirm(`叫停任务「${t.title}」？\n\n负责人正在执行的一轮会被立即打断，任务置为已叫停。`)) return
    setStopBusyId(t.id)
    try {
      await rpc.taskCancel(t.id, t.revision, '真人从群聊任务列表叫停')
      const l = await rpc.taskList(team.id)
      setTeamTasks(l)
    } catch (err) {
      window.alert(`叫停失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setStopBusyId(null)
    }
  }

  return (
    <aside className={styles.chatPanel}>
      <div className={styles.chatHead}>
        <span
          className={styles.chatAvatar}
          style={{ background: (avatarById(team.avatar) ?? groupAvatar(teamDisplayName(team, allEmployees))).bg, color: 'var(--on-accent)' }}
          aria-hidden="true"
        >
          {(avatarById(team.avatar) ?? groupAvatar(teamDisplayName(team, allEmployees))).icon}
        </span>
        <span className={styles.chatTitle}>
          <span className={styles.chatNameRow}>
            {/* 未命名群（2026-11-02）：展示名 = 成员「昵称/名字」中文逗号拼接（动态派生，不落库） */}
            {teamDisplayName(team, allEmployees)}
            {/* 编辑笔：弹重命名对话框（与左栏群聊「…」菜单共用同一弹窗） */}
            {onRenameTeam !== undefined && (
              <button
                type="button"
                className={styles.headPencil}
                aria-label="重命名群聊"
                title="重命名"
                onClick={onRenameTeam}
              >
                {ICONS['pencil']}
              </button>
            )}
          </span>
          <span className={styles.chatSubOn}>群聊 · {team.members.length} 人</span>
        </span>
        {/* 头部右侧动作：工作目录（图标+文字幽灵按钮，右侧分屏浏览群工作目录）+ 任务列表 */}
        <div className={styles.headActions}>
          <button
            type="button"
            className={styles.headGhost}
            title="打开当前群聊工作目录（在右侧浏览文件 / 子文件夹）"
            onClick={() => void openWorkspaceDir()}
          >
            {ICONS['folder']}
            工作目录
          </button>
          <button
            type="button"
            className={tasksTabActive ? `${styles.headGhost} ${styles.headGhostOn}` : styles.headGhost}
            title="在右侧分屏打开该群聊的任务列表（主子表：标题 / 状态 / 执行耗时 / 执行人）"
            onClick={openTaskListTab}
          >
            {ICONS['filecheck']}
            任务列表
          </button>
        </div>
      </div>
      {/* 聊天主体：群聊聊天室（共享组件，消息落 SQLite；员工侧拉取参与归 S19+） */}
      <div className={styles.teamChatBox}>
        <TeamChat
          teamId={team.id}
          sender={{ kind: 'human', id: LOCAL_HUMAN_USER_ID, name: ownerNick }}
          transport={teamChatTransport}
          members={mentionMembers}
          leadId={team.lead?.id ?? null}
          injectedQuote={injectedQuote}
          onOpenTask={onOpenTask}
          onOpenEmployeeSettings={onOpenEmployeeSettings}
          onMembersChanged={onMembersChanged}
          onSplitApi={(api) => { splitApiRef.current = api }}
          renderSplitCustom={(target) =>
            target.kind === 'custom' && target.key === TASK_LIST_TAB_KEY ? (
              <TaskListPanel
                title="群聊任务"
                activeTasks={activeTasks}
                historyTasks={historyTasks}
                empNameOf={empNameOf}
                stopBusyId={stopBusyId}
                embedded
                onClose={() => splitApiRef.current?.closeTab(splitApiRef.current.activeTabId ?? '')}
                onStop={(t) => void stopTask(t)}
                onOpenTask={onOpenTask}
                onQuote={(t) => setInjectedQuote({
                  key: `task:${t.id}`,
                  label: `任务 · ${empNameOf(t.ownerId)}`,
                  text: `[任务] ${t.title}`,
                  token: Date.now(),
                })}
              />
            ) : null
          }
        />
      </div>
    </aside>
  )
}
