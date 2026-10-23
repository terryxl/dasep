import { useRef, useState } from "react";
import MarketCreateDialog from "./MarketCreateDialog";
import { ICONS } from "@dasep-ai/component"
import { pickFileNative } from "../../lib/nativeFilePicker";
import type { CreatedUpload } from "./market.data";
import styles from "../../styles/market.module.scss";

const FILTERS = [{ name: "技能安装包", extensions: ["zip", "dsh", "json"] }];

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

/** 上传技能表单：从本地选择安装包并导入。 */
export default function SkillUpload({
  onSubmit,
  onClose,
}: {
  onSubmit: (value: CreatedUpload) => void;
  onClose: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<string | null>(null);
  const [size, setSize] = useState<number | null>(null);
  const [name, setName] = useState("");
  const [drag, setDrag] = useState(false);

  const accept = (fileName: string, fileSize: number | null) => {
    setFile(fileName);
    setSize(fileSize);
    setName((prev) => prev || stripExt(fileName));
  };

  const clear = () => {
    setFile(null);
    setSize(null);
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
  };

  const canSubmit = file !== null && name.trim() !== "";

  return (
    <MarketCreateDialog
      title="上传技能"
      color="#a78bfa"
      submitLabel="上传并安装"
      canSubmit={canSubmit}
      onClose={onClose}
      onSubmit={() => onSubmit({ name: name.trim(), file: file ?? "" })}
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
            if (f) accept(f.name, f.size);
          }}
        >
          <span className={styles.cfDropIc}>{ICONS["download"]}</span>
          <span className={styles.cfDropTitle}>点击选择本地文件，或拖拽到此处</span>
          <span className={styles.cfDropHint}>支持 .zip / .dsh / .json 技能安装包</span>
        </button>
      )}
      <input
        ref={inputRef}
        type="file"
        accept=".zip,.dsh,.json"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) accept(f.name, f.size);
        }}
      />

      {file && (
        <div className={styles.cfHint}>
          已识别为技能安装包，安装后将读取其中的 <strong>skill.json</strong> 与入口文件（占位预览）。
        </div>
      )}

      <div className={styles.cfLabel}>名称</div>
      <input
        className={styles.cfInput}
        value={name}
        placeholder="上传后显示的名称"
        onChange={(e) => setName(e.target.value)}
      />
    </MarketCreateDialog>
  );
}