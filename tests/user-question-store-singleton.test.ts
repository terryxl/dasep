/**
 * 问询共享表「进程级真单例」回归（2026-12-09）。
 *
 * 事故：群聊「选择负责人 / 创建员工」选择框从未弹出；同时「真人点了添加权限却没写库」
 * 「模型问询里选了创建员工、chooser 又弹一张框并派给别人」反复出现。根因是 DSH 用
 * `node --import tsx/esm` 加载 host/*.ts 源码、模块后端走 `import(fileURL)` 原生 ESM，
 * 再加 pnpm 软链 + `--preserve-symlinks`，同一个 `@dasep-ai/common` 被加载成多份实例，
 * 模块级 `const pending = new Map()` 分裂成多张表：chooser 挂 A 表、dasep-tools 读 B 表。
 *
 * 本测试用 `--preserve-symlinks` 起子进程，显式从**两条不同软链路径** import common，
 * 锁死修复后的三个不变量：
 *   ① 两侧确实是**不同模块实例**（instanceTag 不同 / 导出函数引用不相等）——保证测试
 *      真的复现了分裂场景，而不是在单实例上自欺；
 *   ② 但 `storeTag` 相同（状态挂在 globalThis 上，与实例数解耦）；
 *   ③ A 侧挂起的问询，B 侧 `listPendingUserQuestions()` 能读到，且 B 侧 respond 能
 *      把 A 侧那张卡的 Promise settle 掉 —— 这正是「前端能看见并答掉 chooser 卡」的
 *      最小闭环。settledHooks / lastAnswers 同理被这份状态覆盖。
 *
 * 跑法：`node --test tests/user-question-store-singleton.test.ts`
 * （依赖 dasep-common 已 `tsc -p` 真编 dist；本测试只读 dist，不触发构建）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 子进程探针：ESM 顶层 await，从两条软链路径各加载一份 common。 */
const PROBE = `
const a = await import('./dasep-core/node_modules/@dasep-ai/common/dist/index.js');
const b = await import('./dasep-modules/dasep-employee/backend/node_modules/@dasep-ai/common/dist/index.js');
const da = a.getUserQuestionStoreDiagnostics();
const db = b.getUserQuestionStoreDiagnostics();
const lines = [];
lines.push('sameStoreTag=' + (da.storeTag === db.storeTag));
lines.push('differentInstanceTag=' + (da.instanceTag !== db.instanceTag));
lines.push('sameListFn=' + (a.listPendingUserQuestions === b.listPendingUserQuestions));
// 同一 sessionId，A 侧挂卡（当作后端 chooser），B 侧读（当作 dasep-tools 前端轮询通道）。
const p = a.askUserQuestion({
  sessionId: 'singleton-probe',
  questions: [{ id: 'q1', question: 'probe', options: [{ label: 'ok' }] }],
  timeoutMs: 3000,
});
const seen = b.listPendingUserQuestions().filter((v) => v.sessionId === 'singleton-probe');
lines.push('seenByOtherInstance=' + seen.length);
if (seen.length > 0) {
  const r = b.respondUserQuestion(seen[0].id, {
    answers: [{ id: 'q1', selected: ['ok'], custom: '' }],
  });
  lines.push('respondOk=' + r.ok);
  const ans = await p;
  lines.push('settledSelected=' + (ans?.answers[0]?.selected[0] ?? 'null'));
  // 真实作答会写 lastAnswers；B 侧（另一实例）也必须能读到。
  lines.push('lastAnswerVisible=' + (b.didUserChooseCreateEmployee ? 'api-ok' : 'api-missing'));
  const db2 = b.getUserQuestionStoreDiagnostics();
  lines.push('lastAnswerSessions=' + JSON.stringify(db2.lastAnswerSessions));
} else {
  p.then(() => {}).catch(() => {});
}
// 挂一个 settledHook（模拟模块后端注册「确认后写权限」），再由 B 侧 finish 触发。
let hookFired = false;
a.setUserQuestionSettledHook(() => { hookFired = true; });
const p2 = b.askUserQuestion({
  sessionId: 'hook-probe',
  questions: [{ id: 'q2', question: 'hook' }],
  timeoutMs: 3000,
});
const seen2 = a.listPendingUserQuestions().filter((v) => v.sessionId === 'hook-probe');
if (seen2.length > 0) {
  a.respondUserQuestion(seen2[0].id, { answers: [{ id: 'q2', selected: [], custom: '' }] });
  await p2;
}
lines.push('crossInstanceHookFired=' + hookFired);
console.log('@@' + lines.join('|') + '@@');
`

function runProbe(): Record<string, string> {
    const out = execFileSync(
        process.execPath,
        ['--preserve-symlinks', '--input-type=module', '-e', PROBE],
        { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
    )
    const m = /@@([^@]+)@@/.exec(out)
    assert.ok(m !== null, `探针未输出标记行：${out}`)
    const result: Record<string, string> = {}
    for (const seg of m[1]!.split('|')) {
        const i = seg.indexOf('=')
        if (i > 0) result[seg.slice(0, i)] = seg.slice(i + 1)
    }
    return result
}

test('多实例分裂场景下，问询共享表仍是同一份（globalThis 真单例）', () => {
    const r = runProbe()

    // ① 测试确实复现了「两份模块实例」，否则断言没有意义。
    assert.equal(r.sameListFn, 'false', 'preserve-symlinks 下两条软链路径应加载出不同模块实例')
    assert.equal(r.differentInstanceTag, 'true', '两份实例的 instanceTag 应不同')

    // ② 但状态对象（storeTag）必须唯一 —— 这是修复的核心。
    assert.equal(r.sameStoreTag, 'true', '两侧 storeTag 必须一致：状态挂在 globalThis 上')

    // ③ A 侧挂卡 → B 侧可见、可答、能 settle A 侧 Promise。
    assert.equal(r.seenByOtherInstance, '1', 'A 侧挂起的问询，B 侧 pending 列表必须看得到')
    assert.equal(r.respondOk, 'true', 'B 侧应能消费 A 侧挂起的卡')
    assert.equal(r.settledSelected, 'ok', 'B 侧作答必须 settle 掉 A 侧等待的 Promise')

    // ④ 真实作答写入的 lastAnswers 跨实例可见（didUserChooseCreateEmployee 依赖它）。
    assert.match(r.lastAnswerSessions ?? '', /singleton-probe/, 'lastAnswers 必须跨实例共享')

    // ⑤ settledHooks 跨实例触发（「确认后写权限」钩子依赖它）。
    assert.equal(r.crossInstanceHookFired, 'true', 'A 侧注册的收口钩子必须能被 B 侧 finish 触发')
})

/** approval-store 探针：同款多实例分裂下，5 个容器也必须共享（只改声明处的加固）。 */
const APPROVAL_PROBE = `
const a = await import('./dasep-core/node_modules/@dasep-ai/common/dist/index.js');
const b = await import('./dasep-modules/dasep-employee/backend/node_modules/@dasep-ai/common/dist/index.js');
const lines = [];
lines.push('sameModule=' + (a.isHeadlessSession === b.isHeadlessSession));
// ① 员工后端 dist 侧登记无 UI 会话 → host answerer 侧必须读得到（否则授权条 120s 就超时）。
a.markHeadlessSession('probe-headless');
lines.push('headlessVisible=' + b.isHeadlessSession('probe-headless'));
// ② skill-guard 侧登记策略询问 → answerer 侧取出，作用域不判错。
a.registerPolicyAsk('probe-call', 's1', 'tools.webFetch');
const taken = b.takePolicyAsk('probe-call');
lines.push('policyAskVisible=' + (taken !== undefined && taken.grantKey === 'tools.webFetch'));
// ③ A 侧（answerer）挂授权条 → B 侧（dasep-tools 轮询）可见、可决、能 settle A 侧 Promise。
const p = a.askForApproval({ sessionId: 'probe-approval', toolName: 'write', reason: 'probe', timeoutMs: 3000 });
const seen = b.listPendingApprovals('probe-approval');
lines.push('approvalVisible=' + seen.length);
if (seen.length > 0) {
  const res = b.respondApproval(seen[0].id, true);
  lines.push('approvalRespondOk=' + res.ok);
  lines.push('approvalSettled=' + await p);
}
// ④ 「始终允许」写会话记忆 → 另一侧 hasGrant 立即命中（否则用户点了也免不了弹）。
const p2 = a.askForApproval({
  sessionId: 'probe-grant', toolName: 'write', reason: 'probe',
  scope: 'turn', grantKey: 'tools.write', timeoutMs: 3000,
});
const seen2 = b.listPendingApprovals('probe-grant');
if (seen2.length > 0) {
  b.respondApproval(seen2[0].id, true, undefined, 'session');
  await p2;
}
lines.push('grantVisible=' + a.hasGrant('probe-grant', 'tools.write'));
console.log('@@' + lines.join('|') + '@@');
`

function runApprovalProbe(): Record<string, string> {
    const out = execFileSync(
        process.execPath,
        ['--preserve-symlinks', '--input-type=module', '-e', APPROVAL_PROBE],
        { cwd: ROOT, encoding: 'utf8', timeout: 20_000 },
    )
    const m = /@@([^@]+)@@/.exec(out)
    assert.ok(m !== null, `approval 探针未输出标记行：${out}`)
    const result: Record<string, string> = {}
    for (const seg of m[1]!.split('|')) {
        const i = seg.indexOf('=')
        if (i > 0) result[seg.slice(0, i)] = seg.slice(i + 1)
    }
    return result
}

test('多实例分裂场景下，授权 store 的 5 个容器仍是同一份（globalThis 真单例）', () => {
    const r = runApprovalProbe()

    assert.equal(r.sameModule, 'false', '两条软链路径应加载出不同模块实例')
    assert.equal(r.headlessVisible, 'true', '无 UI 会话登记必须跨实例可见')
    assert.equal(r.policyAskVisible, 'true', '策略询问登记必须跨实例可消费')
    assert.equal(r.approvalVisible, '1', 'A 侧挂起的授权条，B 侧 pending 必须看得到')
    assert.equal(r.approvalRespondOk, 'true', 'B 侧应能消费 A 侧挂起的授权条')
    assert.equal(r.approvalSettled, 'allowed-once', 'B 侧裁决必须 settle 掉 A 侧 Promise')
    assert.equal(r.grantVisible, 'true', '「始终允许」写的授权记忆必须跨实例可读')
})
