/**
 * 数字员工 E2E · §25 IM 绑定（TC-148 / TC-149）
 *
 * 覆盖**绑定与解析的服务端口径**：默认档按名字/昵称直达员工、绑定后强制落目标、
 * 解绑回到名字匹配、绑定群聊返回团队、同 key 改绑要显式 takeover、悬空目标被拒、解绑幂等。
 *
 * 不覆盖（留档）：真机扫码连 QQ / 微信、外部消息真的入站进群时间线 —— 要真人扫码 + 外部通道，
 * 见 `e2e/README.md`「IM」一类前置说明；这里不伪造入站消息。
 */
import { expect, test, type APIRequestContext } from '@playwright/test'
import { createTestEmployee, createTestTeam, disposeEmployee, rpc, rpcExpectFail, uniqueName } from './support/dasep'

interface ResolvedWire {
  kind: 'employee' | 'team'
  id: string
  name: string
  matchedBy: 'binding' | 'name'
}

interface BindingWire {
  id: string
  channel: 'wechat' | 'qq'
  externalKey: string
  chatType: 'dm' | 'group'
  targetKind: 'employee' | 'team'
  targetId: string
}

/** `dasep-im` 未启用时 imBridgeStore 为空，绑定类方法统一抛「IM 桥接未装配」——这种环境直接 skip。 */
async function imAvailable(request: APIRequestContext): Promise<boolean> {
  try {
    await rpc<BindingWire[]>(request, 'imBindings', {})
    return true
  } catch (err) {
    if (String(err).includes('未装配')) return false
    throw err
  }
}

test('TC-148 默认档按名字直达员工；绑定后强制落该员工；解绑回到引导', async ({ request }) => {
  test.skip(!(await imAvailable(request)), 'IM 桥接未装配（dasep-im 模块未启用）')

  const emp = await createTestEmployee(request, { namePrefix: 'E2E点名直达' })
  const externalKey = uniqueName('qq-e2e-default')

  // ① 默认档（无绑定）：文本里带名字 / 昵称 → 直达该员工（裸称呼即可，不需要 @）
  const byName = await rpc<ResolvedWire | null>(request, 'imResolveText', {
    channel: 'qq',
    externalKey,
    text: `${emp.name}，帮我整理一下今天的待办`,
  })
  expect(byName?.kind, '带名字的外部消息没解析到员工').toBe('employee')
  expect(byName?.id, '解析到了别的员工').toBe(emp.id)
  expect(byName?.matchedBy, '默认档应走名字匹配').toBe('name')

  // ② 一个都匹配不上 → null（调用方据此回引导文案，而不是随便塞给某个人）
  const none = await rpc<ResolvedWire | null>(request, 'imResolveText', {
    channel: 'qq',
    externalKey,
    text: '今天天气怎么样',
  })
  expect(none, '匹配不上却解析出了目标').toBeNull()

  // ③ 绑定到该员工 → 文本不含名字也落他，matchedBy='binding'
  const binding = await rpc<BindingWire>(request, 'imBind', {
    channel: 'qq',
    externalKey,
    targetKind: 'employee',
    targetId: emp.id,
  })
  expect(binding.targetKind).toBe('employee')
  expect(binding.targetId).toBe(emp.id)
  expect(binding.chatType, '单聊绑定默认应落 dm').toBe('dm')

  const byBinding = await rpc<ResolvedWire | null>(request, 'imResolveText', {
    channel: 'qq',
    externalKey,
    text: '帮我整理今天的待办',
  })
  expect(byBinding?.matchedBy, '已绑定却仍按名字匹配').toBe('binding')
  expect(byBinding?.id).toBe(emp.id)

  // ④ 解绑 → 回到名字匹配（这条消息没喊名字 → null，即回引导文案）
  expect((await rpc<{ removed: boolean }>(request, 'imUnbind', { id: binding.id })).removed, '解绑失败').toBe(true)
  const afterUnbind = await rpc<ResolvedWire | null>(request, 'imResolveText', {
    channel: 'qq',
    externalKey,
    text: '帮我整理今天的待办',
  })
  expect(afterUnbind, '解绑后仍在走旧绑定').toBeNull()

  // 解绑幂等
  expect((await rpc<{ removed: boolean }>(request, 'imUnbind', { id: binding.id })).removed).toBe(false)

  await disposeEmployee(request, emp.id)
})

test('TC-149 绑定群聊后消息落群；同 key 改绑要 takeover、悬空目标被拒、解绑幂等', async ({ request }) => {
  test.skip(!(await imAvailable(request)), 'IM 桥接未装配（dasep-im 模块未启用）')

  const emp = await createTestEmployee(request, { namePrefix: 'E2E群里接手' })
  const emp2 = await createTestEmployee(request, { namePrefix: 'E2E群里改绑' })
  const team = await createTestTeam(request, [emp.id, emp2.id], 'E2E绑定群')
  const externalKey = uniqueName('qq-e2e-group')

  // ① 绑定群聊 → 外部消息解析到「团队」（入群时间线，而不是某个员工单聊）
  const binding = await rpc<BindingWire>(request, 'imBind', {
    channel: 'qq',
    externalKey,
    targetKind: 'team',
    targetId: team.id,
    chatType: 'group',
  })
  expect(binding.targetKind, '群绑定没落成 team').toBe('team')
  expect(binding.chatType, '群绑定没落成 group').toBe('group')

  const toTeam = await rpc<ResolvedWire | null>(request, 'imResolveText', {
    channel: 'qq',
    externalKey,
    text: '大家看下这个需求怎么拆',
  })
  expect(toTeam?.kind, '绑定群后消息没落群').toBe('team')
  expect(toTeam?.id).toBe(team.id)

  // ② 同一个外部会话键改绑到别的员工：默认拒绝（否则等于零成本劫持）
  const takeoverErr = await rpcExpectFail(request, 'imBind', {
    channel: 'qq',
    externalKey,
    targetKind: 'employee',
    targetId: emp2.id,
  })
  expect(takeoverErr, '同 key 改绑没要求显式接管').toContain('显式确认接管')

  // ③ 显式 takeover=true 才允许改绑
  const rebound = await rpc<BindingWire>(request, 'imBind', {
    channel: 'qq',
    externalKey,
    targetKind: 'employee',
    targetId: emp2.id,
    takeover: true,
  })
  expect(rebound.targetKind).toBe('employee')
  expect(rebound.targetId).toBe(emp2.id)
  const toEmp = await rpc<ResolvedWire | null>(request, 'imResolveText', { channel: 'qq', externalKey, text: '' })
  expect(toEmp?.id, '接管后没指向新目标').toBe(emp2.id)

  // ④ 悬空目标（员工不存在）必须被拒，别留一条指向空气的绑定
  const ghostErr = await rpcExpectFail(request, 'imBind', {
    channel: 'qq',
    externalKey: `${externalKey}-ghost`,
    targetKind: 'employee',
    targetId: 'E2E-ghost-不存在的员工',
  })
  expect(ghostErr, '绑定不存在的员工没被拒').toContain('绑定目标员工不存在')

  // ⑤ 非法通道 / 非法目标类型：参数校验
  await rpcExpectFail(request, 'imBind', { channel: 'telegram', externalKey, targetKind: 'employee', targetId: emp.id })
  await rpcExpectFail(request, 'imBind', { channel: 'qq', externalKey: `${externalKey}-x`, targetKind: 'robot', targetId: emp.id })

  // ⑥ 解绑：removed=true，再解绑幂等 false
  expect((await rpc<{ removed: boolean }>(request, 'imUnbind', { id: rebound.id })).removed).toBe(true)
  const after = await rpc<ResolvedWire | null>(request, 'imResolveText', { channel: 'qq', externalKey, text: '' })
  expect(after, '解绑后绑定仍在生效').toBeNull()

  await rpc(request, 'teamRemove', { id: team.id })
  await disposeEmployee(request, emp.id)
  await disposeEmployee(request, emp2.id)
})
