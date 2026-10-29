/**
 * 团队群聊 mock 历史种子脚本（一次性 / 可重复执行）。
 *
 * 用法（在 dasep-employee/frontend 目录下）：
 *   node data/seed-team-chat-mock.mjs           # 默认只给没有消息的团队插 mock
 *   node data/seed-team-chat-mock.mjs --force   # 清掉该团队现有消息后重插
 *
 * 依据存储逻辑（dasep-storage/src/db/chat-store.ts）：
 *   - 表 `dasep_chat_message(id, team_id, sender_kind, sender_id, sender_name, content, created_at)`；
 *   - created_at 为毫秒时间戳，listByTeam 按它升序排时间线；
 *   - sender_kind = 'human'（真人）/ 'employee'（员工）；前端把 sender_id 为
 *     `user:local` 的真人消息识别为「我」（右侧），其余靠左显示 sender_name。
 * 直插 DB 绕过 chatStore.send 的校验（团队存在 / 员工 active / user:<uuid> 前缀），
 * 所以这里 sender_id 直接用与前端一致的 `user:local` + 真实员工 UUID。
 */
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const FORCE = process.argv.includes('--force')
const DB_PATH = process.env.DASEP_DB ?? join(homedir(), '.dasep', 'storage', 'dasep.db')

/** 市场团队（当前库里唯一的团队；换库时可用 --team 指定，这里写死兜底自动探测）。 */
const FALLBACK_TEAM_NAME = '市场团队'

/** 群聊剧本：sender = 'me'（真人/右侧）| 'employee1'（Lead）| 'employee2'。atMin = 距今多少分钟前。 */
const SCRIPT = [
  { atMin: 1560, sender: 'me', text: '这周线下推广的物料都准备齐了吗？周五活动前要全部到位。' },
  { atMin: 1548, sender: 'employee1', text: '海报和易拉宝设计稿已定稿，印刷厂今天出样，明天上午能拿到成品。' },
  { atMin: 1540, sender: 'me', text: '样品到了先拍图发群里确认一下。' },
  { atMin: 1532, sender: 'employee1', text: '收到，出样后我第一时间发出来。场地那边我已经踩过点了，动线图下午整理好同步到群里。' },
  { atMin: 1520, sender: 'employee2', text: '提醒一下：周五活动需要 3 名现场支持，我这边已经在排班了，名单明早发。' },
  { atMin: 1512, sender: 'me', text: '好的，排班定了 @线下推广专员1 一起对一下流程分工。' },
  { atMin: 1505, sender: 'employee1', text: '流程初稿我写好了：14:00 签到 → 14:20 产品讲解 → 15:00 互动体验 → 16:30 抽奖收尾，大家看看有没有要调整的。' },
  { atMin: 180, sender: 'me', text: '互动体验环节时间可以拉长一点，上次活动反馈这块参与度最高。' },
  { atMin: 165, sender: 'employee1', text: '行，互动改成 15:00–16:15，抽奖顺延到 16:45。物料清单我更新到共享文档了。' },
  { atMin: 150, sender: 'employee2', text: '排班名单已发：现场支持定了小陈、小刘和小周，都会提前一小时到场布置。' },
  { atMin: 120, sender: 'me', text: '赞，那就按这个执行。周五早上 9 点群里对最后一次进度。' },
  { atMin: 95, sender: 'employee1', text: '印刷成品刚拿到，海报效果不错，稍后拍图发群里。' },
  { atMin: 90, sender: 'employee1', text: '📎 海报成品-拍摄.jpg (2.4 MB)\n颜色和设计稿一致，大家可以看下。' },
  { atMin: 60, sender: 'me', text: '可以，就按这版执行。' },
  { atMin: 30, sender: 'employee1', text: '场地物料已经全部装箱，明天一早直接运过去。' },
  { atMin: 8, sender: 'me', text: '辛苦，周五见。' },
]

function main() {
  const db = new DatabaseSync(DB_PATH)
  try {
    // 找团队：优先 --team <id>，否则按名字，再否则取第一个团队
    let teamId = null
    let teamName = FALLBACK_TEAM_NAME
    const teamArgIdx = process.argv.indexOf('--team')
    if (teamArgIdx !== -1 && process.argv[teamArgIdx + 1]) {
      teamId = process.argv[teamArgIdx + 1]
      teamName = String(db.prepare('SELECT name FROM dasep_team WHERE id = ?').get(teamId)?.name ?? teamId)
    } else {
      const row = db.prepare('SELECT id, name FROM dasep_team WHERE name = ?').get(FALLBACK_TEAM_NAME)
        ?? db.prepare('SELECT id, name FROM dasep_team ORDER BY created_at LIMIT 1').get()
      if (row) { teamId = row.id; teamName = row.name }
    }
    if (!teamId) { console.error('库里没有任何团队，先建一个团队再跑本脚本。'); process.exit(1) }

    const existing = Number(db.prepare('SELECT COUNT(*) AS n FROM dasep_chat_message WHERE team_id = ?').get(teamId).n)
    if (existing > 0 && !FORCE) {
      console.log(`团队「${teamName}」已有 ${existing} 条消息，跳过（--force 可清空重插）。`)
      return
    }
    if (existing > 0 && FORCE) {
      db.prepare('DELETE FROM dasep_chat_message WHERE team_id = ?').run(teamId)
      console.log(`已清空团队「${teamName}」的 ${existing} 条旧消息。`)
    }

    // 员工发件人：取该团队成员里的前两名员工（拿真实 UUID + 名字）；不足则用任意 active 员工补
    const members = db.prepare(`
      SELECT e.id, e.name FROM dasep_team_member m
      JOIN dasep_employee e ON e.id = m.employee_id
      WHERE m.team_id = ? AND m.member_type = 'employee'
      ORDER BY e.created_at LIMIT 2
    `).all(teamId)
    const extras = db.prepare("SELECT id, name FROM dasep_employee WHERE status = 'active' ORDER BY created_at").all()
      .filter((e) => !members.some((m) => m.id === e.id))
    while (members.length < 2 && extras.length > 0) members.push(extras.shift())
    if (members.length === 0) { console.error('找不到可用的员工发件人。'); process.exit(1) }
    const cast = {
      me: { kind: 'human', id: 'user:local', name: '我' },
      employee1: { kind: 'employee', id: members[0].id, name: members[0].name },
      employee2: { kind: 'employee', id: (members[1] ?? members[0]).id, name: (members[1] ?? members[0]).name },
    }

    const insert = db.prepare(
      'INSERT INTO dasep_chat_message (id, team_id, sender_kind, sender_id, sender_name, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    const now = Date.now()
    let n = 0
    for (const line of SCRIPT) {
      const who = cast[line.sender]
      insert.run(randomUUID(), teamId, who.kind, who.id, who.name, line.text, now - line.atMin * 60_000)
      n++
    }
    console.log(`已给团队「${teamName}」插入 ${n} 条 mock 消息（发件人：${cast.employee1.name}${cast.employee2.name !== cast.employee1.name ? ' / ' + cast.employee2.name : ''}）。`)
  } finally {
    db.close()
  }
}

main()
