/**
 * 插件安装 spec 归一化（S28）：把「复制来的命令文本」收敛成 DSH pluginManager 能认的 spec。
 *
 * DSH `parseInstallSpec`（vendor boot/plugin-manager/src/install-spec.ts）只认四种裸 spec：
 * npm 包名 / 本地绝对路径 / tarball / git（shorthand、git URL、hosted 仓库 URL）——
 * 它**不解析命令**。而 DSH Plugin Hub 的自定义安装框接受命令文本
 * （`npm install lodash`、`pnpm add @scope/pkg`、`dsh plugin --profile web add github:owner/repo` 等）。
 * 本函数对齐该宽容行为：从常见安装命令中提取真正的 spec，让「直接复制命令安装」成立；
 * 无法识别为命令时原样返回（由 DSH 侧报错，不静默改写）。
 *
 * 只做**提取**，不执行命令、不解析版本约束；提取出的 spec 仍由 DSH installBundle 校验。
 */
export type PluginSpecExtraction =
  | { kind: 'command'; tool: 'npm' | 'pnpm' | 'yarn' | 'dsh'; action: 'install' | 'update'; spec: string }
  | { kind: 'bare'; spec: string }

/** 包管理器命令（支持 .cmd 后缀与 yarn）。 */
const PM_TOOL_RE = /^(?:npm|pnpm|yarn)(?:\.cmd)?$/i
/** DSH CLI。 */
const DSH_TOOL_RE = /^(?:dsh|npx|npx\.cmd)(?:\.cmd)?$/i

/**
 * 从一条文本中提取插件安装 spec。
 *
 * 识别的命令形态（大小写不敏感、容忍 --profile 等 flag）：
 *   - npm/pnpm/yarn install|i|add <spec>   → install（update 同义覆盖，仍按 install 处理）
 *   - npm i -g <spec>                       → install（跳过 flag）
 *   - dsh plugin --profile <env> add|update|install <spec> → 按 action 标注
 *   - dsh plugin add <spec> / npx @deepseek-ai/dsh plugin add <spec> → install
 * 其余（含裸包名 / 路径 / URL）→ 原样返回 bare，交给 DSH 判定。
 */
export function extractPluginSpec(raw: string): PluginSpecExtraction {
  const text = raw.trim()
  if (text === '') return { kind: 'bare', spec: text }
  if (!/\s/.test(text)) return { kind: 'bare', spec: text }

  const tokens = text.split(/\s+/)

  // 形态一：npm/pnpm/yarn <install|i|add> ...
  if (PM_TOOL_RE.test(tokens[0] ?? '')) {
    const action = tokens[1] ?? ''
    if (/^(?:install|i|add)$/i.test(action)) {
      const spec = firstNonFlag(tokens.slice(2))
      return spec === undefined ? { kind: 'bare', spec: text } : { kind: 'command', tool: tokens[0].toLowerCase().replace(/\.cmd$/i, '') as 'npm' | 'pnpm' | 'yarn', action: 'install', spec }
    }
    return { kind: 'bare', spec: text }
  }

  // 形态二：dsh plugin [--profile <env>] add|update|install <spec>
  // 及 npx @deepseek-ai/dsh plugin ...（tokens[0]=npx，tokens[1]=@deepseek-ai/dsh）
  let i = 0
  if (DSH_TOOL_RE.test(tokens[0] ?? '')) {
    // npx @deepseek-ai/dsh ... → 跳过包名 token
    if (tokens[1] === '@deepseek-ai/dsh' || tokens[1] === '@deepseek-ai/dsh/cli') i = 2
    else i = 1
  } else if (tokens[0] === '@deepseek-ai/dsh' || tokens[0] === '@deepseek-ai/dsh/cli') {
    i = 1
  } else {
    return { kind: 'bare', spec: text }
  }
  if ((tokens[i] ?? '') !== 'plugin') return { kind: 'bare', spec: text }
  i += 1
  // 跳过 --profile <env> 与其它 flag（含 flag 值：--profile 后跟一个 token）
  while (i < tokens.length) {
    const t = tokens[i] ?? ''
    if (t === '--profile') {
      i += 2
      continue
    }
    if (t.startsWith('-')) {
      i += 1
      continue
    }
    break
  }
  const action = tokens[i] ?? ''
  if (!/^(?:add|update|install)$/i.test(action)) return { kind: 'bare', spec: text }
  const spec = firstNonFlag(tokens.slice(i + 1))
  if (spec === undefined) return { kind: 'bare', spec: text }
  return {
    kind: 'command',
    tool: 'dsh',
    action: /^update$/i.test(action) ? 'update' : 'install',
    spec,
  }
}

/** 第一个不以 - 开头的 token（flag 值如 --registry=xxx 也会被当 flag 跳过）。 */
function firstNonFlag(tokens: readonly string[]): string | undefined {
  for (const t of tokens) {
    if (t === '') continue
    if (t.startsWith('-')) continue
    return t
  }
  return undefined
}
