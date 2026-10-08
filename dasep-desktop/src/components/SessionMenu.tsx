import { IconPencil, IconTrash } from "./icons";
import shell from "../styles/layout.module.scss";

/** 会话「…」弹出菜单：重命名 / 删除任务（由 .sess-menu 定位） */
export default function SessionMenu({
  onRename,
  onDelete,
}: {
  onRename: () => void;
  onDelete: () => void;
}) {
  return (
    <div className={shell.sessMenu} onClick={(e) => e.stopPropagation()}>
      <div className={shell.sessMenuItem} onClick={onRename}>
        <IconPencil />
        <span>重命名</span>
      </div>
      <div className={`${shell.sessMenuItem} ${shell.danger}`} onClick={onDelete}>
        <IconTrash />
        <span>删除任务</span>
      </div>
    </div>
  );
}