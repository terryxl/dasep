/**
 * tool-intent —— 「副作用门」的纯判定层（与 reasoning-effort.ts 同款：纯函数 + 单测）。
 *
 * ## 它解决什么
 * 模型会「擅作主张」调用副作用工具（最典型：用户只让提取网页标题，模型却 write 一个
 * extracted_info.txt）。提示词约束（dasep-prompt 第 7/8 条）是软的、挡不住个例；
 * 权限矩阵（allow/ask）不区分「用户意图」——write 在 workspace-write 是 allow，
 * 模型想写就写。本层在**工具执行前**（host 插件 dasep-tool-intent-guard 的
 * `tools/pre-execute` 瀑布）用**三信号组合**判断「这次副作用调用有没有用户意图背书」，
 * 没有就静默拒绝（不弹窗、不给模型授权，让模型自然改为在回复中给出结果）。
 *
 * ## 三信号（全满足才拦，缺任一即放行 —— 宁可放行也不能误伤正常写文件任务）
 * - A（保存意图）：用户本轮消息含保存/写入类意图词（keywords）→ 有则放行；
 * - B（泛化产物名）：write 目标文件名命中「默认产物名」清单（artifacts，如
 *   extracted_info.txt / notes.md —— 无目录、无用户指定特征）→ 疑似擅动；
 * - C（用户提到文件）：用户本轮消息提到任何文件/路径/格式（mentions，如 文件/路径/
 *   md/txt/桌面）→ 有则放行。
 *
 *   拦截 = A 无 且 B 是 且 C 无。
 *
 * ## 为什么 basename 匹配而不是「带目录就放行」
 * 2026-10-16 两轮审查均有人建议「路径含子目录 → 放行」（以为目录=用户指定）。**不采纳**：
 * 模型擅写默认产物名时完全可能带目录（workspace/notes.md 的 basename 命中 artifacts，
 * 同样是擅动）。用户真正指定路径时必然伴随 A（保存/存到/写到）或 C（提到文件）→
 * 自然放行。**「带目录」本身不是用户意图信号**，当作放行依据会引入漏拦。
 *
 * ## 工具白名单（⚠️ 必须用 dasep 真实工具名）
 * 只对**写文件类**工具做意图判定：`write` / `edit` / `str_replace_editor`（DSH 内核与
 * skill-guard 同套命名）。**不要**改成 `write_file` / `save_file` / `create_file`——
 * 那是 Claude Code 等别家产品的工具名，dasep 的 `write` 调用将永远不在清单里，
 * 意图门形同虚设（2026-10-16 审查回归实证）。
 *
 * ## 为什么是启发式而不是语义判断
 * 见 docs/dasep/auto-reasoning-effort.zh.md 同款口径：host 侧不跑模型、不弹窗。
 * 词表来自运行期配置 `~/.dasep/config/tool-intent.json`（dev 由 scripts/dev-all.js 的
 * `ensureRuntimeConfig()` 从仓库 `config/tool-intent.json` 幂等播种/合并，装机由安装器拷贝；
 * 用户可改运行期副本立即生效），代码里保留**缺省兜底**。**词表不进 config.yml**——
 * 前端 `setDesktopConfig` 保存配置是整文件重写，会冲掉 config.yml 里前端不管理的键。
 * 用户明确要求保存时，几乎必然命中 A 或 C（要么说动词、要么说文件名/格式/路径）；
 * 三条件全满足的只剩「用户一个字没提文件 + 模型写了个默认名」——基本可以确定是
 * 模型擅动。边界诚实：模型写「自定义名」（非 artifacts 清单）拦不到，靠词表扩展
 * （后续可加正则：result-*.txt / notes_*.md 这类带随机后缀的自动生成文件）。
 *
 * ## 失败方向
 * 拿不到用户文本 / 目标 / 工具名 → **放行**（reason 标注）+ host 侧 warn 日志。
 * 与权限判定（fail-closed）方向相反：这里是「意图缺席时不要误伤正常写文件任务」，
 * 漏拦的代价（模型写了个默认文件）远低于误拦的代价（用户让 AI 写文件被拒、任务卡住）。
 */

/** `~/.dasep/config/tool-intent.json` 的形态（host 插件读运行期文件，本层只消费）。 */
export interface ToolIntentConfig {
  /** 总开关：false 时一律放行（插件仍挂载、仅跳过判定）。 */
  enabled: boolean
  /** 保存意图词（用户消息命中任意一个 → 放行）。中英变体都列。 */
  keywords: string[]
  /** 泛化产物文件名（write 目标 basename 小写后精确命中 → 疑似擅动）。 */
  artifacts: string[]
  /** 用户提到文件/路径/格式的词（命中任意一个 → 放行）。 */
  mentions: string[]
}

/** 缺省词表（运行期 tool-intent.json 缺失 / 损坏 / 未配置时兜底；用户可覆盖或清空）。 */
export const DEFAULT_TOOL_INTENT: ToolIntentConfig = {
  enabled: true,
  keywords: [
    '保存', '写入', '导出', '存到', '写到', '输出到', '生成文件', '记录', '落地',
    '保存成', '保存为', '存为', '另存', '存电脑', '存本地',
    '输出文件', '写入文件', '把结果存', '把内容保存', '生成文档', '导出文件',
    'download', 'dump', 'write', 'save to', 'export to',
    'save the file', 'write the result',
    // ⚠️ 2026-10-16 外部扩充把 save/export 拆成了短语，漏掉通用单数动词：
    // 'Please save the title' 这类真实表达不再命中（单测实证）。补回。
    'save', 'export',
  ],
  artifacts: [
    'extracted_info.txt', 'extracted_info.md', 'notes.md', 'result.txt', 'result.md',
    'output.txt', 'output.md', 'summary.md', 'title.txt', 'info.txt', 'extracted.md',
    'result.json', 'output.json',
    // 模型高频自动生成的默认产物名（2026-10-16 扩充）
    'response.md', 'answer.txt', 'content.md', 'data.json', 'export.txt', 'shturl',
    'result.html', 'output.html', 'summary.txt', 'extracted_data.json',
    'report.md', 'report.txt', 'analysis.md', 'analysis.txt',
    'raw_data.json', 'raw.txt', 'conclusion.md', 'conclusion.txt',
    'summary.json', 'notes.txt',
  ],
  mentions: [
    '文件', '路径', '目录', '桌面', '文档', '文件夹', 'md', 'txt', 'json', 'csv',
    'file', 'folder', 'desktop', 'path',
    // 口语化变体（用户说这些 = 想要产物，放行）
    '另存为', '导出到本地', '存电脑', '存本地', '文档类型', '格式',
    'xlsx', 'xls', 'yaml', 'yml', 'xml', 'pdf', 'html',
    '本地文件', '本地目录', '工作区', 'workspace', '工作表',
    '文件名叫', '命名为', '后缀', '扩展名',
    'file name', 'filename', 'format', 'local', 'workdir',
  ],
}

/** 只对写文件类工具做意图判定（其余工具直接放行）—— dasep 真实工具名，勿改命名体系。 */
export const WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor'])

export type SideEffectVerdict = 'allow' | 'deny'

/** 判定过程的中间信号（供日志 / 审计；host 插件打印进 fields）。 */
export interface SideEffectMeta {
  hitKeyword: boolean
  hitMention: boolean
  isArtifactFile: boolean
  targetBasename: string
  toolName: string
}

/** 结构化判定结果：verdict 给 host 决策，reason 给日志（人可读的放行/拒绝原因）。 */
export interface SideEffectJudgeResult {
  verdict: SideEffectVerdict
  reason: string
  meta: SideEffectMeta
}

/** 取 write 类工具的落盘目标文件名（去目录的 basename；兼容 / 与 \）。非字符串 → 空。 */
export function targetFileName(filePath: unknown): string {
  if (typeof filePath !== 'string' || filePath.trim() === '') return ''
  const norm = filePath.replace(/\\/g, '/')
  const base = norm.split('/').pop() ?? ''
  return base.trim()
}

/** 用户消息是否命中词表（逐个精确子串匹配，小写归一英文）。 */
function hitAny(text: string, words: string[]): boolean {
  const lower = text.toLowerCase()
  return words.some((w) => w !== '' && lower.includes(w.toLowerCase()))
}

/** 配置合并：外部键存在（含空数组）即用外部值，缺键才兜底默认 —— `in` 判断而非判空。
 *  ⚠️ TS 的 `in` 窄化不排除 `{ keywords: undefined }`（属性存在但值为 undefined），
 *  故再加 `!== undefined`：键存在且非 undefined 才算「显式提供」（空数组也算）。
 *  （2026-10-16 审查修复：外部覆盖过一版丢了 undefined 检查，会 TS2322，勿删。） */
function mergeConfig(input: Partial<ToolIntentConfig> | undefined): ToolIntentConfig {
  const src = input ?? {}
  return {
    enabled: src.enabled ?? DEFAULT_TOOL_INTENT.enabled,
    keywords: 'keywords' in src && src.keywords !== undefined ? src.keywords : DEFAULT_TOOL_INTENT.keywords,
    artifacts: 'artifacts' in src && src.artifacts !== undefined ? src.artifacts : DEFAULT_TOOL_INTENT.artifacts,
    mentions: 'mentions' in src && src.mentions !== undefined ? src.mentions : DEFAULT_TOOL_INTENT.mentions,
  }
}

/** 构造「放行」结果（meta 由调用点传入真实信号，reason 自述原因）。 */
function allow(reason: string, meta: SideEffectMeta): SideEffectJudgeResult {
  return { verdict: 'allow', reason, meta }
}

/**
 * 副作用门判定。`allow` = 放行执行；`deny` = 静默拒绝（host 插件返回
 * `{ kind: 'deny' }`，reason 固定英文、回给模型让它改为直接回复结果）。
 *
 * 规则（三信号）：见文件头。任何缺失信号都向放行侧倾斜，reason 说明每一步。
 */
export function pickSideEffectVerdict(input: {
  /** 工具名（write/edit 等；不在 WRITE_TOOLS 白名单 → 直接放行）。 */
  toolName: string
  /** 本轮用户消息文本（来自 agent/pre-step 快照；空 → 放行，host 侧另记 warn）。 */
  userText: string
  /** write 类工具的 file_path 参数（未知 → 放行）。 */
  filePath: unknown
  /** 覆盖/部分覆盖缺省词表（host 插件从运行期 tool-intent.json 读后传入；空数组可清空对应词表）。 */
  config?: Partial<ToolIntentConfig>
}): SideEffectJudgeResult {
  const cfg = mergeConfig(input.config)
  const toolName = input.toolName
  const fileName = targetFileName(input.filePath)
  const baseMeta: SideEffectMeta = {
    hitKeyword: false,
    hitMention: false,
    isArtifactFile: fileName !== '' && cfg.artifacts.includes(fileName.toLowerCase()),
    targetBasename: fileName,
    toolName,
  }

  if (!cfg.enabled) return allow('tool intent guard disabled, skip check', baseMeta)
  if (!WRITE_TOOLS.has(toolName)) {
    return allow(`tool "${toolName}" is not in write tool whitelist, skip guard`, baseMeta)
  }
  const text = (input.userText ?? '').trim()
  if (text === '') return allow('empty user input, skip guard', baseMeta)
  if (fileName === '') return allow('no valid file target, skip guard', baseMeta)

  const hitKeyword = hitAny(text, cfg.keywords)
  const hitMention = hitAny(text, cfg.mentions)
  const meta: SideEffectMeta = { ...baseMeta, hitKeyword, hitMention }

  // B 否：不是默认产物名 → 放行（先查 B：非产物名场景根本不进意图判定）。
  if (!meta.isArtifactFile) {
    return allow(`filename "${fileName}" not in artifacts list, allow write`, meta)
  }
  // A 有：用户有保存意图 → 放行。
  if (hitKeyword) return allow('user message hit save intent keywords, allow write', meta)
  // C 有：用户提到文件/路径/格式 → 放行。
  if (hitMention) return allow('user message mentioned file/path/format, allow write', meta)
  // A 无 且 B 是 且 C 无 → 触发拦截。
  return {
    verdict: 'deny',
    reason: `deny auto-save: no save intent, target artifact file [${fileName}], user did not mention file`,
    meta,
  }
}
