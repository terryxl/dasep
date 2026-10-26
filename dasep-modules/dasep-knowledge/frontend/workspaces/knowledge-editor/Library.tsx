import { useState } from "react";
import { getWorkspaceHost, toast } from "@dasep-ai/component";
import styles from "./library.module.scss";
import type { LibActive } from "./data/library";
import { useKnowledgeLibrary } from "./services/knowledge-library";
import { useKnowledgeRpc } from "./services/knowledge.rpc";
import LibrarySidebar from "./components/LibrarySidebar";
import LibraryMain from "./components/LibraryMain";

/** 读 File 内容为 base64（拖拽落盘通道：浏览器拿不到源路径，只能传内容）。 */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => {
      const url = fr.result as string;
      const i = url.indexOf(",");
      resolve(i >= 0 ? url.slice(i + 1) : url);
    };
    fr.onerror = () => reject(fr.error ?? new Error("读取文件失败"));
    fr.readAsDataURL(file);
  });
}

/**
 * 知识库页面（右侧工作区，非弹窗）。
 *
 * 两栏：左侧是**菜单组件**（LibrarySidebar：头部卡片 / 搜索 / 最近·本地产物 /
 * 我的空间·团队空间），右侧是**工作区组件**（LibraryMain）。
 * 内容**目录驱动**（真实 `~/.dasep/storage/knowledge/local`）：dirs=我的空间下的空间，
 * files=条目。新建/重命名/删除走目录 RPC（useKnowledgeLibrary）；删除由 UI 层弹确认。
 */
export default function Library() {
  const lib = useKnowledgeLibrary();
  const rpc = useKnowledgeRpc();
  const [uploading, setUploading] = useState(false);
  const [active, setActive] = useState<LibActive>({ zone: "recent" });
  const [search, setSearch] = useState("");
  // 折叠状态：分组 key（"mine"/"team"）与空间 key（空间 id = 目录 relPath）共用；
  // 默认展开「我的空间」、收起「团队空间」；空间（文件夹）默认展开（未记录 = 展开）。
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => ({
    mine: false,
    team: true,
  }));

  const onSelect = (a: LibActive) => {
    setActive(a);
    if (a.zone === "space" && a.spaceId) {
      setCollapsed((c) => ({ ...c, [a.spaceId as string]: false }));
      const group = lib.groups.find((g) => g.spaces.some((s) => s.id === a.spaceId))?.id;
      if (group) setCollapsed((c) => ({ ...c, [group]: false }));
    }
    if (a.zone === "group" && a.groupId) {
      setCollapsed((c) => ({ ...c, [a.groupId as string]: false }));
    }
  };

  const list = lib.listFor(active, search);
  const title = lib.titleFor(active);

  /** 手动上传：选本地文件 → 复制进 local/ + 摄取 → 刷新。 */
  const onUpload = async (): Promise<void> => {
    if (uploading) return;
    const host = getWorkspaceHost();
    if (!host || !host.pickFilesPaths) return;
    const paths = await host.pickFilesPaths();
    if (!paths || paths.length === 0) return;
    setUploading(true);
    try {
      for (const p of paths) await rpc.importFile(p);
      await lib.refresh();
    } catch (e) {
      console.error("[dasep-ui.library] 上传落盘失败", e);
    } finally {
      setUploading(false);
    }
  };

  /** 右侧拖拽落盘：读文件内容 → 写入当前目录 + 摄取 → 刷新。 */
  const onDropFiles = async (files: File[], targetRel: string): Promise<void> => {
    if (uploading || files.length === 0) return;
    setUploading(true);
    let ok = 0;
    try {
      for (const f of files) {
        const data = await fileToBase64(f);
        await rpc.importBuffer(targetRel, f.name, data);
        ok += 1;
      }
      await lib.refresh();
      toast(targetRel ? `已复制 ${ok} 个文件到「${targetRel}」` : `已复制 ${ok} 个文件到知识库根目录`, { kind: "success" });
    } catch (e) {
      console.error("[dasep-ui.library] 拖拽落盘失败", e);
      toast("拖拽落盘失败", { kind: "error" });
    } finally {
      setUploading(false);
    }
  };

  // 右侧列表（仅文件）的目录操作包装
  const onRenameFile = (relPath: string, title: string) => lib.rename(relPath, false, title);
  const onRemoveFile = (relPath: string) => lib.remove(relPath, false);

  return (
    <div className={styles.library}>
      <LibrarySidebar
        active={active}
        onSelect={onSelect}
        search={search}
        onSearch={setSearch}
        collapsed={collapsed}
        onToggle={(g) => setCollapsed((c) => ({ ...c, [g]: !c[g] }))}
        groups={lib.groups}
        items={lib.items}
        total={lib.total}
        loading={lib.loading}
        onCreate={lib.create}
        onRename={lib.rename}
        onRemove={lib.remove}
        onUpload={onUpload}
      />
      <LibraryMain
        active={active}
        search={search}
        title={title}
        list={list}
        loading={lib.loading}
        error={lib.error}
        onRename={onRenameFile}
        onRemove={onRemoveFile}
        onUpload={onUpload}
        uploading={uploading}
        onRefresh={lib.refresh}
        onDropFiles={onDropFiles}
      />
    </div>
  );
}
