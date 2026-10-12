import { useMemo, useState } from "react";
import md from "./markdown.module.scss";
import { FileTypeIcon } from "./FileTypeIcon";
import { useWorkspace } from "../../../hooks/useWorkspace";
import { createRpcClient } from "../../../dsh/client.ts";
import { uiLogger } from "../../../dsh/log.ts";

const log = uiLogger("dasep-ui.chat-file-link");

let clientSingleton: ReturnType<typeof createRpcClient> | null = null;
function client(): ReturnType<typeof createRpcClient> {
  if (!clientSingleton) clientSingleton = createRpcClient();
  return clientSingleton;
}

/** 把（可能相对 cwd 的）链接 resolve 为绝对路径（Windows/POSIX 通吃）。 */
export function resolvePath(cwd: string | null, p: string): string {
  p = p.trim();
  if (!p) return p;
  // 已是绝对路径：Windows 盘符 / UNC / POSIX 根
  if (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("\\\\")) return p;
  if (!cwd) return p;
  const base = cwd.replace(/[\\/]+$/, "");
  const sep = base.includes("\\") ? "\\" : "/";
  const segs = (base + sep + p).split(/[\\/]+/);
  const out: string[] = [];
  for (const s of segs) {
    if (s === "." || s === "") continue;
    if (s === "..") { out.pop(); continue; }
    out.push(s);
  }
  return out.join(sep);
}

function basename(p: string): string {
  const t = p.replace(/[\\/]+$/, "");
  const i = Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\"));
  return i >= 0 ? t.slice(i + 1) : t;
}

/** 解析本地链接的 GitHub 风格行片段：`file#L24` / `file#L24-L30` → {path, line}。 */
function parseLine(href: string): { path: string; line?: number } {
  const hash = href.indexOf("#");
  const path = hash < 0 ? href : href.slice(0, hash);
  if (hash < 0) return { path };
  const m = /^L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(href.slice(hash + 1));
  if (!m) return { path };
  return { path, line: Number(m[1]) };
}

/** 本地文件链接：模型回复 / 用户消息 markdown 里的本地路径 → 点击打开/预览。
 * 相对路径按当前工作空间 cwd resolve；`#L24` 行片段 → 优先 VS Code 定位到行，fallback 默认应用。
 * 组件自洽，调用方只传链接文本。 */
export function FileLink({ href }: { href: string }) {
  const { currentPath } = useWorkspace();
  const [opening, setOpening] = useState(false);
  const parsed = useMemo(() => parseLine(href), [href]);
  const abs = useMemo(() => resolvePath(currentPath, parsed.path), [currentPath, parsed.path]);
  const name = basename(parsed.path);
  const onOpen = async () => {
    setOpening(true);
    try {
      const res = await client().openFileAtLine(abs, parsed.line);
      log.info("打开本地文件链接", {
        op: "open", where: "chat/markdown/FileLink.tsx#onOpen",
        fields: { path: abs, line: parsed.line, ok: res.opened === true, viaEditor: res.viaEditor === true, error: res.error },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error("打开本地文件链接失败", { op: "open", where: "chat/markdown/FileLink.tsx#onOpen", fields: { path: abs, error: msg } });
    } finally {
      setOpening(false);
    }
  };
  return (
    <button type="button" className={md.fileLink} onClick={() => void onOpen()} data-tip={`打开文件：${abs}${parsed.line ? `:${parsed.line}` : ""}`}>
      <span className={md.fileLinkIcon}><FileTypeIcon name={name} size={16} /></span>
      <span className={md.fileLinkName}>{name}</span>
      <span className={md.fileLinkAction}>{opening ? "打开中…" : parsed.line ? `跳转 L${parsed.line}` : "打开"}</span>
    </button>
  );
}

/** 用于渲染"本地文件链接"无交互时的纯标识（仅图标+名，供不需要点击的场合）。 */
export function FileLinkLabel({ name }: { name: string }) {
  return (
    <span className={`${md.fileLink} ${md.fileLinkPlain}`}>
      <span className={md.fileLinkIcon}><FileTypeIcon name={name} size={16} /></span>
      <span className={md.fileLinkName}>{name}</span>
    </span>
  );
}
