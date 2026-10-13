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

/** 多选动作模式：favorite=批量收藏（只勾未收藏消息）；unfavorite=批量取消收藏（只勾已收藏消息）；delete=删除（暂禁用）。 */
export type SelectionMode = "favorite" | "unfavorite" | "delete";

/** 多选 hook 的可选配置。 */
export interface MessageSelectionOptions {
  /**
   * 配对资格判定 `(id, mode) => boolean`：false 表示该消息在当前模式下**不可参与多选**
   * （选中/连带配对时被跳过）。典型用途：favorite 模式只允许未收藏消息、unfavorite 模式
   * 只允许已收藏消息参与，保证「未收藏的没有 checkbox，反之亦然」。
   */
  pairEligible?: (id: string, mode: SelectionMode) => boolean;
}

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

export function useMessageSelection(
  messages: readonly SelectableMessage[],
  opts?: MessageSelectionOptions,
): MessageSelection {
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

  // 模式感知的配对过滤（外部注入；缺省 = 全部可参与）。
  const pairEligible = opts?.pairEligible;
  const pairEligibleRef = useRef(pairEligible);
  pairEligibleRef.current = pairEligible;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  /** 展开 id（含配对），剔除当前模式下不可参与的消息。 */
  const eligibleOf = useCallback(
    (id: string, m: SelectionMode): string[] => {
      const eligible = pairEligibleRef.current;
      return idsOf(id).filter((x) => (eligible ? eligible(x, m) : true));
    },
    [idsOf],
  );

  const enterWith = useCallback(
    (id: string, m: SelectionMode) => {
      setActive(true);
      setMode(m);
      setSelected(new Set(eligibleOf(id, m)));
    },
    [eligibleOf],
  );

  const toggle = useCallback((id: string) => {
    setActive(true);
    const m = modeRef.current;
    setSelected((prev) => {
      const next = new Set(prev);
      const wantAdd = !next.has(id);
      for (const x of eligibleOf(id, m)) {
        if (wantAdd) next.add(x);
        else next.delete(x);
      }
      return next;
    });
  }, [eligibleOf]);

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
