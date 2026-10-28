import { memo } from "react";
import md from "./markdown.module.scss";

type Kind = "img" | "code" | "pdf" | "doc" | "sheet" | "zip" | "file";

/** 按扩展名归类文件类型，返回 { 图标类别, 短标签 }。 */
export function fileKind(name: string): { kind: Kind; label: string } {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif"].includes(ext)) return { kind: "img", label: "图片" };
  if (["pdf"].includes(ext)) return { kind: "pdf", label: "PDF" };
  if (["xls", "xlsx", "csv"].includes(ext)) return { kind: "sheet", label: "表格" };
  if (["zip", "rar", "7z", "tar", "gz", "bz2"].includes(ext)) return { kind: "zip", label: "压缩" };
  if (["doc", "docx", "txt", "md", "markdown", "rtf", "wps"].includes(ext)) return { kind: "doc", label: "文档" };
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "css", "scss", "sass", "less", "html", "htm", "py", "go", "rs", "java", "kt", "swift", "c", "cpp", "h", "cs", "sh", "sql", "yml", "yaml", "toml"].includes(ext)) {
    return { kind: "code", label: ext.slice(0, 4).toUpperCase() };
  }
  return { kind: "file", label: ext ? ext.slice(0, 4).toUpperCase() : "文件" };
}

/** 文件类型图标（色块 + 短标签），按扩展名着色。 */
function FileTypeIcon({ name, size = 20 }: { name: string; size?: number }) {
  const { kind, label } = fileKind(name);
  return (
    <span className={`${md.fileIcon} ${md[`fileIcon${kind[0].toUpperCase()}${kind.slice(1)}`]}`} style={{ width: size, height: size }}>
      {label.slice(0, 3)}
    </span>
  );
}


const FileTypeIconMemo = memo(FileTypeIcon);
export { FileTypeIconMemo as FileTypeIcon };