/**
 * extractPluginSpec 单测 —— 命令文本 → DSH 插件 spec 的归一化纯函数。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractPluginSpec } from '@dasep-ai/common'

test('裸 spec 原样返回', () => {
  assert.deepEqual(extractPluginSpec('@tencent-connect/dsh-qqbot@latest'), {
    kind: 'bare',
    spec: '@tencent-connect/dsh-qqbot@latest',
  })
  assert.deepEqual(extractPluginSpec('lodash'), { kind: 'bare', spec: 'lodash' })
  assert.deepEqual(extractPluginSpec('C:\\Users\\me\\dev\\my-plugin'), { kind: 'bare', spec: 'C:\\Users\\me\\dev\\my-plugin' })
  assert.deepEqual(extractPluginSpec('https://github.com/owner/repo'), { kind: 'bare', spec: 'https://github.com/owner/repo' })
  assert.deepEqual(extractPluginSpec('github:meteornox/deepseek-balance-whale-widget'), {
    kind: 'bare',
    spec: 'github:meteornox/deepseek-balance-whale-widget',
  })
})

test('npm/pnpm/yarn 安装命令提取 spec', () => {
  assert.deepEqual(extractPluginSpec('npm install lodash'), { kind: 'command', tool: 'npm', action: 'install', spec: 'lodash' })
  assert.deepEqual(extractPluginSpec('npm i lodash'), { kind: 'command', tool: 'npm', action: 'install', spec: 'lodash' })
  assert.deepEqual(extractPluginSpec('npm install -g @scope/cli'), { kind: 'command', tool: 'npm', action: 'install', spec: '@scope/cli' })
  assert.deepEqual(extractPluginSpec('pnpm add @scope/pkg'), { kind: 'command', tool: 'pnpm', action: 'install', spec: '@scope/pkg' })
  assert.deepEqual(extractPluginSpec('yarn add github:owner/repo'), { kind: 'command', tool: 'yarn', action: 'install', spec: 'github:owner/repo' })
  // 大小写 / .cmd 后缀
  assert.deepEqual(extractPluginSpec('NPM install lodash'), { kind: 'command', tool: 'npm', action: 'install', spec: 'lodash' })
  assert.deepEqual(extractPluginSpec('pnpm.cmd add lodash'), { kind: 'command', tool: 'pnpm', action: 'install', spec: 'lodash' })
})

test('dsh plugin 命令提取 spec（含 --profile 与 update）', () => {
  assert.deepEqual(extractPluginSpec('dsh plugin --profile web add dsh-plugin'), {
    kind: 'command',
    tool: 'dsh',
    action: 'install',
    spec: 'dsh-plugin',
  })
  assert.deepEqual(extractPluginSpec('dsh plugin --profile web add github:owner/repo'), {
    kind: 'command',
    tool: 'dsh',
    action: 'install',
    spec: 'github:owner/repo',
  })
  assert.deepEqual(extractPluginSpec('dsh plugin --profile web update dsh-plugin'), {
    kind: 'command',
    tool: 'dsh',
    action: 'update',
    spec: 'dsh-plugin',
  })
  assert.deepEqual(extractPluginSpec('dsh plugin add lodash'), { kind: 'command', tool: 'dsh', action: 'install', spec: 'lodash' })
  assert.deepEqual(extractPluginSpec('npx @deepseek-ai/dsh plugin --profile web add lodash'), {
    kind: 'command',
    tool: 'dsh',
    action: 'install',
    spec: 'lodash',
  })
})

test('命令形态但缺 spec → 原样返回（交给 DSH 报错）', () => {
  assert.deepEqual(extractPluginSpec('npm install'), { kind: 'bare', spec: 'npm install' })
  assert.deepEqual(extractPluginSpec('dsh plugin --profile web add'), { kind: 'bare', spec: 'dsh plugin --profile web add' })
  assert.deepEqual(extractPluginSpec(''), { kind: 'bare', spec: '' })
})

test('无关文本原样返回（不静默改写）', () => {
  assert.deepEqual(extractPluginSpec('随便一段文本'), { kind: 'bare', spec: '随便一段文本' })
  assert.deepEqual(extractPluginSpec('git clone https://github.com/owner/repo'), { kind: 'bare', spec: 'git clone https://github.com/owner/repo' })
})
