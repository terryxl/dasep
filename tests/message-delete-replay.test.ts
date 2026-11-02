/**
 * 回归守护：消息删除（surface replace）必须在**所有重放路径**上生效。
 *
 * 背景（2026-11-02 用户反馈「删除消息后，跳到别的页面，再回来又出现了」）：
 *   DSH 会话是追加式日志，「删除消息」= 追加 `system/message` + `surfaceOp:{op:'replace'}`
 *   把目标节点从 surface 移除（host/dasep-message-delete.ts）。
 *   增量路径（follow 事件到达）会就地剔除视图条目，但**快照 / 翻页 / 缺口补拉**是把
 *   历史事件整段重放成消息列表 —— 重放里既有被删消息的原事件、又有替换事件，若不做区间
 *   过滤，被删的消息会在「切走再回来」时复活。
 *
 * 本测试是源码扫描（与 tests/task-timeline-audit.test.ts 同款做法）：
 *   - 三条重放路径都必须调用 dropReplaced(...) 过滤；
 *   - 过滤区间必须来自 collectReplaceRanges(...)（单一实现，避免三处各写一套）。
 *
 * 注意：这里守的是**结构契约**，不是行为 —— 行为验证交给真人 UI 用例 TC-116 / TC-117。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const HOOK = join(here, '..', 'dasep-component', 'src', 'chat-view', 'components', 'chat', 'useChatSession.ts')

const source = readFileSync(HOOK, 'utf8')

test('重放路径：collectReplaceRanges / dropReplaced 各只有一处实现', () => {
  assert.equal(
    source.match(/function collectReplaceRanges\(/g)?.length ?? 0,
    1,
    'collectReplaceRanges 应只有一处定义（避免三处各写一套区间解析）',
  )
  assert.equal(
    source.match(/function dropReplaced\(/g)?.length ?? 0,
    1,
    'dropReplaced 应只有一处定义',
  )
})

test('三条重放路径（快照 / 翻页 / 缺口补拉）都必须应用 replace 区间过滤', () => {
  const calls = source.match(/dropReplaced\(/g) ?? []
  // 1 处函数定义 + 3 处调用（snapshot / loadMore / repairGap）
  assert.equal(calls.length, 4, `dropReplaced 调用点应为 3 处（实际 ${calls.length - 1} 处）`)

  const ranges = source.match(/collectReplaceRanges\(/g) ?? []
  assert.equal(ranges.length, 4, `collectReplaceRanges 调用点应为 3 处（实际 ${ranges.length - 1} 处）`)
})

test('重放路径的过滤不允许手写 seq 区间判断', () => {
  // 区间语义只在 dropReplaced 内实现；别处出现 `>= r.start && ... <= r.end` 视为绕过统一实现。
  const inline = source.match(/>=\s*r\.start\s*&&/g) ?? []
  assert.equal(inline.length, 1, 'seq 落在区间内的判断只应出现在 dropReplaced 内')
})
