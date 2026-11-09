/**
 * 数字员工 E2E · §37 会话重建交接（P1-2b 真摘要）
 *
 * 触发链路（无需模型，全部可造）：
 *   `chatSend` → `dm-chat-service#send` → `employee-session-service#sendChat` → `openChatImpl`
 *   → 复用分支里先跑 `maybeRebuildSession`（`shouldRebuildSession` 只读配置 + 库里的 turn_count/task_count）
 *   → 达标就 `dsh.create` 换新会话、写 `rebuild_info`，再把交接文本投进新会话（`deliverText` → 会话消息镜像）。
 *
 * 所以：**改 config.yml 的 `employeeModule.session` 三个键 + 直接 UPDATE `turn_count`** 就能精确命中重建，
 * 不需要等 60 轮对话。时间/轮次是这个用例唯一需要「抹平」的东西。
 *
 * 交接文本口径见 `buildChatHandover`（employee-session-service.ts:268-308）：
 *   · 纯锚点（summary=null）：只有「【会话已重建】…」+「旧会话已归档…」+「请这样继续：…」
 *   · 有摘要：额外多出「【旧会话摘要】（重建前上下文…）」与「旧会话档案：会话 id `<旧id>`」
 * 因此在无模型环境下，「开摘要但生成失败 → 回退纯锚点」是可验证的（fail-open）。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from '@playwright/test'
import { readConfig, readScalar, setScalar, writeConfig } from './support/config-yaml'
import { api, createTestEmployee, createTestTeam, disposeEmployee, queryDb, uniqueName } from './support/dasep'

const SESSION_CFG = ['employeeModule', 'session']
const DB_PATH = process.env.DASEP_DB_PATH ?? join(homedir(), '.dasep', 'storage', 'dasep.db')

/** 直连库把某条会话的轮次计数拨到指定值（不改业务代码，只造触发前置）。 */
function seedSessionTurns(sessionId: string, turns: number): void {
  const db = new DatabaseSync(DB_PATH)
  try {
    const updated = db
      .prepare('UPDATE dasep_employee_session SET turn_count = ? WHERE session_id = ?')
      .run(turns, sessionId)
    if (Number(updated.changes) !== 1) {
      throw new Error(`seedSessionTurns 没命中会话 ${sessionId}（changes=${String(updated.changes)}）`)
    }
  } finally {
    db.close()
  }
}

/** 读该会话镜像里的消息条数（交接文本也是 role='user' 的镜像消息，所以按内容再筛）。 */
function sessionMessageCount(sessionId: string): number {
  const rows = queryDb<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_session_message WHERE session_id = ?', [sessionId])
  return rows[0]?.n ?? 0
}

function handoverTexts(sessionId: string): string[] {
  return queryDb<{ content: string }>(
    'SELECT content FROM dasep_session_message WHERE session_id = ? ORDER BY seq ASC',
    [sessionId],
  ).map((r) => r.content)
}

test.describe.configure({ mode: 'serial' })

/** 一次性改 `employeeModule.session` 下的多个键（setScalar 是逐键文本替换，必须串起来用）。 */
function withSessionCfg(base: string, entries: Record<string, string>): string {
  let text = base
  for (const [key, value] of Object.entries(entries)) text = setScalar(text, SESSION_CFG, key, value)
  return text
}

let originalConfig = ''

test.beforeAll(() => {
  originalConfig = readConfig()
})

test.afterAll(() => {
  if (originalConfig !== '') writeConfig(originalConfig)
})

test('TC-200 默认双关不重建；开 rebuildEnabled（不摘要）后交接是纯锚点', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 重建' })
  const team = await createTestTeam(request, [emp.id], 'E2E 重建群')
  try {
    // ① 默认双关（rebuildEnabled=false）：连发两条闲聊，会话不该被换掉
    const first = await api.chatSend(request, emp.id, '在不在')
    expect(first.accepted).toBe(true)
    const s1 = first.sessionId
    const again = await api.chatSend(request, emp.id, '收到')
    expect(again.sessionId, '默认关（rebuildEnabled=false）却重建了会话').toBe(s1)
    const s1Info = queryDb<{ rebuild_info: string | null }>(
      'SELECT rebuild_info FROM dasep_employee_session WHERE session_id = ?',
      [s1],
    )
    expect(s1Info[0]?.rebuild_info, '默认关不该写 rebuild_info').toBeNull()

    // ② 开重建（不摘摘要）：⚠ `rebuildAfterTurns` 的 parse 下限是 **5**（employee-settings.ts:762
    //    `toInt(..., 5, 1000)`），填 1 会被夹成 5 —— 所以阈值填 5、turn_count 也拨到 5。
    const beforeMessages = sessionMessageCount(s1)
    writeConfig(
      withSessionCfg(originalConfig, {
        rebuildEnabled: 'true',
        rebuildTrigger: 'turns',
        rebuildAfterTurns: '5',
      }),
    )
    seedSessionTurns(s1, 5)
    // 前置自检：配置真写到文件、库里的 turn_count 也真被拨了（否则「没触发」无法归因）
    expect(readScalar(readConfig(), SESSION_CFG, 'rebuildEnabled')).toBe('true')
    expect(readScalar(readConfig(), SESSION_CFG, 'rebuildTrigger')).toBe('turns')
    expect(readScalar(readConfig(), SESSION_CFG, 'rebuildAfterTurns')).toBe('5')
    const s1Before = queryDb<{ turn_count: number; chat_kind: string; interrupted_at: number | null }>(
      'SELECT turn_count, chat_kind, interrupted_at FROM dasep_employee_session WHERE session_id = ?',
      [s1],
    )
    expect(s1Before[0]?.turn_count, 'turn_count 没拨到 5').toBe(5)
    expect(s1Before[0]?.chat_kind).toBe('chat')
    expect(s1Before[0]?.interrupted_at).toBeNull()

    const rebuilt = await api.chatSend(request, emp.id, '在不在')
    expect(rebuilt.accepted).toBe(true)
    expect(rebuilt.sessionId, '达标了却没换会话（rebuild 没触发）').not.toBe(s1)
    const s2 = rebuilt.sessionId

    // ③ 映射：新会话 active、旧会话归档；rebuild_info 记的是「从哪来、按什么阈值」
    const s2Row = queryDb<{ chat_kind: string; status: string; rebuild_info: string | null }>(
      'SELECT chat_kind, status, rebuild_info FROM dasep_employee_session WHERE session_id = ?',
      [s2],
    )
    expect(s2Row.length, '新会话没落库').toBe(1)
    expect(s2Row[0]?.chat_kind).toBe('chat')
    const info = JSON.parse(s2Row[0]?.rebuild_info ?? '{}') as Record<string, unknown>
    expect(info['from'], 'rebuild_info.from 不是旧会话').toBe(s1)
    expect(info['trigger']).toBe('turns')
    expect(info['threshold'], 'rebuild_info.threshold 应为生效的 rebuildAfterTurns(5)').toBe(5)
    expect(Number(info['turns']), 'rebuild_info.turns 应记下触发时的轮次').toBe(5)

    // ④ 交接是纯锚点：有「【会话已重建】」，**没有**摘要段与档案引用行
    const s2Messages = handoverTexts(s2)
    const handover = s2Messages.find((t) => t.includes('【会话已重建】'))
    expect(handover, '新会话里没有交接文本（deliverText/镜像可能失败）').toBeDefined()
    expect(handover, '交接文本缺锚点段「请这样继续：」').toContain('请这样继续：')
    expect(handover, '默认关摘要却出现了摘要段').not.toContain('【旧会话摘要】')
    expect(handover, '默认关摘要却出现了档案引用行').not.toContain('旧会话档案：会话 id')

    // ⑤ 旧会话档案没被清（重建不清档）
    expect(sessionMessageCount(s1), '重建把旧会话的消息清掉了').toBe(beforeMessages)
  } finally {
    writeConfig(originalConfig)
    expect(readConfig(), 'config.yml 没恢复成原文').toBe(originalConfig)
    await api.removeTeam(request, team.id)
    await disposeEmployee(request, emp.id)
  }
})

test('TC-201 摘要开关打开但模型不可用 → 回退纯锚点（fail-open，不阻断重建）', async ({ request }) => {
  const emp = await createTestEmployee(request, { namePrefix: 'E2E 重建回退' })
  const team = await createTestTeam(request, [emp.id], 'E2E 重建回退群')
  try {
    const first = await api.chatSend(request, emp.id, '在不在')
    const s1 = first.sessionId

    // 全开：rebuildEnabled + rebuildSummaryEnabled（本机无模型 → 摘要必然失败）
    writeConfig(
      withSessionCfg(originalConfig, {
        rebuildEnabled: 'true',
        rebuildTrigger: 'turns',
        rebuildAfterTurns: '5',
        rebuildSummaryEnabled: 'true',
        rebuildSummaryMaxChars: '200',
      }),
    )
    seedSessionTurns(s1, 5)

    const rebuilt = await api.chatSend(request, emp.id, '在不在')
    expect(rebuilt.accepted, '摘要失败把整次投喂挡死了（应 fail-open）').toBe(true)
    expect(rebuilt.sessionId, '摘要失败阻断了重建（应仍换会话）').not.toBe(s1)

    const handover = handoverTexts(rebuilt.sessionId).find((t) => t.includes('【会话已重建】'))
    expect(handover, '重建成功但交接文本缺失（fail-open 该给锚点）').toBeDefined()
    expect(handover, '模型不可用时没回退纯锚点（出现了摘要段）').not.toContain('【旧会话摘要】')
    expect(handover).toContain('请这样继续：')

    // 边界口径（clamp 200~4000）：值本身不影响「失败回退」，只记录到 rebuild_info 无关；
    // 真摘要长度 ≤ 预算需要模型，见文末 fixme。
    const row = queryDb<{ rebuild_info: string | null }>(
      'SELECT rebuild_info FROM dasep_employee_session WHERE session_id = ?',
      [rebuilt.sessionId],
    )
    expect(row[0]?.rebuild_info, '重建没写 rebuild_info').not.toBeNull()
  } finally {
    writeConfig(originalConfig)
    expect(readConfig(), 'config.yml 没恢复成原文').toBe(originalConfig)
    await api.removeTeam(request, team.id)
    await disposeEmployee(request, emp.id)
  }
})

test.fixme('TC-201b 真摘要形态与预算（200~4000 clamp / 12000 输入封顶 / 极短会话跳过）', async () => {
  // 需要能返回固定文本的模型（或注入摘要器桩）：断言「【旧会话摘要】」段出现、摘要 ≤ 预算、
  // 档案引用行带旧 sessionId。无模型时只能验 fail-open 那半边（已在上一条覆盖）。
})

test.fixme('TC-202 rebuild 计费（kind=rebuild-handover，纯锚点不计费）', async () => {
  // 侧信道是 audit 事件：成功摘要 → `memory/summarize` 且 kind='rebuild-handover'；
  // 纯锚点 → 不产生事件。需要先确认 auditList 的返回形状与筛选参数，再接模型剧本。
})
