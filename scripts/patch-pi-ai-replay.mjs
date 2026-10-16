/**
 * patch-pi-ai-replay —— 剥离 pi-ai 适配器在「请求序列化」时对历史 thinking 的回传。
 *
 * 背景（2026-10-16 token 成本优化 · 方案 3 历史侧剥离）：
 * 聊天 LLM 走 @deepseek-ai/dsh-llm-pi-ai（pi-ai 适配器）。它把 session 历史里每个 assistant
 * 消息的 reasoning 块序列化成 `{type:"thinking", thinking}` **回传给上游**（lib/index.js 的
 * foreignAssistant），于是历史里存过一次的思考文本会在后续每一轮请求里重复计费 —— 长对话的
 * 隐性 token 大头（deepseek 适配器带 signature 校验、剥离有风险；pi-ai 是纯文本字段、剥离无
 * 副作用，见 replay.ts）。
 *
 * 本脚本在 DSH 进程启动前对 vendor 的**编译产物**（lib/index.js —— package.json `main` 指向
 * 它，运行时真正加载的就是它，不是 src/）做一次**文本补丁**：让 foreignAssistant 跳过
 * reasoning 块（不再 push thinking）。理由与取舍：
 *  - 不动 src/：DSH 运行时加载 lib，改 src 无效；vendor 重新构建会重生成 lib，本脚本每次
 *    启动前幂等重打即可。
 *  - 不动 replayedAssistant：它按「replay state 与原 content 的 index 一一对齐」做校验
 *    （blocks.length !== message.content.length → invalidReplay），剥离会破坏对齐；
 *    且 replayState 只在服务端重放场景存在、占历史比例小。foreignAssistant 覆盖无
 *    replayState 的绝大多数历史消息。
 *  - 幂等：替换后写入标记注释，重复执行直接跳过。
 *  - 失配即 fail-open：vendor 升级/重构导致正则匹配不上 → warn 并退出 0（不阻塞 DSH 启动，
 *    此时回到「thinking 正常回传」的现状，功能不受损）。
 *
 * 生效时机：patch 在 DSH 进程启动前执行（dev-all.js 与 dsh:host 已挂载；已运行的 DSH 实例
 * 需重启后生效）。
 * 开关：`DASEP_STRIP_THINKING=0 node scripts/patch-pi-ai-replay.mjs` 可跳过。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TARGET = join(
  ROOT,
  'vendor',
  'deepseek-harness',
  'packages',
  'llm',
  'llm-pi-ai',
  'lib',
  'index.js',
)
/** 补丁标记：文件里出现它即视为已打补丁（幂等）。 */
const MARKER = '/* dasep: strip assistant thinking (see scripts/patch-pi-ai-replay.mjs) */'
/** foreignAssistant 的 reasoning 分支（lib/index.js 编译产物形态：tab 缩进、未压缩）。 */
const REASONING_PUSH =
  /case "reasoning":\n\s+content\.push\(\{\n\s+type: "thinking",\n\s+thinking: block\.text\n\s+\}\);\n\s+break;/g
const REASONING_PUSH_REPLACEMENT = `case "reasoning": ${MARKER} break;`

/**
 * 执行补丁（幂等、失配 fail-open）。dev-all.js 直接 import 调用；也可独立 `node` 运行。
 * @returns 结构化结果，供调用方决定日志级别。
 */
export function patchPiAiReplay() {
  if (process.env.DASEP_STRIP_THINKING === '0') {
    console.log('[patch-pi-ai-replay] DASEP_STRIP_THINKING=0，跳过（thinking 回传保持现状）')
    return { applied: false, skipped: true }
  }
  if (!existsSync(TARGET)) {
    console.warn(`[patch-pi-ai-replay] 未找到 ${TARGET}（vendor 结构可能已变更）；本次跳过，thinking 回传保持现状`)
    return { applied: false, warn: true }
  }
  const original = readFileSync(TARGET, 'utf8')
  if (original.includes(MARKER)) {
    console.log('[patch-pi-ai-replay] 补丁已生效（幂等跳过）')
    return { applied: true, already: true }
  }
  const next = original.replace(REASONING_PUSH, REASONING_PUSH_REPLACEMENT)
  if (next === original) {
    console.warn(
      `[patch-pi-ai-replay] ${TARGET} 中未匹配到 foreignAssistant 的 reasoning 分支（vendor 可能已升级/被改）；未做任何修改，thinking 回传保持现状`,
    )
    return { applied: false, warn: true }
  }
  writeFileSync(TARGET, next, 'utf8')
  // 回读校验：标记已写入；reasoning case 应仍为 2 处（foreign 的 break 版 + replayed 的
  // return 版 —— 后者刻意不碰）。
  const check = readFileSync(TARGET, 'utf8')
  const reasoningCases = (check.match(/case "reasoning":/g) ?? []).length
  if (!check.includes(MARKER) || reasoningCases !== 2) {
    console.warn(
      `[patch-pi-ai-replay] 补丁写回后校验异常（reasoning case 数=${reasoningCases}）；请人工检查 ${TARGET}`,
    )
    return { applied: true, verifyFailed: true }
  }
  console.log(
    `[patch-pi-ai-replay] 已剥离 pi-ai 请求对历史 thinking 的回传（${TARGET}；reasoning case 保留 ${reasoningCases} 处，replayedAssistant 未动）`,
  )
  return { applied: true }
}

// 独立运行入口（`node scripts/patch-pi-ai-replay.mjs`）。无论成败都退出 0：失配时 DSH 也必须能起。
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  patchPiAiReplay()
}
