import { useRef, useState } from "react";
import MarketCreateDialog from "./MarketCreateDialog";
import { ICONS } from "@dasep-ai/component"
import { pickFileNative } from "@dasep-ai/component/src/chat-view/lib/nativeFilePicker.ts";
import type { CreatedUpload } from "./market.data";
import styles from "../../styles/market.module.scss";

const FILTERS = [{ name: "技能安装包", extensions: ["zip", "dsh"] }];

/** 浏览器回退通道的字节上限（File → base64；宿主 MAX_BODY 32MB，这里留余量）。 */
const MAX_BROWSER_BYTES = 16 * 1024 * 1024;

/** 去掉扩展名，作为名称初值。 */
function stripExt(file: string): string {
  return file.replace(/\.[^./\\]+$/, "");
}

/** 格式化文件大小。 */
function formatSize(bytes: number | null): string {
  if (bytes === null) return "本地文件";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 浏览器环境：File → base64（≤16MB），供宿主经 bytesB64 安装。 */
async function fileToBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * 创建技能表单：从本地选择安装包（.zip / .dsh）并安装。
 * - Tauri「点击选择」→ 拿本地绝对路径（主通道，宿主直接读文件）；
 * - 拖拽 / input file（浏览器回退）→ 读 File 为 base64（≤16MB）经 bytesB64 安装；
 * - 提交过程三态（busy / error）由 MarketCreateDialog 展示，错误展示宿主返回的具体原因。
 * 编辑模式（update=true + nameHint）：详情 ⋯ 菜单「编辑」= 重新上传同名技能包覆盖更新，
 * 名称锁定不可改（目录名 = 技能名，改了就是新装）。
 */
export default function SkillUpload({
  onSubmit,
  onClose,
  update = false,
  nameHint,
}: {
  onSubmit: (value: CreatedUpload) => Promise<void> | void;
  onClose: () => void;
  update?: boolean;
  nameHint?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<string | null>(null);
  const [size, setSize] = useState<number | null>(null);
  const [filePath, setFilePath] = useState<string | null>(null);
  const [bytesB64, setBytesB64] = useState<string | null>(null);
  const [name, setName] = useState(nameHint ?? "");
  const [drag, setDrag] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const accept = (fileName: string, fileSize: number | null) => {
    setFile(fileName);
    setSize(fileSize);
    setError(null);
    if (!update) setName((prev) => prev || stripExt(fileName));
  };

  const acceptBrowserFile = async (f: File) => {
    accept(f.name, f.size);
    if (f.size > MAX_BROWSER_BYTES) {
      setError("浏览器回退通道仅支持 ≤16MB 的安装包，请改用“点击选择”本地文件方式。");
      return;
    }
    try {
      setBytesB64(await fileToBase64(f));
    } catch {
      setBytesB64(null);
      setError("读取文件失败，请改用“点击选择”本地文件方式。");
    }
  };

  const clear = () => {
    setFile(null);
    setSize(null);
    setFilePath(null);
    setBytesB64(null);
    setError(null);
    if (inputRef.current) inputRef.current.value = "";
  };

  const choose = async () => {
    const path = await pickFileNative(FILTERS);
    // undefined = 浏览器环境，回退到原生 <input type=file>
    if (path === undefined) {
      inputRef.current?.click();
      return;
    }
    if (path === null) return; // 用户取消
    const base = path.split(/[\\/]/).pop() ?? path;
    accept(base, null);
    setFilePath(path);
  };

  const canSubmit = file !== null && name.trim() !== "" && !busy;

  const submit = async () => {
    if (file === null || name.trim() === "") return;
    if (filePath === null && bytesB64 === null) {
      setError("缺少安装包数据：请通过“点击选择”选取本地文件（或拖入 ≤16MB 的安装包）。");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSubmit({
        name: name.trim(),
        file,
        ...(filePath !== null ? { filePath } : {}),
        ...(bytesB64 !== null ? { bytesB64 } : {}),
        ...(update ? { update: true } : {}),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "安装失败，请稍后重试。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <MarketCreateDialog
      title={update ? "编辑技能（重新上传覆盖）" : "创建技能"}
      color="#a78bfa"
      submitLabel={update ? "覆盖更新" : "上传并安装"}
      canSubmit={canSubmit}
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
    >
      <div className={styles.cfLabel}>技能安装包</div>
      {file ? (
        <div className={`${styles.cfFile} ${styles.cfFileOn}`}>
          <span className={styles.cfFileIc}>{ICONS["filecheck"]}</span>
          <span className={styles.cfFileMain}>
            <span className={styles.cfFileName} title={file}>
              {file}
            </span>
            <span className={styles.cfFileMeta}>{formatSize(size)}</span>
          </span>
          <button type="button" className={styles.cfFileClear} aria-label="移除" onClick={clear}>
            {ICONS["x"]}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className={drag ? `${styles.cfDrop} ${styles.cfDropOn}` : styles.cfDrop}
          onClick={choose}
          onDragOver={(e) => {
            e.preventDefault();
            setDrag(true);
          }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDrag(false);
            const f = e.dataTransfer.files?.[0];
            if (f) void acceptBrowserFile(f);
          }}
        >
          <span className={styles.cfDropIc}>{ICONS["download"]}</span>
          <span className={styles.cfDropTitle}>点击选择本地文件，或拖拽到此处</span>
          <span className={styles.cfDropHint}>支持 .zip / .dsh 技能安装包</span>
        </button>
      )}
      <input
        ref={inputRef}
        type="file"
        accept=".zip,.dsh"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void acceptBrowserFile(f);
        }}
      />

      {file && (
        <div className={styles.cfHint}>
          {update
            ? `将用所选安装包覆盖同名技能「${name}」（旧内容替换、版本随包更新；系统内置技能不可编辑）。`
            : "安装后将读取其中的 <strong>SKILL.md</strong>（含 frontmatter 的 name / description）与伴生 scripts / references / assets，解压到用户技能根目录；校验失败会给出具体原因。"}
        </div>
      )}

      <div className={styles.cfLabel}>名称</div>
      <input
        className={styles.cfInput}
        value={name}
        disabled={update}
        placeholder="技能名（kebab-case，如 my-skill）"
        onChange={(e) => setName(e.target.value)}
      />
      {update && (
        <div className={styles.cfHint}>编辑模式名称锁定：技能目录名即技能名，改名请先卸载再安装。</div>
      )}
    </MarketCreateDialog>
  );
}
