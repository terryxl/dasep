/**
 * 统一语法高亮 —— shiki 同步核心（JS 正则引擎，无 oniguruma WASM）+ CSS 变量主题。
 *
 * 对齐 DSH（`dsh-client-ui-primitives/src/markdown/highlight.ts`）的做法：boot 一个常用语言集
 * （静态注册），用 CSS 变量主题把 token 颜色交给 `markdown.module.scss` 里的 `--shiki-*`
 * 变量（深色配色），不在本模块硬编码具体色值。未知/加载失败的语言返回 undefined → 调用方
 * 退化纯文本（monospace），绝不当错误。
 */
import { createCssVariablesTheme, createHighlighterCoreSync } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import langTs from '@shikijs/langs/typescript'
import langShell from '@shikijs/langs/shellscript'
import langJson from '@shikijs/langs/json'
import langPy from '@shikijs/langs/python'
import langGo from '@shikijs/langs/go'
import langRust from '@shikijs/langs/rust'
import langYaml from '@shikijs/langs/yaml'
import langHtml from '@shikijs/langs/html'
import langCss from '@shikijs/langs/css'
import langSql from '@shikijs/langs/sql'
import langMd from '@shikijs/langs/markdown'
import langDiff from '@shikijs/langs/diff'
import langJava from '@shikijs/langs/java'
import langCpp from '@shikijs/langs/cpp'
import langC from '@shikijs/langs/c'
import { getDefaultLogger } from '@dasep-ai/common'

const log = getDefaultLogger("dasep-ui.markdown-highlight")

/** 主题名（对应 markdown.module.scss 里 `.codeBlock` 下定义的 `--shiki-*` 变量）。 */
export const SHIKI_THEME = 'dasep-code'

const theme = createCssVariablesTheme({
  name: SHIKI_THEME,
  variablePrefix: '--shiki-',
  fontStyle: true,
})

/** 惰性单例：首次 import 时同步构建（浏览器 realm，无需 WASM）。 */
export const highlighter = createHighlighterCoreSync({
  themes: [theme],
  langs: [
    langTs, langShell, langJson, langPy, langGo, langRust,
    langYaml, langHtml, langCss, langSql, langMd, langDiff,
    langJava, langCpp, langC,
  ],
  engine: createJavaScriptRegexEngine(),
})

/** 语言标签 / 文件扩展 → shiki 语言 id（TS 一族统一走 typescript grammar，同 DSH）。 */
const LANG_ALIASES: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', js: 'typescript', jsx: 'typescript', mjs: 'typescript', cjs: 'typescript',
  sh: 'shellscript', bash: 'shellscript', shell: 'shellscript', zsh: 'shellscript', bat: 'shellscript',
  py: 'python', python: 'python',
  yml: 'yaml', yaml: 'yaml',
  md: 'markdown', markdown: 'markdown',
  cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', cc: 'cpp',
  c: 'c', h: 'c',
  go: 'go', golang: 'go',
  rust: 'rust', rs: 'rust',
  java: 'java',
  sql: 'sql',
  html: 'html', htm: 'html',
  css: 'css', scss: 'css', sass: 'css', less: 'css',
  json: 'json', jsonc: 'json',
  diff: 'diff',
}

function resolveLanguage(lang: string | undefined): string | undefined {
  if (!lang) return undefined
  const key = lang.trim().toLowerCase()
  if (!key) return undefined
  return LANG_ALIASES[key]
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * 高亮一段代码，返回「每行已着色的 HTML 片段」。
 * @returns 逐行 HTML；语言未知 / shiki 失败 → undefined（调用方退化纯文本）。
 */
export function highlightLines(code: string, lang: string | undefined): string[] | undefined {
  const id = resolveLanguage(lang)
  if (!id) return undefined
  try {
    const trimmed = code.replace(/\n$/, '')
    // codeToTokensBase 直接返回 ThemedToken[][]（每行一个数组），省去 TokensResult 解包。
    const tokens = highlighter.codeToTokensBase(trimmed, { lang: id, theme: SHIKI_THEME })
    return tokens.map((line) =>
      line
        .map((t) => {
          const color = t.color && t.color !== 'inherit' ? t.color : undefined
          return `<span${color ? ` style="color:${color}"` : ''}>${escapeHtml(t.content)}</span>`
        })
        .join(''),
    )
  } catch (err) {
    log.error("代码高亮失败", { op: "highlight", where: "chat/markdown/highlight.ts#highlightLines", fields: { lang, error: err instanceof Error ? err.message : String(err) } });
    return undefined
  }
}
