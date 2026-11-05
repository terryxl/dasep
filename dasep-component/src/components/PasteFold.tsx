/**
 * 粘贴长文本折叠气泡（2026-11-05 v3）—— 三个聊天输入框共用：
 * 主程序聊天（dasep-component chat-view Composer）、数字员工单聊（ChatPanel）、
 * 数字员工群聊（TeamChat，经同一 ChatComposer）。
 *
 * v3 行为（用户口径：不要附件样式）：
 *  - 粘贴文本超过 **5 行 或 500 字** → 不插入 textarea，收纳成一个小气泡块
 *    （块里直接预览文本本身，无文件图标）；✕ 常驻在气泡**上方靠左**。
 *  - **点击气泡** → 全文展开进输入框（插在光标处），气泡随之移除；
 *  - 发送时由 `compose(value)` 把未展开的折叠内容按序拼在正文前 ——
 *    发出去的消息就是一段普通文本，没有任何附件/标记形态。
 *
 * 用法（受控输入框两端各接一次）：
 * ```tsx
 * const folds = useFoldedPastes();
 * <textarea onPaste={(e) => { if (folds.intercept(e)) return; }} />
 * <FoldPasteChips items={folds.items} onRemove={folds.remove} onExpand={expandFold} />
 * // 发送：
 * onSend(folds.compose(text)); folds.clear();
 * ```
 */
import { useCallback, useRef, useState, type ClipboardEvent as ReactClipboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { ICONS } from './icons.tsx';
import styles from './PasteFold.module.scss';

/** 折叠阈值：超过 5 行…… */
export const PASTE_FOLD_MAX_LINES = 5;
/** ……或超过 500 字。 */
export const PASTE_FOLD_MAX_CHARS = 500;

/** 该段粘贴文本是否应折叠为气泡。 */
export function shouldFoldPaste(text: string): boolean {
  if (text === '') return false;
  if (text.length > PASTE_FOLD_MAX_CHARS) return true;
  return text.split('\n').length > PASTE_FOLD_MAX_LINES;
}

/** 一条折叠的粘贴内容。 */
export interface FoldedPasteItem {
  id: string;
  text: string;
}

/** `useFoldedPastes` 对外暴露的操作集。 */
export interface FoldedPastesApi {
  readonly items: readonly FoldedPasteItem[];
  readonly isEmpty: boolean;
  /**
   * textarea 的 onPaste 首个处理：返回 true = 已接管为折叠气泡（调用方直接 return）；
   * 返回 false = 普通短文本，走原有默认行为（文件接管等逻辑不受影响）。
   */
  intercept(e: ReactClipboardEvent<HTMLTextAreaElement>): boolean;
  remove(id: string): void;
  clear(): void;
  /** 发送组装：折叠内容按序拼在正文前（普通文本）；无折叠时原样返回 value。 */
  compose(value: string): string;
}

let pasteFoldSeq = 0;

export function useFoldedPastes(): FoldedPastesApi {
  const [items, setItems] = useState<readonly FoldedPasteItem[]>([]);

  const intercept = useCallback((e: ReactClipboardEvent<HTMLTextAreaElement>): boolean => {
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (!shouldFoldPaste(text)) return false;
    e.preventDefault();
    pasteFoldSeq += 1;
    const item: FoldedPasteItem = { id: `pf-${Date.now().toString(36)}-${pasteFoldSeq}`, text };
    setItems((prev) => [...prev, item]);
    return true;
  }, []);

  const remove = useCallback((id: string) => {
    setItems((prev) => prev.filter((it) => it.id !== id));
  }, []);

  const clear = useCallback(() => setItems([]), []);

  const compose = useCallback(
    (value: string): string => {
      if (items.length === 0) return value;
      const head = items.map((it) => it.text).join('\n\n');
      return value.trim() !== '' ? `${head}\n\n${value}` : head;
    },
    [items],
  );

  return { items, isEmpty: items.length === 0, intercept, remove, clear, compose };
}

/** 气泡行的对外 props。 */
export interface FoldPasteChipsProps {
  items: ReadonlyArray<FoldedPasteItem>;
  onRemove: (id: string) => void;
  /** 点击气泡：把全文展开进输入框（由调用方插到光标处），本组件随后移除该条。 */
  onExpand: (id: string, text: string) => void;
}

/** 单条气泡的悬浮完整内容预览（portal 到 body，避免被输入盒圆角裁切）。 */
interface TipState {
  item: FoldedPasteItem;
  x: number;
  y: number;
}

/**
 * 折叠气泡行：渲染在输入框内、textarea 上方。
 * - 气泡里直接预览粘贴文本（两行截断），无图标、无附件观感；
 * - ✕ 常驻在气泡上方靠左，点击移除这条；
 * - 点击气泡正文 → onExpand 交给调用方展开进输入框。
 */
export function FoldPasteChips({ items, onRemove, onExpand }: FoldPasteChipsProps) {
  const [tip, setTip] = useState<TipState | null>(null);
  const tipTimer = useRef<number | null>(null);

  if (items.length === 0) return null;

  return (
    <div className={styles.row} role="list" aria-label="折叠的粘贴内容">
      {items.map((it) => (
        <div key={it.id} className={styles.cell} role="listitem">
          {/* ✕：常驻在气泡上方靠左（非 hover 滑出） */}
          <button
            type="button"
            className={styles.bubbleDel}
            aria-label="删除这条粘贴内容"
            title="删除"
            onClick={() => onRemove(it.id)}
          >
            {ICONS['x']}
          </button>
          <div
            className={styles.bubble}
            role="button"
            tabIndex={0}
            title="点击展开到输入框"
            onClick={() => onExpand(it.id, it.text)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onExpand(it.id, it.text);
              }
            }}
            onMouseEnter={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              if (tipTimer.current !== null) window.clearTimeout(tipTimer.current);
              tipTimer.current = window.setTimeout(() => {
                setTip({ item: it, x: rect.left, y: rect.top });
              }, 120);
            }}
            onMouseLeave={() => {
              if (tipTimer.current !== null) {
                window.clearTimeout(tipTimer.current);
                tipTimer.current = null;
              }
              setTip(null);
            }}
          >
            <span className={styles.bubbleText}>{it.text}</span>
          </div>
        </div>
      ))}
      {tip !== null &&
        createPortal(
          <div
            className={styles.tip}
            style={{ left: Math.max(8, tip.x), top: Math.max(8, tip.y - 8) }}
            onMouseEnter={() => {
              // 悬浮到面板上不消失（面板在气泡上方，中间可能有缝隙）
              if (tipTimer.current !== null) {
                window.clearTimeout(tipTimer.current);
                tipTimer.current = null;
              }
            }}
            onMouseLeave={() => setTip(null)}
          >
            <pre className={styles.tipPre}>{tip.item.text}</pre>
            <div className={styles.tipFoot}>共 {tip.item.text.length} 字 · 点击气泡展开到输入框</div>
          </div>,
          document.body,
        )}
    </div>
  );
}
