import { useState } from "react";
import { getDefaultLogger } from '@dasep-ai/common'
const log = getDefaultLogger("dasep-ui.quick-chips")
import { quickCommands } from "../../../data/home";
import { IconPencil } from "@dasep-ai/component"
import home from "../../styles/home.module.scss";

/** 快捷指令行：「汇总本月采购对账单」等 chips + 编辑（删除/新增）
 *  放大/最大化按钮已上移到聊天框右侧（Composer.cArea），不在此处。 */
export default function QuickChips({
  onPick,
  showChips = true,
}: {
  onPick: (value: string) => void;
  showChips?: boolean;
}) {
  const [list, setList] = useState(quickCommands);
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");

  const commit = () => {
    const v = draft.trim();
    if (v) {
      setList((prev) => [...prev, v]);
      setDraft("");
    }
    setAdding(false);
    setEditing(false);
  };

  return (
    <>
      {showChips && (
        <div className={home.qbChips}>
          {list.map((v, i) => (
            <span
              key={`${v}-${i}`}
              className={editing ? `${home.chip} ${home.removing}` : home.chip}
              title={editing ? "删除此快捷指令" : "发送此指令"}
              onClick={() => {
                if (editing) setList(list.filter((_, idx) => idx !== i));
                else {
                  log.info("用户点击快捷指令", { op: "pick-quick", where: "components/chat/QuickChips.tsx#chipClick", fields: { text: v } });
                  onPick(v);
                }
              }}
            >
              {editing ? (
                <>
                  {v}
                  <span className={home.x}>✕</span>
                </>
              ) : (
                v
              )}
            </span>
          ))}
          {editing && (
            <span className={`${home.chip} ${home.plus}`} onClick={() => setAdding(true)}>
              + 新指令
            </span>
          )}
        </div>
      )}
      {showChips && (
        <button
          className={editing ? `${home.qbEdit} ${home.on}` : home.qbEdit}
          aria-label="编辑快捷指令"
          onClick={() => {
            setEditing((v) => !v);
            setAdding(false);
          }}
        >
          <IconPencil />
        </button>
      )}
      {showChips && adding && (
        <div className={`${home.qbAddbar} ${home.show}`}>
          <input
            autoFocus
            value={draft}
            placeholder="输入新的快捷指令，回车确认…"
            aria-label="新快捷指令"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commit();
              }
            }}
          />
          <button className={home.qbDone} onClick={commit}>
            添加
          </button>
        </div>
      )}
    </>
  );
}