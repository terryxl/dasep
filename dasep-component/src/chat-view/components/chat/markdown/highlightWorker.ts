/**
 * shiki 语法高亮的 Web Worker 载体。
 *
 * 把原本在主线程 `useMemo` 里同步跑的 `highlightLines`（一次性构建 14 种语言语法 +
 * 逐行 tokenize）搬到 Worker，主线程只在「首帧渲染纯文本」之后异步拿到已着色的 HTML 串，
 * 从而把大代码块的高亮开销移出主线程（见 P1-5）。
 *
 * 本文件只被 `highlightClient.ts` 用 `new Worker(new URL(...), { type: 'module' })` 拉起；
 * 因此 shiki 整条依赖只进 Worker 的独立 chunk，不进主线程首屏包。
 */
import { highlightLines } from "./highlight";
import { getDefaultLogger } from '@dasep-ai/common'

const log = getDefaultLogger("dasep-ui.markdown-highlight-worker")

interface ReqMsg {
  id: number;
  code: string;
  lang: string | undefined;
}
interface ResMsg {
  id: number;
  lines: string[] | null;
}

// 本工程 tsconfig 的 lib 只含 DOM、不含 WebWorker，故手动收窄 self 类型，避免引入 webworker lib 与 DOM 冲突。
const ctx = self as unknown as {
  onmessage: ((e: MessageEvent<ReqMsg>) => void) | null;
  postMessage: (msg: ResMsg) => void;
};

ctx.onmessage = (e: MessageEvent<ReqMsg>) => {
  const { id, code, lang } = e.data;
  let lines: string[] | null = null;
  try {
    // 未知语言 / shiki 异常 → 返回 null，主线程退化纯文本（与优化前失败分支一致）。
    lines = highlightLines(code, lang) ?? null;
  } catch (err) {
    lines = null;
    log.error("高亮 Worker 渲染异常，降级为纯文本", { op: "highlight", where: "chat/markdown/highlightWorker.ts#onmessage", fields: { lang, error: err instanceof Error ? err.message : String(err) } });
  }
  ctx.postMessage({ id, lines });
};
