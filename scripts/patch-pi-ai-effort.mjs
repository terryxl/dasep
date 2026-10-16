/**
 * patch-pi-ai-effort —— pi-ai 适配器「reasoning effort 不支持」降级补丁。
 *
 * 背景（2026-10-16）：
 * 聊天 LLM 走 @deepseek-ai/dsh-llm-pi-ai。适配器请求路径对 effort 做**严格校验**：
 * `resolveReasoningLevel()` 在模型不支持该档时抛 UNSUPPORTED_REASONING_EFFORT，请求整体失败。
 * 实际事故：用户未选 effort（auto）时请求走 `options.reasoningEffort ?? profile.reasoning`，
 * profile 默认配置给 intern-s1 下发 "low"，而 intern-s1 不支持 low →
 * 13:34–14:32 连续 `UNSUPPORTED_REASONING_EFFORT`，整个下午首问必失败。
 *
 * 期望语义（用户确认）：模型不支持某 effort → **去掉 effort 正常调用**（不带 reasoning 参数，
 * 与 describableReasoningLevel 的语义一致——「描述能力不能因配置失败」）；支持的档仍原样传递。
 *
 * 本脚本在 DSH 进程启动前对 vendor **编译产物**（lib/index.js —— package.json `main` 指向它，
 * 运行时真正加载的就是它）做幂等文本补丁：
 *  - 不动 src/（运行时加载 lib；vendor 重建会重生成 lib，本脚本每次启动前重打即可）；
 *  - 幂等：替换后写入标记注释，重复执行直接跳过；
 *  - 失配即 fail-open：vendor 升级/重构导致正则匹配不上 → warn 并退出 0（不阻塞 DSH 启动，
 *    此时回到「不支持即抛错」的现状，功能不受损）；
 *  - 不改 describableReasoningLevel（选择器描述能力仍按原样，只放行真实支持的档）。
 *
 * 生效时机：patch 在 DSH 进程启动前执行（dev-all.js 与 dsh:host 已挂载；已运行的 DSH 实例
 * 需重启后生效）。
 * 开关：`DASEP_EFFORT_FALLBACK=0 node scripts/patch-pi-ai-effort.mjs` 可跳过。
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
const MARKER = '/* dasep: reasoning effort fallback (see scripts/patch-pi-ai-effort.mjs) */'
/** resolveReasoningLevel 的 throw 版（lib/index.js 编译产物形态：tab 缩进、未压缩）。 */
const RESOLVE_THROW =
  /function resolveReasoningLevel\(model, effort\) \{\n\tif \(effort === void 0\) return void 0;\n\tif \(getSupportedThinkingLevels\(model\)\.some\(\(level\) => level === effort\)\) return effort;\n\tthrow new LlmError\(`pi-ai provider "\$\{model\.provider\}" model "\$\{model\.id\}" does not support reasoning effort "\$\{effort\}"`, "UNSUPPORTED_REASONING_EFFORT"\);\n\}/
const RESOLVE_THROW_REPLACEMENT = `function resolveReasoningLevel(model, effort) {
	if (effort === void 0) return void 0;
	if (getSupportedThinkingLevels(model).some((level) => level === effort)) return effort;
	${MARKER} 模型不支持该档不再抛 UNSUPPORTED_REASONING_EFFORT：去掉 effort 正常调用（语义同 describableReasoningLevel）；支持的档仍原样传递。
	console.warn(\`[dasep] reasoning effort "\${effort}" unsupported by pi-ai provider "\${model.provider}" model "\${model.id}"; calling without reasoning effort\`);
	return void 0;
}`

/**
 * 执行补丁（幂等、失配 fail-open）。dev-all.js 直接 import 调用；也可独立 `node` 运行。
 * @returns 结构化结果，供调用方决定日志级别。
 */
export function patchPiAiEffort() {
  if (process.env.DASEP_EFFORT_FALLBACK === '0') {
    console.log('[patch-pi-ai-effort] DASEP_EFFORT_FALLBACK=0，跳过（effort 不支持仍抛错）')
    return { applied: false, skipped: true }
  }
  if (!existsSync(TARGET)) {
    console.warn(`[patch-pi-ai-effort] 未找到 ${TARGET}（vendor 结构可能已变更）；本次跳过，effort 行为保持现状`)
    return { applied: false, warn: true }
  }
  const original = readFileSync(TARGET, 'utf8')
  if (original.includes(MARKER)) {
    console.log('[patch-pi-ai-effort] 补丁已生效（幂等跳过）')
    return { applied: true, already: true }
  }
  const next = original.replace(RESOLVE_THROW, RESOLVE_THROW_REPLACEMENT)
  if (next === original) {
    console.warn(
      `[patch-pi-ai-effort] ${TARGET} 中未匹配到 resolveReasoningLevel 的 throw 版（vendor 可能已升级/被改）；未做任何修改，effort 行为保持现状`,
    )
    return { applied: false, warn: true }
  }
  writeFileSync(TARGET, next, 'utf8')
  // 回读校验：标记已写入；resolveReasoningLevel 不应再含 UNSUPPORTED_REASONING_EFFORT（throw 已被替换）；
  // describableReasoningLevel 应原样保留（effort 描述能力不被破坏）。
  const check = readFileSync(TARGET, 'utf8')
  const stillThrows = /function resolveReasoningLevel[\s\S]*?UNSUPPORTED_REASONING_EFFORT/.test(check)
  const describableIntact = /function describableReasoningLevel\(model, effort\)/.test(check)
  if (!check.includes(MARKER) || stillThrows || !describableIntact) {
    console.warn(
      `[patch-pi-ai-effort] 补丁写回后校验异常（stillThrows=${stillThrows}, describableIntact=${describableIntact}）；请人工检查 ${TARGET}`,
    )
    return { applied: true, verifyFailed: true }
  }
  console.log(
    `[patch-pi-ai-effort] 已降级 effort 校验：模型不支持某档时去掉 effort 正常调用（${TARGET}；describableReasoningLevel 未动）`,
  )
  return { applied: true }
}

// 独立运行入口（`node scripts/patch-pi-ai-effort.mjs`）。无论成败都退出 0：失配时 DSH 也必须能起。
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  patchPiAiEffort()
}
