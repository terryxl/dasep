/**
 * 消息多选状态（通用、与聊天窗口解耦）。
 *
 * 语义：
 *  - 聊天是「用户提问 → 模型回复」成对排列。选中其中一条，自动选中配对的另一条；
 *    取消其一也连带取消。后续「删除 / 分享」等批量动作都基于同一份选中集合。
 *  - 进入多选模式：点单条消息的删除/更多操作入口时 `enterWith(id)`（选中该条及其配对）。
 *  - 退出 / 清空：`clear()`。
 *
 * 本 hook 只依赖「有序消息 + role」，不引用任何聊天渲染细节，可被任意消息列表复用。
 */
import { useCallback, useMemo, useRef, useState } from "react";

export interface SelectableMessage {
  id: string;
  role: "user" | "ai" | string;
}

/** 计算 id → 配对 id（用户与其后第一条模型回复互为配对）。 */
function buildPairMap(messages: readonly SelectableMessage[]): Map<string, string> {
  const pair = new Map<string, string>();
  for (let i = 0; i < messages.length; i++) {
    const cur = messages[i];
    if (cur.role !== "user") continue;
    const next = messages[i + 1];
    if (next && next.role !== "user") {
      pair.set(cur.id, next.id);
      pair.set(next.id, cur.id);
    }
  }
  return pair;
}

export type SelectionMode = "favorite" | "delete";

export interface MessageSelection {
  /** 是否处于多选模式（控制 checkbox 是否显示、底部动作条是否出现）。 */
  active: boolean;
  /** 本次多选由哪个动作入口触发（决定底部条只显示收藏还是删除）。 */
  mode: SelectionMode;
  /** 当前选中的消息 id 集合（成对，含配对双方）。 */
  selectedIds: ReadonlySet<string>;
  /** 选中条数（用户展示用，已去重）。 */
  count: number;
  /** 以某条消息进入多选并选中它（及其配对）。 */
  enterWith: (id: string, mode: SelectionMode) => void;
  /** 切换某条消息的选中态，自动连带配对。 */
  toggle: (id: string) => void;
  /** 某条是否选中。 */
  isSelected: (id: string) => boolean;
  /** 退出多选并清空。 */
  clear: () => void;
}

export function useMessageSelection(messages: readonly SelectableMessage[]): MessageSelection {
  const [active, setActive] = useState(false);
  const [mode, setMode] = useState<SelectionMode>("delete");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());

  // 配对表随消息列表变化重算（流式新增消息也能正确配对）。
  const pairMap = useMemo(() => buildPairMap(messages), [messages]);
  const pairRef = useRef(pairMap);
  pairRef.current = pairMap;

  const idsOf = useCallback((id: string): string[] => {
    const pair = pairRef.current.get(id);
    return pair ? [id, pair] : [id];
  }, []);

  const enterWith = useCallback(
    (id: string, m: SelectionMode) => {
      setActive(true);
      setMode(m);
      setSelected(new Set(idsOf(id)));
    },
    [idsOf],
  );

  const toggle = useCallback((id: string) => {
    setActive(true);
    setSelected((prev) => {
      const next = new Set(prev);
      const wantAdd = !next.has(id);
      for (const x of idsOf(id)) {
        if (wantAdd) next.add(x);
        else next.delete(x);
      }
      return next;
    });
  }, [idsOf]);

  const clear = useCallback(() => {
    setActive(false);
    setSelected(new Set());
  }, []);

  const isSelected = useCallback((id: string) => selected.has(id), [selected]);

  return {
    active,
    mode,
    selectedIds: selected,
    count: selected.size,
    enterWith,
    toggle,
    isSelected,
    clear,
  };
}
