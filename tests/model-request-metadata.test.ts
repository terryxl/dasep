/**
 * 「复制元数据」里的本次模型请求信息（2026-11-08）。
 *
 * 真源 = DSH `assistant/message` 定稿事件，不是员工配置表里的静态模型字段。
 * 覆盖：运行时 provider/model/usage 提取、流式耗时、一轮多 step 累加、按 seq 索引。
 *
 * 跑法：node --test tests/model-request-metadata.test.ts
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseAssistantMessageEvent,
  mergeModelRequests,
  modelRequestIndexBySeq,
  type MessageModelRequest,
} from '../dasep-common/src/chat/modelRequest.ts'

/** 一条真实形状的定稿帧：带 usage + source + 打包流记录 + 原始 chunk。 */
const sampleEvent = (overrides: Record<string, unknown> = {}) => ({
  type: 'assistant/message',
  seq: 42,
  time: 1000,
  data: {
    turn: 7,
    step: 2,
    message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-chat' } },
    usage: {
      inputTokens: 64,
      outputTokens: 31,
      totalTokens: 2590,
      cacheReadTokens: 2487,
      cacheWriteTokens: 8,
      reasoningTokens: 12,
    },
    stream: [
      { type: 'text-chunks', time0: 1000, index: 0, dt: [120, 180, 200], texts: ['在', '的', '！'] },
      { type: 'chunk', time: 1600, chunk: { type: 'finish' } },
    ],
    ...overrides,
  },
})

describe('parseAssistantMessageEvent', () => {
  it('取的是本次实际调用的 provider/model 与供应商精确 usage', () => {
    const info = parseAssistantMessageEvent(sampleEvent())
    assert.ok(info)
    assert.equal(info.seq, 42)
    assert.equal(info.turn, 7)
    assert.equal(info.request.provider, 'deepseek-official')
    assert.equal(info.request.model, 'deepseek-chat')
    assert.equal(info.request.requests, 1)
    assert.deepEqual(info.request.usage, {
      inputTokens: 64,
      outputTokens: 31,
      totalTokens: 2590,
      cacheReadTokens: 2487,
      cacheWriteTokens: 8,
      reasoningTokens: 12,
    })
    assert.equal(info.request.turn, 7)
    assert.equal(info.request.step, 2)
  })

  it('耗时 = 流记录首帧到末帧的跨度（1000 → 1600）', () => {
    const info = parseAssistantMessageEvent(sampleEvent())
    assert.equal(info?.request.durationMs, 600)
  })

  it('只有 source 没有 usage 也要给模型身份；usage 缺必填字段时不造半截数字', () => {
    const noUsage = parseAssistantMessageEvent(sampleEvent({ usage: undefined, stream: [] }))
    assert.equal(noUsage?.request.provider, 'deepseek-official')
    assert.equal(noUsage?.request.usage, null)
    assert.equal(noUsage?.request.durationMs, null)

    const half = parseAssistantMessageEvent(sampleEvent({ usage: { inputTokens: 64 } }))
    assert.equal(half?.request.usage, null)
  })

  it('非定稿帧 / 空事件体 / 既无 source 也无 usage → null', () => {
    assert.equal(parseAssistantMessageEvent({ type: 'turn/end', data: {} }), null)
    assert.equal(parseAssistantMessageEvent(null), null)
    assert.equal(parseAssistantMessageEvent({ type: 'assistant/message', data: {} }), null)
  })
})

describe('mergeModelRequests', () => {
  it('一轮多 step：usage 累加、requests 计数、模型取最后一次、耗时累加', () => {
    const a = parseAssistantMessageEvent(sampleEvent())!.request
    const b: MessageModelRequest = {
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      requests: 1,
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 10 },
      durationMs: 250,
      turn: 7,
      step: 3,
    }
    const merged = mergeModelRequests(a, b)
    assert.equal(merged.requests, 2)
    assert.equal(merged.provider, 'anthropic')
    assert.equal(merged.model, 'claude-sonnet-4-5')
    assert.equal(merged.step, 3)
    assert.equal(merged.durationMs, 850)
    assert.deepEqual(merged.usage, {
      inputTokens: 164,
      outputTokens: 81,
      totalTokens: 2590,
      cacheReadTokens: 2497,
      cacheWriteTokens: 8,
      reasoningTokens: 12,
    })
  })

  it('两边都没 usage / 都没耗时 → 保持 null，不写 0', () => {
    const bare = (n: number): MessageModelRequest => ({
      provider: null, model: null, requests: 1, usage: null, durationMs: null, turn: n, step: null,
    })
    const merged = mergeModelRequests(bare(1), bare(2))
    assert.equal(merged.usage, null)
    assert.equal(merged.durationMs, null)
  })
})

describe('modelRequestIndexBySeq', () => {
  it('按 seq 索引；流式/乐观条目（seq=null）与非模型帧被跳过', () => {
    const events = [
      { type: 'turn/start', seq: 40, data: { turn: 7 } },
      sampleEvent(),
      { ...sampleEvent(), seq: null },
      { type: 'user/message', seq: 41, data: {} },
    ]
    const index = modelRequestIndexBySeq(events)
    assert.equal(index.size, 1)
    assert.equal(index.get(42)?.model, 'deepseek-chat')
    assert.equal(index.get(41), undefined)
  })

  it('同 seq 重复出现时合并而不是覆盖（requests 累加）', () => {
    const index = modelRequestIndexBySeq([sampleEvent(), sampleEvent()])
    assert.equal(index.get(42)?.requests, 2)
    assert.equal(index.get(42)?.usage?.inputTokens, 128)
  })
})
