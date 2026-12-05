/**
 * 员工协作工具三处契约守卫（2026-11-27 实报回归）。
 *
 * 现象（同一次请求里三件事一起出现）：
 *  - 任务板冒出两条一模一样的汇总主任务 + 一条孤立子任务；
 *  - 员工间协作消息（「[同事消息·X] …」）出现在某个员工的**单聊**面板，群里看不到；
 *  - 管家/员工反复播报「协作工具全部 schema 错误 / 暂时不可用 / 请人工给数据」。
 *
 * 根因是同一条因果链：
 *  ① `textOutput()` 声明 `schema:{type:'object'}`，但协作工具 `execute` 绝大多数返回**字符串**
 *     （`已汇报：…` / `已派发 5 个任务…`），只有 `toolError()` 返回对象。DSH
 *     `pipeline.ts#createSuccessResult` 会拿 `output.schema` 校验 **execute 的返回值**（不是
 *     render 的输出），字符串一律命中 `json-schema.ts` 的 `"value" must be an object` →
 *     `contracts.ts#ToolOutputError` 包装成 `tool "X" returned invalid output` 回灌模型。
 *     工具其实执行成功了，模型却以为全挂 → 反复重试 `task_assign`（每次都真的建一批任务）
 *     → 重复主任务 + 文件工具兜底 + 向人索要数据。
 *  ② `teammate_message` 走 `mailbox.send` → `sendChat` 投进收件员工**单聊主线**，而回复
 *     回写只放行 team/task 会话 → 协作消息与对方整轮思考/回复全落在私聊面板，群里没有。
 *
 * 修法（均在 dasep-modules/dasep-employee 自有侧，vendor 只读未动）：
 *  ① textOutput 改 `oneOf:[string, object]`；vendor 静态/运行时都支持（type 数组被拒）。
 *  ② task_assign 加「同会话 + 完全相同 tasks」时间窗幂等（recentAssigns）。
 *  ③ mailbox.send 加可选 teamId：群内协作走 sendTeamChat + 写群时间线；teammate_message
 *     按当前会话维度解析团队（与群提示词同源，多群不串群），recoverPending 带 teamId 还原群路径。
 *
 * 跑法：node --test tests/employee-collab-tool-output-contract.test.mjs
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  assertSupportedJsonSchema,
  validateJsonSchemaValue,
} from '../vendor/deepseek-harness/packages/core/tools/src/json-schema.ts'

const SRC = readFileSync(
  new URL('../dasep-modules/dasep-employee/backend/src/employee-collab-tools.ts', import.meta.url),
  'utf8',
)
const MAILBOX_SRC = readFileSync(
  new URL('../dasep-modules/dasep-employee/backend/src/employee-mailbox-service.ts', import.meta.url),
  'utf8',
)

/** 与源码 textOutput() 完全同构的 schema；下面的静态断言保证二者不漂移。 */
const SCHEMA = {
  oneOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }],
}

describe('员工协作工具输出契约（value must be an object 回归）', () => {
  it('textOutput() 用 oneOf 放行 string + object，源码不得退回单一 {type:object}', () => {
    const start = SRC.indexOf('function textOutput(')
    assert.ok(start > 0, '找不到 textOutput 定义')
    const body = SRC.slice(start, start + 800)
    assert.match(body, /oneOf:\s*\[/, 'textOutput 必须声明 oneOf')
    assert.match(body, /\{\s*type:\s*'string'\s*\}/, 'oneOf 必须含 string 分支')
    assert.match(body, /\{\s*type:\s*'object',\s*additionalProperties:\s*true\s*\}/, 'oneOf 必须含 object 分支')
    assert.doesNotMatch(body, /schema:\s*\{\s*type:\s*'object'/, '不得退回旧的单一 object schema')
    // render 仍要能处理两种值（模型可见文本零变化）
    assert.match(body, /typeof value === 'string' \? value : JSON\.stringify\(value\)/)
  })

  it('oneOf schema 通过 DSH 静态注册校验；type 数组确实被拒（注释里的判据）', () => {
    assert.doesNotThrow(() => assertSupportedJsonSchema(SCHEMA))
    assert.throws(
      () => assertSupportedJsonSchema({ type: ['string', 'object'] }),
      /single type/i,
    )
  })

  it('execute 返回字符串 / 对象都合法，不再 value must be an object', () => {
    assert.deepEqual(validateJsonSchemaValue(SCHEMA, '已派发 5 个任务：…'), [])
    assert.deepEqual(validateJsonSchemaValue(SCHEMA, '已汇报：本周菜单已定稿'), [])
    assert.deepEqual(validateJsonSchemaValue(SCHEMA, { ok: false, error: 'x' }), [])
  })

  it('旧 {type:object} 复现实报报错；非 string/object 仍拒（不会放水）', () => {
    assert.deepEqual(
      validateJsonSchemaValue({ type: 'object', additionalProperties: true }, '已汇报：…'),
      ['"value" must be an object'],
    )
    assert.ok(validateJsonSchemaValue(SCHEMA, 123).length > 0)
    assert.ok(validateJsonSchemaValue(SCHEMA, null).length > 0)
  })

  it('全部协作工具统一走 textOutput()，不另写裸 schema', () => {
    // 只数调用点：源码里还有一处 `output: { schema: JsonSchemaNode; render... }` 是
    // EmployeeCollabToolDefinition 的**类型声明**，不能按 `output:` 宽匹配把它算进来。
    const toolOutputs = SRC.match(/output:\s*textOutput\(\)/g) ?? []
    assert.ok(toolOutputs.length >= 19, `协作工具数应 >=19，实际 ${toolOutputs.length}`)
    assert.doesNotMatch(SRC, /schema:\s*\{\s*type:\s*'object'\s*,\s*additionalProperties:\s*true\s*\}/, '不得再出现旧的单一 object schema')
  })
})

describe('派活幂等（防止重试建出多个主任务）', () => {
  // 2026-11-30 起改为「落库级 sourceKey」幂等（进程内窗口重启即失效，挡不住重启后重试）。
  it('task_assign 用落库 sourceKey 去重，命中后直接返回首次结果', () => {
    assert.match(SRC, /assignBatchKey/, '缺批次指纹函数')
    assert.match(SRC, /findBySourceKey/, '缺幂等回查')
    assert.match(SRC, /task_assign 幂等命中/, '缺命中日志（应直接返回首次结果而非再次落板）')
    assert.match(SRC, /sourceKey:\s*`assign:/, '建单时必须写 sourceKey')
  })
})

describe('协作消息进群（不落在单聊）', () => {
  it('mailbox.send 支持可选 teamId，群路径走 sendTeamChat + 写群时间线', () => {
    assert.match(MAILBOX_SRC, /send\(fromId: string, toId: string, message: string, teamId\?: string\)/)
    assert.match(MAILBOX_SRC, /deliverTeam\(/)
    assert.match(MAILBOX_SRC, /deps\.sessions\.sendTeamChat\(/)
    // 群时间线落库：senderKind=employee + teamId
    assert.match(MAILBOX_SRC, /teamId: team,/)
  })

  it('recoverPending 带 teamId 还原群路径，不退化成单聊', () => {
    assert.match(MAILBOX_SRC, /payload\.teamId/)
    assert.match(MAILBOX_SRC, /teamId !== ''\s*\?\s*deliverTeam\(/)
  })

  it('teammate_message 按当前会话维度解析团队并透传，多群不串群', () => {
    assert.match(SRC, /mailbox\.send\(emp\.id, to\.id, content, teamId\)/)
    assert.match(SRC, /sessionDimOf\(exec\)/, '必须按当前会话维度取群，不能猜')
    assert.match(SRC, /dim\.chatKind === 'task'/, 'task 会话要反查任务所属团队')
    assert.match(SRC, /common\.length === 1/, '单聊兜底只在唯一共同团队时进群，多个不猜')
  })
})
