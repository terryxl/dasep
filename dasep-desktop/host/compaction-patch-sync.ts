/**
 * compaction-patch-sync —— 把「设置 · 通用 · 长会话」里的压缩参数**立刻**写进 DSH profile patch。
 *
 * ## 为什么需要它（#9）
 *
 * 压缩三件套（`compaction-basic` / `command-compact` / `tool-result-pruner`）不是普通插件：
 * 它们由 dev-all 以 **id-targeted 顶层覆盖行**注入 profile 的 `cordis.patch.yml`
 * （2026-11-06 方案 B，见 scripts/compaction-override.mjs）。也就是说：
 *   设置页改值 → 只落在 `~/.dasep/dasep-desktop/config.yml`；
 *   DSH 真正读到的是 **profile patch 的快照**，而快照只在 dev-all 启动时生成一次。
 * 结果：改完 `maxTokens` 点保存，「保存成功」，但压缩装配里还是旧值，要等下次
 * `pnpm dasep`（dev-all）才会变 —— 用户看到的「保存了却不生效」就是这个缝隙。
 *
 * ## 本模块的边界（刻意做小）
 *
 * - **只**手术式替换被托管的那三条顶层行（id ∈ {@link MANAGED_IDS}），块内其它行
 *   （settings 写进来的模型档案、连接器专属 insert 块、注释）**逐字保留**；
 * - 不重跑 dev-all 的整份生成（那要重算 active-packages / insert 映射，副作用太大），
 *   也不动 vendor；
 * - 不重建进程：写完后由 UI 提示「重启 DSH 生效」（插件从配置变更到实例化不保证 HMR）。
 *
 * ## 与 scripts/compaction-override.mjs 的关系
 *
 * 行格式必须与该脚本逐字一致（它是 dev-all 侧的真源）。那边是纯 JS、被 dev-all 直接 import，
 * 这边是 TS、跑在 DSH 进程里，二者无法共享模块，故把**行模板**镜像在这里，并在
 * {@link buildManagedRows} 上标注「改格式必须两边同改」。数值的默认值/清洗则统一
 * 取自 `@dasep-ai/common` 的 long-conversation/config.ts（真正的单一真源），不是这里重写。
 */

import { existsSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getDefaultLogger, logCatch } from '@dasep-ai/common';
import { readDesktopConfig } from '@dasep-ai/storage';

const WHERE = { file: 'dasep-desktop/host/compaction-patch-sync.ts' };
const log = () => getDefaultLogger('compaction-patch-sync');

/** dev-all 托管的三条插件 id（与 scripts/compaction-override.mjs#COMPACTION_MANAGED_IDS 同值）。 */
export const MANAGED_IDS = ['compaction-basic', 'command-compact', 'tool-result-pruner'] as const;

/** dev-all 生成的 4 行说明注释（与 scripts 的 COMPACTION_OVERRIDE_COMMENT_LINES 逐字一致）。 */
const MANAGED_COMMENT_LINES = [
  '# ── 压缩三件套：顶层装配（2026-11-06 方案 B）──',
  '# 官方 web-app overlay 把这三条顶层 disabled:true（本意搬进 preset），但 dasep preset',
  '# 从未激活 → 压缩从未跑过。这里用 id-targeted 覆盖就地改 base 条目（不是 insert，避免重复 id）。',
  '# config 全部来自「设置 · 通用 · 长会话」；改设置后重跑 dev-all + 重启 DSH 才生效。',
];

/**
 * 摘要专用模型：契约在 vendor compaction-basic 的 config 校验里「二者必须同时给或同时空」。
 * 与 scripts/compaction-override.mjs#COMPACTION_DEFAULTS 的同名项同值（脚本侧镜像）。
 */
const SUMMARIZATION_PROVIDER = 'zhipu';
const SUMMARIZATION_MODEL = 'GLM-4.7-Flash';

/** 写进 patch 的那组数值（已清洗）。 */
export interface CompactionNumbers {
  thresholdRatio: number;
  retainRatio: number;
  headroomTokens: number;
  maxTokens: number;
  retainTokens: number;
}

/** 同步结果：给 UI 用（是否需要重启、改没改、写到哪）。 */
export interface CompactionSyncResult {
  /** 目标 profile patch 路径；null = 找不到 profile（本机没装 DSH / 路径不合约定）。 */
  patchPath: string | null;
  /** true = 文件内容确有变化（false = 已经是新值，无事可做）。 */
  changed: boolean;
  /** 一句话结论，直接可展示。 */
  message: string;
}

const clamp = (v: unknown, fallback: number, min: number, max: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;

/**
 * 从 config.yml 的 `longConversation.dialog.slidingWindow` 取 5 个参数并清洗。
 * 清洗区间与 scripts/compaction-override.mjs#readCompactionSettings 完全一致
 * （防「设置页允许 512~32768、patch 侧又夹一次」两边给出不同的数）。
 */
export function readNumbers(slidingWindow: unknown): CompactionNumbers {
  const sw = (slidingWindow !== null && typeof slidingWindow === 'object' ? slidingWindow : {}) as Record<string, unknown>;
  return {
    thresholdRatio: clamp(sw.compactionThresholdRatio, 0.8, 0.5, 0.95),
    retainRatio: clamp(sw.retainRatio, 0.16, 0.05, 0.5),
    headroomTokens: Math.round(clamp(sw.headroomTokens, 2048, 0, 16384)),
    maxTokens: Math.round(clamp(sw.maxTokens, 4096, 512, 32768)),
    retainTokens: Math.round(clamp(sw.retainTokens, 0, 0, 16384)),
  };
}

/**
 * 生成三条顶层覆盖行（不含尾换行；行格式与 scripts/compaction-override.mjs 逐字一致）。
 * ⚠️ 改格式（缩进 / 字段名 / 注释）必须两边同改，否则 dev-all 下次启动会把它当"非托管行"
 *    保留下来，出现重复块。
 */
export function buildManagedRows(n: CompactionNumbers): string[] {
  const retention =
    n.retainTokens > 0 ? `    retainTokens: ${n.retainTokens}` : `    retainRatio: ${n.retainRatio}`;
  return [
    ...MANAGED_COMMENT_LINES,
    '- id: compaction-basic',
    '  disabled: false',
    '  config:',
    `    thresholdRatio: ${n.thresholdRatio}`,
    `    headroomTokens: ${n.headroomTokens}`,
    `    maxTokens: ${n.maxTokens}`,
    retention,
    `    summarizationProvider: ${SUMMARIZATION_PROVIDER}`,
    `    summarizationModel: ${SUMMARIZATION_MODEL}`,
    '- id: command-compact',
    '  disabled: false',
    '- id: tool-result-pruner',
    '  disabled: false',
    '  config:',
    '    thresholdChars: 8192',
    '    headChars: 4096',
    '    tailChars: 1024',
  ];
}

const isTopLevelRow = (line: string): boolean => /^-\s/.test(line);
const idOfRow = (line: string): string | null => {
  const m = /^-\s*id:\s*([A-Za-z0-9._-]+)\s*$/.exec(line);
  return m === null ? null : m[1]!;
};

/**
 * 手术式替换：删掉所有被托管的顶层块（连同紧邻的托管注释），在原位置插入新行。
 *
 * 纯函数（不读盘、不写盘），便于单测。块边界按 YAML 顶层序列项判定：
 * 从 `- id: <x>` 起，到下一个 `- ` 开头的行（或文件尾）止。
 *
 * 三条纪律（对应 tests/compaction-patch-sync.test.ts 的断言）：
 *   1. 只动被托管的三条 id 及其紧邻的托管注释，**其它行逐字保留**（含用户/设置写的模型档案）；
 *   2. 旧块在中间 → **原位替换**，不挪到文件尾；
 *   3. 值没变 → 输出与输入逐字相同（`changed=false`，不写盘、不误报"需要重启"）。
 *      因此这里**不做**任何全局空白归一化，只在插入点保证"块与块之间一个空行"。
 */
export function replaceManagedRows(text: string, rows: string[]): { text: string; changed: boolean } {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let inserted = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const id = isTopLevelRow(line) ? idOfRow(line) : null;
    if (id === null || !(MANAGED_IDS as readonly string[]).includes(id)) {
      out.push(line);
      continue;
    }

    if (!inserted) {
      // 回退掉 "紧邻旧块的托管注释 + 空行"，避免把注释写两份。
      while (out.length > 0 && MANAGED_COMMENT_LINES.includes(out[out.length - 1]!.trim())) out.pop();
      while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
      // 前面还有内容 → 补一个空行做块分隔（与 dev-all 生成的 patch 同款排版）。
      if (out.length > 0) out.push("");
      out.push(...rows);
      inserted = true;
    }

    // 跳过本块（含其缩进子行 / 块内注释），直到下一个顶层行**或空行**。
    // 停在空行是为了把"块后面的分隔空行"原样留在 out 里 —— 否则幂等比较会差一行。
    let j = i + 1;
    while (j < lines.length && !isTopLevelRow(lines[j]!) && lines[j]!.trim() !== "") j += 1;
    i = j - 1;
  }

  // 文件里原本没有托管块（第一次生成）→ 追加到末尾，前面补一个空行。
  if (!inserted) {
    while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
    if (out.length > 0) out.push("");
    out.push(...rows);
  }

  // 结尾是否带换行**沿用输入**：幂等比较要逐字相等，不能因为"我们喜欢带换行"就把文件算成变了。
  const trailingNewline = text.endsWith("\n") ? "\n" : "";
  const merged = out.join("\n").replace(/\s+$/, "") + trailingNewline;
  return { text: merged, changed: merged !== text };
}

/** DSH 的 home：与 dev-all 的 `DSH_HOME` 同口径（env 优先，否则 ~/.dasep/dsh）。 */
function resolveDshHome(): string {
  const env = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME.trim() : '';
  return env !== '' ? env : join(homedir(), '.dasep', 'dsh');
}

/**
 * 找当前生效的 profile patch。
 *
 * 为什么不写死 `profiles/dasep`：profile 名是启动参数（`--profile <name>`），
 * 机器上可能不止一个。这里只接受"恰好一个 profile"的情形，多于一个时返回 null
 * 并在 message 里说清楚 —— 宁可不写，也不写错别人正在用的 profile。
 */
function resolveProfilePatch(): { path: string | null; message: string } {
  const profilesDir = join(resolveDshHome(), 'profiles');
  if (!existsSync(profilesDir)) return { path: null, message: `找不到 DSH profiles 目录：${profilesDir}` };
  let dirs: string[] = [];
  try {
    dirs = readdirSync(profilesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'resolveProfilePatch' }, error, { profilesDir });
    return { path: null, message: `读取 DSH profiles 失败：${profilesDir}` };
  }
  if (dirs.length === 0) return { path: null, message: `DSH profiles 为空：${profilesDir}` };
  if (dirs.length > 1) return { path: null, message: `DSH 有多个 profile（${dirs.join(' / ')}），未自动写入` };
  const patchPath = join(profilesDir, dirs[0]!, 'cordis.patch.yml');
  if (!existsSync(patchPath)) return { path: null, message: `profile patch 不存在：${patchPath}` };
  return { path: patchPath, message: '' };
}

/** 原子写（tmp + rename）：patch 写坏一次 = DSH 下次起不来，不能直接覆盖写。 */
function writeAtomic(target: string, content: string): void {
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, target);
  } catch (error) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* 清理失败不盖原始错误 */
    }
    throw error;
  }
}

/**
 * 同步：读 config.yml 的压缩参数 → 重写被托管的三条顶层行 → 原子落盘。
 * **幂等**：参数没变就不写文件（避免每次保存都改 mtime 触发误判"需要重启"）。
 */
export function syncCompactionPatch(): CompactionSyncResult {
  const target = resolveProfilePatch();
  if (target.path === null) {
    return { patchPath: null, changed: false, message: target.message };
  }
  const cfg = readDesktopConfig() as unknown as Record<string, unknown>;
  const lc = (cfg.longConversation !== null && typeof cfg.longConversation === 'object'
    ? cfg.longConversation
    : {}) as Record<string, unknown>;
  const dialog = (lc.dialog !== null && typeof lc.dialog === 'object' ? lc.dialog : {}) as Record<string, unknown>;
  const numbers = readNumbers(dialog.slidingWindow);
  const rows = buildManagedRows(numbers);

  const original = readFileSync(target.path, 'utf8');
  const next = replaceManagedRows(original, rows);
  if (!next.changed) {
    log().debug('压缩参数与 profile patch 一致，无需改写', {
      where: { ...WHERE, fn: 'syncCompactionPatch' },
      fields: { patchPath: target.path, numbers },
    });
    return { patchPath: target.path, changed: false, message: '压缩参数已是最新（重启 DSH 后仍按当前值装配）' };
  }
  writeAtomic(target.path, next.text);
  log().info('压缩参数已写回 DSH profile patch（需重启 DSH 生效）', {
    where: { ...WHERE, fn: 'syncCompactionPatch' },
    fields: { patchPath: target.path, numbers },
  });
  return {
    patchPath: target.path,
    changed: true,
    message: `压缩参数已写入 profile patch：${target.path}（重启 DSH 后生效）`,
  };
}
