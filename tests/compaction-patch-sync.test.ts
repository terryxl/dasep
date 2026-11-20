/**
 * `dasep-desktop/host/compaction-patch-sync.ts` 的手术式改写（#9）。
 *
 * 只测**纯函数**（`readNumbers` / `buildManagedRows` / `replaceManagedRows`）：
 * 真正的读盘 / 写盘 / profile 定位在真机上验（路径依赖用户环境，单测里造假路径没意义）。
 *
 * 为什么这块必须有测试：它改的是 DSH 的 `cordis.patch.yml` —— 写坏一次下次起不来。
 * 所以三条纪律逐条落成断言：
 *   1. 只删被托管的三条 id，**其它行逐字保留**（含 settings 写的模型档案、注释、空行）；
 *   2. 旧块在文件中间 → 原位替换（不挪到末尾）；
 *   3. 参数没变 → `changed=false`（不写盘，也不误报"需要重启"）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildManagedRows, readNumbers, replaceManagedRows } from '../dasep-desktop/host/compaction-patch-sync.ts';

const OLD_BLOCK = [
  '# ── 压缩三件套：顶层装配（2026-11-06 方案 B）──',
  '# 官方 web-app overlay 把这三条顶层 disabled:true（本意搬进 preset），但 dasep preset',
  '# 从未激活 → 压缩从未跑过。这里用 id-targeted 覆盖就地改 base 条目（不是 insert，避免重复 id）。',
  '# config 全部来自「设置 · 通用 · 长会话」；改设置后重跑 dev-all + 重启 DSH 才生效。',
  '- id: compaction-basic',
  '  disabled: false',
  '  config:',
  '    thresholdRatio: 0.8',
  '    headroomTokens: 2048',
  '    maxTokens: 4096',
  '    retainRatio: 0.16',
  '    summarizationProvider: zhipu',
  '    summarizationModel: GLM-4.7-Flash',
  '- id: command-compact',
  '  disabled: false',
  '- id: tool-result-pruner',
  '  disabled: false',
  '  config:',
  '    thresholdChars: 8192',
  '    headChars: 4096',
  '    tailChars: 1024',
].join('\n');

const PATCH_TEXT = [
  '- insert:',
  '    - id: some-plugin',
  '      name: "@deepseek-ai/dsh-some-plugin"',
  '',
  '- id: llm-pi-ai',
  '  config:',
  '    # 用户自己在「设置 · 模型」里加的档案，不能被顺手删掉',
  '    apiKey: abc',
  '',
  OLD_BLOCK,
  '',
  '- id: agent-default-model',
  '  model: intern-s2',
].join('\n');

test('readNumbers：非法/缺失一律回落默认，并按区间夹取', () => {
  assert.deepEqual(readNumbers(undefined), {
    thresholdRatio: 0.8,
    retainRatio: 0.16,
    headroomTokens: 2048,
    maxTokens: 4096,
    retainTokens: 0,
  });
  // 越界夹取 + 非数字回落
  const cleaned = readNumbers({ compactionThresholdRatio: 1.5, maxTokens: '32768', retainTokens: 99999 });
  assert.equal(cleaned.thresholdRatio, 0.95);
  assert.equal(cleaned.maxTokens, 4096); // 字符串不算数 → 回落默认
  assert.equal(cleaned.retainTokens, 16384);
});

test('buildManagedRows：retainTokens>0 时用绝对值盖掉比例', () => {
  const withRatio = buildManagedRows({ ...readNumbers(undefined), maxTokens: 6144 }).join('\n');
  assert.match(withRatio, /^    maxTokens: 6144$/m);
  assert.match(withRatio, /^    retainRatio: 0\.16$/m);

  const withAbs = buildManagedRows({ ...readNumbers(undefined), retainTokens: 2000 }).join('\n');
  assert.match(withAbs, /^    retainTokens: 2000$/m);
  assert.doesNotMatch(withAbs, /retainRatio/);
});

test('replaceManagedRows：只换托管三条，其它顶层行逐字保留', () => {
  const rows = buildManagedRows({ ...readNumbers(undefined), maxTokens: 6144 });
  const next = replaceManagedRows(PATCH_TEXT, rows);
  assert.equal(next.changed, true);
  // 托管值已更新
  assert.match(next.text, /^    maxTokens: 6144$/m);
  // 别的行一个都没少
  assert.match(next.text, /- id: llm-pi-ai/);
  assert.match(next.text, /apiKey: abc/);
  assert.match(next.text, /- id: agent-default-model/);
  assert.match(next.text, /- id: some-plugin/);
  assert.match(next.text, /# 用户自己在「设置 · 模型」里加的档案，不能被顺手删掉/);
  // 托管块只有一个，没有重复插入
  assert.equal(next.text.match(/- id: compaction-basic/g)?.length, 1);
  assert.equal(next.text.match(/- id: command-compact/g)?.length, 1);
  assert.equal(next.text.match(/- id: tool-result-pruner/g)?.length, 1);
  // 没有出现 3 个以上连续换行（空行收敛）
  assert.doesNotMatch(next.text, /\n{3,}/);
});

test('replaceManagedRows：参数相同 → changed=false（幂等，不误报需重启）', () => {
  const rows = buildManagedRows(readNumbers(undefined));
  const next = replaceManagedRows(PATCH_TEXT, rows);
  assert.equal(next.changed, false);
  assert.equal(next.text, PATCH_TEXT);
});

test('replaceManagedRows：文件里没有托管块时追加，不动原有内容', () => {
  const bare = ['- insert:', '    - id: some-plugin', '      name: x', '', '- id: agent-default-model', '  model: m'].join('\n');
  const rows = buildManagedRows(readNumbers(undefined));
  const next = replaceManagedRows(bare, rows);
  assert.equal(next.changed, true);
  assert.match(next.text, /- id: compaction-basic/);
  assert.match(next.text, /- id: agent-default-model/);
  assert.doesNotMatch(next.text, /\n{3,}/);
});
