#!/usr/bin/env node
/**
 * 生成 `dasep-desktop/data/permission-test-prompts.md`（三档权限提示词测试语料）。
 *
 * 语料真源是 `dasep-desktop/data/permission-test-cases.ts`，本脚本只负责渲染落盘；
 * 谁手改了 md，`tests/permission-prompt-corpus.test.ts` 会比对并报错。
 *
 * 用法：`node scripts/gen-permission-prompts.mjs`（= `pnpm gen:perm-prompts`）
 */

import { writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { renderPermissionPromptsMd } from '../dasep-desktop/data/permission-test-prompts.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')
const target = join(repo, 'dasep-desktop', 'data', 'permission-test-prompts.md')

const md = `${renderPermissionPromptsMd()}\n`
writeFileSync(target, md, 'utf8')

const shown = relative(repo, target).replace(/\\/g, '/')
console.log(`已生成 ${shown}（${md.length} 字节，${md.split('\n').length - 1} 行）`)
