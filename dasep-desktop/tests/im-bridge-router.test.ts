/**
 * S25 IM 桥接 —— 路由纯函数测试（dasep-core/src/im-bridge/router.ts）。
 * 覆盖：回环保护（自己账号丢弃）、员工 dm 路由、团队 group 路由、无绑定引导、
 * 绑定类型与会话形态不匹配回落引导、非本 bot 消息正常路由。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { routeImMessage, guidanceText, isSelfAccount } from '@dasep-ai/core'
import type { ImBindingWire, ImBridgeInboundMessage } from '@dasep-ai/common'

/** 员工绑定（微信 dm：externalKey = 对端用户 id）。 */
const EMP_BINDING: ImBindingWire = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  channel: 'wechat',
  externalKey: 'wx_openid_1001',
  chatType: 'dm',
  targetKind: 'employee',
  targetId: '11111111-1111-4111-8111-111111111111',
  userId: 'user:local',
  createdAt: 1,
}

/** 团队绑定（QQ group：externalKey = 群标识 channel_id）。 */
const TEAM_BINDING: ImBindingWire = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  channel: 'qq',
  externalKey: 'qq_group_2001',
  chatType: 'group',
  targetKind: 'team',
  targetId: '33333333-3333-4333-8333-333333333333',
  userId: 'user:local',
  createdAt: 1,
}

function msg(partial: Partial<ImBridgeInboundMessage>): ImBridgeInboundMessage {
  return {
    channel: 'qq',
    chatType: 'dm',
    chatId: 'chat-x',
    fromUserId: 'user-y',
    text: '你好',
    messageId: 'm1',
    raw: {},
    ...partial,
  }
}

test('回环保护：消息来自本 bot 自己账号 → drop（私聊与群聊均丢弃）', () => {
  const own = ['bot_app_id']
  const m = msg({ chatType: 'dm', fromUserId: 'bot_app_id' })
  assert.equal(isSelfAccount(m, own), true)
  assert.equal(routeImMessage(m, EMP_BINDING, own).kind, 'drop')
  const g = msg({ chatType: 'group', chatId: 'bot_app_id' })
  assert.equal(routeImMessage(g, TEAM_BINDING, own).kind, 'drop')
})

test('回环保护：无自己账号集合时不误杀外部消息', () => {
  assert.equal(isSelfAccount(msg({ fromUserId: 'user-y' }), []), false)
})

test('员工 dm：有绑定 → 路由到员工（externalKey = fromUserId）', () => {
  const m = msg({ chatType: 'dm', fromUserId: 'wx_openid_1001', text: '帮我写个推广文案' })
  const d = routeImMessage(m, EMP_BINDING, [])
  assert.equal(d.kind, 'employee')
  if (d.kind === 'employee') {
    assert.equal(d.employeeId, EMP_BINDING.targetId)
    assert.equal(d.externalKey, 'wx_openid_1001')
  }
})

test('团队 group：有绑定 → 路由到团队（externalKey = chatId）', () => {
  const m = msg({ chatType: 'group', chatId: 'qq_group_2001', text: '本周线下活动安排？' })
  const d = routeImMessage(m, TEAM_BINDING, [])
  assert.equal(d.kind, 'team')
  if (d.kind === 'team') {
    assert.equal(d.teamId, TEAM_BINDING.targetId)
    assert.equal(d.externalKey, 'qq_group_2001')
  }
})

test('无绑定 → guidance（不路由到任何目标）', () => {
  const m = msg({ chatType: 'dm', text: '在吗' })
  const d = routeImMessage(m, undefined, [])
  assert.equal(d.kind, 'guidance')
  if (d.kind === 'guidance') assert.equal(d.reason, 'no-binding')
})

test('绑定形态不匹配（dm 绑团队 / group 绑员工）→ 回落 guidance', () => {
  const dmToTeam = msg({ chatType: 'dm', fromUserId: 'u1' })
  assert.equal(routeImMessage(dmToTeam, TEAM_BINDING, []).kind, 'guidance')
  const groupToEmp = msg({ chatType: 'group', chatId: 'g1' })
  assert.equal(routeImMessage(groupToEmp, EMP_BINDING, []).kind, 'guidance')
})

test('引导文案：私聊与群聊均有明确操作指引', () => {
  const dm = guidanceText('wechat', 'dm')
  const group = guidanceText('qq', 'group')
  assert.match(dm, /绑定/)
  assert.match(group, /绑定/)
})
