/**
 * TerminalBlock —— 命令执行展开体，对齐 DSH
 * `ui-primitives/src/TerminalBlock.tsx` + `ui-tool/.../toolviews/bash-sample.tsx`。
 *
 * DSH 要点：命令逐行拆开、每行 `$` 提示符（首行可带 cwd 标签）、header 与输出之间
 * 一道分隔线、右上角 sticky 复制、退出码胶囊 `[exit code: N]` / `[killed by signal: X]`
 * 从结果尾部剥出来、输出区内部限高滚动、失败输出染色。
 *
 * 图2（用户给的 DSH 截图）：多行 PowerShell 命令每行 `$`，下方 `--- oracle: /app/ ---`
 * 输出，中间横线，右侧滚动条 —— 就是本组件要还原的形态。
 */
import chat from "../../../../../styles/chat.module.scss";
import type { TerminalBlockModel } from "./block-model.ts";
import { CopyButton } from "./parts.tsx";

/** DSH resolveTerminalCwd：home → `~`，否则取路径最后一段，避免长路径挤掉命令。 */
function shortCwd(cwd: string): string {
  const clean = cwd.replace(/[\\/]+$/, "");
  if (clean === "~" || /^~$/.test(clean)) return "~";
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? clean;
}

export default function TerminalBlock({ model }: { model: TerminalBlockModel }) {
  const commandLines = model.command === "" ? [] : model.command.replace(/\n$/, "").split("\n");
  const copy = [model.command, model.output].filter((s) => s !== "").join("\n\n");

  return (
    <div className={chat.execBlkTerminal}>
      <div className={chat.execBlkHead}>
        {model.cwd !== null && <span className={chat.execBlkCwd} title={model.cwd}>{shortCwd(model.cwd)}</span>}
        <span className={chat.execBlkHeadSpacer} />
        {model.exit !== null && (
          <span className={`${chat.execBlkExit} ${model.error ? chat.execBlkExitError : ""}`}>
            {model.exit.label}
          </span>
        )}
        {copy !== "" && <CopyButton text={copy} />}
      </div>

      {commandLines.length > 0 && (
        <div className={chat.execBlkCmd}>
          {commandLines.map((line, i) => (
            <div className={chat.execBlkCmdLine} key={`${i}:${line}`}>
              <span className={chat.execBlkPrompt} aria-hidden>$</span>
              <span className={chat.execBlkCmdText}>{line === "" ? " " : line}</span>
            </div>
          ))}
        </div>
      )}

      {model.output !== "" && (
        <>
          <span className={chat.execBlkDivider} aria-hidden />
          <pre
            className={`${chat.execBlkOutput} ${model.error ? chat.execBlkOutputError : ""}`}
            data-error={model.error || undefined}
          >{model.output}</pre>
        </>
      )}
    </div>
  );
}
