/**
 * 提示词语料守护测试（`dasep-desktop/data/permission-test-cases.ts`）。
 *
 * 跑法：`pnpm build:common && node --test tests/permission-prompt-corpus.test.ts`
 *
 * 这份语料是给人**手动点检**用的（每格一句可粘贴的提示词），最容易出的问题不是崩溃，
 * 而是**悄悄说错话**：矩阵改了、语料没跟着改，人按语料测就会误判成 bug。所以这里做四件事：
 *
 *   1. **逐格复算**：每个带 `probe` 的 case 用 `decideToolCall()` 按真矩阵重算，
 *      `decision` 与 `expect`、`source` 与 `cell` 必须完全一致；
 *   2. **探针有效性**：probe 的工具名必须在矩阵 `toolGroups` 里登记过（防笔误 →
 *      静默落到 `tools.default`），且判据不得是 `tools.default`；
 *   3. **覆盖完整**：18 类 × 3 档笛卡尔积齐、id 唯一、集合操作覆盖全部类；
 *   4. **md 同步**：`permission-test-prompts.md` 必须等于 `renderPermissionPromptsMd()`，
 *      手改 md 会被拦住（生成命令在报错信息里）。
 */

import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
    configureRoots,
    decideToolCall,
    loadPermissionMatrix,
    resetPermissionMatrixCache,
    type PermissionMatrix,
} from '@dasep-ai/common'

import {
    PERMISSION_BATCH_PROMPTS,
    PERMISSION_CATEGORY_LABELS,
    PERMISSION_DECISION_LABELS,
    PERMISSION_PROMPT_CASES,
    PERMISSION_TEST_CATEGORIES,
    PERMISSION_TEST_MODES,
} from '../dasep-desktop/data/permission-test-cases.ts'
import { renderPermissionPromptsMd } from '../dasep-desktop/data/permission-test-prompts.ts'

/** 仓库根：把配置根指向它，`getConfigRoot()` 即仓库 `config/`（与 permission-matrix.test.ts 同口径）。 */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MD_PATH = join(REPO, 'dasep-desktop', 'data', 'permission-test-prompts.md')

configureRoots({ dataRoot: REPO })
resetPermissionMatrixCache()

after(() => {
    configureRoots({ dataRoot: null })
    resetPermissionMatrixCache()
})

const matrix: PermissionMatrix = loadPermissionMatrix()

const GEN_HINT = '语料变了请跑 `node scripts/gen-permission-prompts.mjs`（= pnpm gen:perm-prompts）重新生成 md。'

describe('提示词语料 · 结构自检', () => {
    it('id 唯一、字段齐全、prompt 非空', () => {
        const ids = new Set<string>()
        for (const c of PERMISSION_PROMPT_CASES) {
            assert.ok(!ids.has(c.id), `id 重复：${c.id}`)
            ids.add(c.id)
            assert.ok(PERMISSION_TEST_MODES.includes(c.mode), `${c.id}: 非法档位 ${c.mode}`)
            assert.ok(
                PERMISSION_TEST_CATEGORIES.includes(c.category),
                `${c.id}: 分类 ${c.category} 不在 PERMISSION_CATEGORY_LABELS 里`,
            )
            assert.ok(
                PERMISSION_DECISION_LABELS[c.expect] !== undefined,
                `${c.id}: 非法期望 ${c.expect}`,
            )
            assert.ok(c.prompt.trim().length >= 8, `${c.id}: prompt 太短/为空`)
            assert.ok(c.cell.trim() !== '', `${c.id}: 缺矩阵判据`)
        }
        assert.equal(ids.size, PERMISSION_PROMPT_CASES.length)
    })

    it('三档 × 全部分类 = 笛卡尔积完整（每格恰好一个 case）', () => {
        for (const mode of PERMISSION_TEST_MODES) {
            for (const category of PERMISSION_TEST_CATEGORIES) {
                const hit = PERMISSION_PROMPT_CASES.filter(
                    (c) => c.mode === mode && c.category === category,
                )
                assert.equal(hit.length, 1, `${mode} / ${category} 的 case 数应为 1，实为 ${hit.length}`)
            }
        }
        assert.equal(
            PERMISSION_PROMPT_CASES.length,
            PERMISSION_TEST_MODES.length * PERMISSION_TEST_CATEGORIES.length,
        )
    })

    it('只有「交围栏」那一格没有探针（其余都要能被引擎复算）', () => {
        const noProbe = PERMISSION_PROMPT_CASES.filter((c) => c.probe === undefined)
        assert.ok(noProbe.length > 0, '至少要有一条 sandbox 格子')
        for (const c of noProbe) {
            assert.equal(c.expect, 'sandbox', `${c.id}: 没有 probe 的 case 只能期望 sandbox`)
        }
    })

    it('集合操作：id 唯一、覆盖的类都在册、期望非空', () => {
        const ids = new Set<string>()
        for (const b of PERMISSION_BATCH_PROMPTS) {
            assert.ok(!ids.has(b.id), `batch id 重复：${b.id}`)
            ids.add(b.id)
            assert.ok(PERMISSION_TEST_MODES.includes(b.mode), `${b.id}: 非法档位`)
            assert.ok(b.prompt.trim().length >= 8, `${b.id}: prompt 太短`)
            assert.ok(b.expect.length > 0, `${b.id}: 期望序列为空`)
            assert.ok(b.covers.length > 0, `${b.id}: covers 为空`)
            for (const cat of b.covers) {
                assert.ok(
                    PERMISSION_TEST_CATEGORIES.includes(cat),
                    `${b.id}: covers 里的 ${cat} 不在分类表里`,
                )
            }
        }
    })

    it('每个分类都至少被一条集合操作覆盖', () => {
        const covered = new Set(PERMISSION_BATCH_PROMPTS.flatMap((b) => [...b.covers]))
        const missing = PERMISSION_TEST_CATEGORIES.filter((c) => !covered.has(c))
        assert.deepEqual(missing, [], `集合操作未覆盖：${missing.join('、')}`)
    })
})

describe('提示词语料 · 与判定引擎逐格一致', () => {
    it('每个 probe 复算出来的决策与判据都与语料声明一致', () => {
        const failures: string[] = []
        for (const c of PERMISSION_PROMPT_CASES) {
            if (c.probe === undefined) continue
            const verdict = decideToolCall(matrix, {
                name: c.probe.name,
                args: c.probe.args ?? {},
                mode: c.mode,
            })
            if (verdict.decision !== c.expect) {
                failures.push(
                    `${c.id}: 期望 ${c.expect}（矩阵 ${c.cell}），引擎给 ${verdict.decision}（${verdict.source}）`,
                )
            } else if (verdict.source !== c.cell) {
                failures.push(`${c.id}: 判据声明 ${c.cell}，引擎给 ${verdict.source}`)
            }
        }
        assert.deepEqual(failures, [], `语料与 config/permission-matrix.json 不一致：\n  ${failures.join('\n  ')}`)
    })

    it('probe 的工具名都登记在矩阵里（防笔误静默落到 tools.default）', () => {
        const registered = new Set(Object.values(matrix.toolGroups).flat())
        for (const c of PERMISSION_PROMPT_CASES) {
            if (c.probe === undefined) continue
            assert.ok(
                registered.has(c.probe.name),
                `${c.id}: 工具名 ${c.probe.name} 未登记在矩阵 toolGroups（会被判成 tools.default）`,
            )
            const verdict = decideToolCall(matrix, {
                name: c.probe.name,
                args: c.probe.args ?? {},
                mode: c.mode,
            })
            assert.notEqual(
                verdict.source,
                'tools.default',
                `${c.id}: 判据落到 tools.default —— 工具名或分组策略有问题`,
            )
        }
    })

    it('「交围栏」的格子：矩阵里确实把路径边界交给了围栏', () => {
        for (const c of PERMISSION_PROMPT_CASES) {
            if (c.expect !== 'sandbox') continue
            const policy = matrix.policy[c.mode]
            assert.ok(policy !== undefined, `${c.id}: 矩阵缺档位 ${c.mode}`)
            assert.equal(
                policy.paths.writeOutsideWorkspace,
                'sandbox',
                `${c.id}: 该档 paths.writeOutsideWorkspace 不是 sandbox`,
            )
            assert.equal(matrix.enforcement?.paths, 'sandbox')
        }
    })
})

describe('提示词语料 · md 是语料的渲染产物', () => {
    it('permission-test-prompts.md 与渲染结果逐字节一致（防手改漂移）', () => {
        const expected = `${renderPermissionPromptsMd()}\n`
        const actual = readFileSync(MD_PATH, 'utf8')
        assert.equal(actual, expected, `md 与语料不一致。${GEN_HINT}`)
    })

    it('md 里能查到每个 case 的 id 对应的提示词（抽查关键格）', () => {
        const md = readFileSync(MD_PATH, 'utf8')
        for (const c of PERMISSION_PROMPT_CASES) {
            assert.ok(md.includes(c.prompt), `md 里找不到 ${c.id} 的提示词：${GEN_HINT}`)
        }
        for (const b of PERMISSION_BATCH_PROMPTS) {
            assert.ok(md.includes(b.prompt), `md 里找不到集合操作 ${b.id} 的提示词：${GEN_HINT}`)
        }
    })
})
