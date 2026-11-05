/**
 * 粘贴长文本折叠（2026-11-05 v5 内联版）—— 三个聊天输入框共用：
 * 主程序聊天（dasep-component chat-view Composer）、数字员工单聊（ChatPanel）、
 * 数字员工群聊（TeamChat，经同一 ChatComposer）。
 *
 * v5 行为（用户口径：气泡必须与已输入的文字**同一行**——真内联，不是上方另起一行）：
 *  - 粘贴文本超过 **100 行 或 2000 字** → 不插入原文，而是在光标处插入一段
 *    **不换行空格占位串**（MARKER，视觉上是空白）；调用方的**镜像层**在占位处
 *    画出一个气泡（预览文本 + 圆角边框）——气泡就长在文字行内，与前后文字同行。
 *  - **点击占位气泡**（调用方在 textarea onClick 里用 `scanMarkers` 命中检测）→
 *    全文原位展开（占位串被替换为全文）；
 *  - **悬停气泡**：调用方用 `scanMarkers` + 镜像 span 矩形定位，在气泡左端上层
 *    悬浮 ✕，点击移除该条；
 *  - 发送时 `compose(value)` 把每段占位串**原位替换**为全文（占位被手动删掉的
 *    内容拼在正文前）——发出去的消息就是一段普通文本，没有任何附件/标记形态。
 *
 * 占位串格式：`\u00A0 × (MARKER_MIN_LEN + slot)`，slot 0..MARKER_SLOTS-1；
 * 长度即 id（互不相同，正则按长度段匹配）。用 nbsp 的原因：不参与折行（气泡
 * 恒在一行）、宽度与镜像层逐像素一致、用户误删半截只是少几个空白字符（无残留）。
 *
 * 用法（受控输入框两端各接一次）：
 * ```tsx
 * const folds = useFoldedPastes();
 * <textarea onPaste={(e) => {
 *   const marker = folds.intercept(e);
 *   if (marker !== null) { 在光标处插入 marker 并摆光标; }
 * }} onClick={…scanMarkers 命中 → folds.expandMarker(id) 原位替换…} />
 * // 镜像层：foldSpans = scanMarkers(text) → 占位处画气泡（见 Composer refMarks）
 * // 发送：
 * onSend(folds.compose(text)); folds.clear();
 * ```
 */
import { useCallback, useState, type ClipboardEvent as ReactClipboardEvent, type ReactNode } from 'react';
import { ICONS } from './icons.tsx';
import styles from './PasteFold.module.scss';

/** 折叠阈值：超过 100 行…… */
export const PASTE_FOLD_MAX_LINES = 100;
/** ……或超过 2000 字。 */
export const PASTE_FOLD_MAX_CHARS = 2000;

/** 占位串最短长度（slot 0）；每 +1 一个 slot。40 个 nbsp ≈ 11em，够画气泡。 */
export const MARKER_MIN_LEN = 40;
/** slot 总数 = 同一输入框最多同时折叠几条。 */
export const MARKER_SLOTS = 8;

/** 该段粘贴文本是否应折叠为占位气泡。 */
export function shouldFoldPaste(text: string): boolean {
  if (text === '') return false;
  if (text.length > PASTE_FOLD_MAX_CHARS) return true;
  return text.split('\n').length > PASTE_FOLD_MAX_LINES;
}

/** 生成第 slot 号占位串（长度即 id）。 */
export function markerOfSlot(slot: number): string {
  return '\u00A0'.repeat(MARKER_MIN_LEN + slot);
}

/** 从占位串反解 slot；不是合法占位串返回 -1。 */
export function slotOfMarker(marker: string): number {
  const n = marker.length;
  return n >= MARKER_MIN_LEN && n < MARKER_MIN_LEN + MARKER_SLOTS ? n - MARKER_MIN_LEN : -1;
}

/** 扫描 text 里的全部占位串（按出现顺序）：[{ id, start, end }]，供命中检测与镜像渲染。 */
export function scanMarkers(text: string): ReadonlyArray<{ id: number; start: number; end: number }> {
  const out: { id: number; start: number; end: number }[] = [];
  const re = new RegExp(`\\u00A0{${MARKER_MIN_LEN},${MARKER_MIN_LEN + MARKER_SLOTS - 1}}`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push({ id: slotOfMarker(m[0]), start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** 一条折叠的粘贴内容。 */
export interface FoldedPasteItem {
  /** 占位 slot（0..7），与占位串长度一一对应。 */
  slot: number;
  text: string;
}

/** `useFoldedPastes` 对外暴露的操作集。 */
export interface FoldedPastesApi {
  readonly items: readonly FoldedPasteItem[];
  readonly isEmpty: boolean;
  /**
   * textarea 的 onPaste 首个处理：返回占位串 = 已接管（调用方把占位串插到光标处）；
   * 返回 null = 普通短文本/文件粘贴，走原有默认行为。
   */
  intercept(e: ReactClipboardEvent<HTMLTextAreaElement>): string | null;
  /** 点击占位气泡：按 slot 取出全文并移除该条；slot 无对应内容时返回 null。 */
  expandSlot(slot: number): string | null;
  /** ✕ 移除：按 slot 删条目（调用方再把占位串从正文里删掉）。 */
  removeSlot(slot: number): void;
  clear(): void;
  /**
   * 发送组装：把正文里的每段占位串**原位替换**为全文；占位已被删掉的内容
   * 按折叠顺序拼在正文前（不丢内容）。无折叠时原样返回 value。
   */
  compose(value: string): string;
}

let pasteFoldSeq = 0;
void pasteFoldSeq;

export function useFoldedPastes(): FoldedPastesApi {
  const [items, setItems] = useState<readonly FoldedPasteItem[]>([]);

  const intercept = useCallback((e: ReactClipboardEvent<HTMLTextAreaElement>): string | null => {
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (!shouldFoldPaste(text)) return null;
    // 空闲 slot：第一个未被占用的（正常路径与 setState 回调同源一致；仅当同一渲染
    // 批内连续两次长粘贴（几乎不可能）才可能撞号，撞号只影响预览归属，可接受）
    const used = new Set(items.map((it) => it.slot));
    let slot = 0;
    while (slot < MARKER_SLOTS && used.has(slot)) slot += 1;
    if (slot >= MARKER_SLOTS) return null; // 满 8 条：放弃折叠（不拦截粘贴）——极边缘
    const slotHit = slot;
    e.preventDefault();
    setItems((prev) => {
      if (prev.some((it) => it.slot === slotHit)) return prev;
      return [...prev, { slot: slotHit, text }];
    });
    return markerOfSlot(slotHit);
  }, [items]);

  const expandSlot = useCallback(
    (slot: number): string | null => {
      const hit = items.find((it) => it.slot === slot);
      if (hit === undefined) return null;
      setItems((prev) => prev.filter((it) => it.slot !== slot));
      return hit.text;
    },
    [items],
  );

  const removeSlot = useCallback((slot: number) => {
    setItems((prev) => prev.filter((it) => it.slot !== slot));
  }, []);

  const clear = useCallback(() => setItems([]), []);

  const compose = useCallback(
    (value: string): string => {
      if (items.length === 0) return value;
      // 原位替换：正文里的每段占位串换成对应全文
      let out = value;
      let leftover: string[] = [];
      out = out.replace(
        new RegExp(`\\u00A0{${MARKER_MIN_LEN},${MARKER_MIN_LEN + MARKER_SLOTS - 1}}`, 'g'),
        (mk) => {
          const slot = slotOfMarker(mk);
          const hit = items.find((it) => it.slot === slot);
          if (hit === undefined) return ''; // 占位还在、条目已没了：占位静默消失
          return hit.text;
        },
      );
      // 占位被用户删掉的内容：拼在正文前（顺序 = items 顺序）
      const present = new Set(scanMarkers(value).map((s) => s.id));
      leftover = items.filter((it) => !present.has(it.slot)).map((it) => it.text);
      if (leftover.length === 0) return out;
      const head = leftover.join('\n\n');
      return out.trim() !== '' ? `${head}\n\n${out}` : head;
    },
    [items],
  );

  return { items, isEmpty: items.length === 0, intercept, expandSlot, removeSlot, clear, compose };
}

/**
 * 镜像层内容（粘贴折叠部分）：把 text 里的占位串包成 `.pasteMark` span，
 * 并在 span 里挂绝对定位的气泡视觉（边框/底色/预览文字）——不占排版空间，
 * 镜像层与 textarea 的逐像素对齐不被破坏。员工单聊/群聊的镜像层没有 #token，
 * 直接整层渲染本组件；主程序 Composer 的镜像层自行把占位 span 合进 refMarks。
 */
export function PasteMirrorContent({
  text,
  items,
}: {
  text: string;
  items: ReadonlyArray<FoldedPasteItem>;
}) {
  const spans = scanMarkers(text);
  if (spans.length === 0) {
    return (
      <>
        {text}
        {'\u200b'}
      </>
    );
  }
  const out: ReactNode[] = [];
  let cursor = 0;
  for (const s of spans) {
    if (s.start > cursor) out.push(text.slice(cursor, s.start));
    const preview = items.find((it) => it.slot === s.id)?.text.split('\n', 1)[0] ?? '';
    out.push(
      <span key={s.start} className={styles.pasteMark} data-paste-slot={s.id}>
        {text.slice(s.start, s.end)}
        <span className={styles.pasteBubble}>
          <span className={styles.pastePreview}>{preview}</span>
        </span>
      </span>,
    );
    cursor = s.end;
  }
  if (cursor < text.length) out.push(text.slice(cursor));
  out.push('\u200b');
  return <>{out}</>;
}

/** 悬停占位气泡时的 ✕（主程序 / 员工共用）：盖在 textarea 上层，left 已由调用方 +3px 避开气泡边框。 */
export function PasteDelButton({
  x,
  y,
  onDelete,
  onKeep,
  onLeave,
}: {
  x: number;
  y: number;
  onDelete: () => void;
  /** 鼠标移到 ✕ 上：调用方取消「移出 textarea 自清」定时器（防闪烁）。 */
  onKeep: () => void;
  /** 鼠标离开 ✕：隐藏。 */
  onLeave: () => void;
}) {
  return (
    <button
      type="button"
      className={styles.pasteDel}
      style={{ left: x, top: y }}
      aria-label="删除这条粘贴内容"
      title="删除"
      onClick={onDelete}
      onMouseEnter={onKeep}
      onMouseLeave={onLeave}
    >
      {ICONS['x']}
    </button>
  );
}

/**
 * 气泡相对占位 span 的左右内缩（与 PasteFold.module.scss 的 .pasteBubble left/right 同步）。
 * 镜像层 overflow:hidden，向外扩会裁掉圆角；向内缩既保圆角又与前后文字留出空白。
 */
export const PASTE_BUBBLE_INSET = 10;

/**
 * 鼠标坐标命中哪个占位气泡 → 返回 slot；没点在气泡上返回 null。
 * 用**坐标**而不是光标位置判定：点气泡本体（含靠近边缘）才展开，点在气泡后面的
 * 文字/空白处（光标可能正好落在占位串 end 边界）不会误展开。
 */
export function hitPasteSlotAt(mirror: HTMLElement | null, clientX: number, clientY: number): number | null {
  if (mirror === null) return null;
  let hit: number | null = null;
  mirror.querySelectorAll<HTMLElement>('[data-paste-slot]').forEach((span) => {
    const r = span.getBoundingClientRect();
    if (
      clientX >= r.left + PASTE_BUBBLE_INSET - 2 &&
      clientX <= r.right - PASTE_BUBBLE_INSET + 2 &&
      clientY >= r.top - 2 &&
      clientY <= r.bottom + 2
    ) {
      hit = Number(span.dataset.pasteSlot);
    }
  });
  return hit;
}

/**
 * 光标**真正落在占位串内部**时把 caret 藏起来（textarea 的竖线会画在气泡上层）。
 *
 * ⚠️ 判定必须**严格内含**（不含 start / end 边界）：气泡已左右内缩 10px，光标停在
 * start / end 时竖线本来就画在气泡外侧的空白里 —— 那正是用户在气泡前后打字的正常
 * 位置。把边界也算进去会变成「光标不见了、但还能打字」。有选区时一律恢复。
 */
export function syncPasteCaret(
  el: HTMLTextAreaElement,
  spans: ReadonlyArray<{ start: number; end: number }>,
): void {
  const a = el.selectionStart ?? -1;
  const b = el.selectionEnd ?? a;
  const inside = a >= 0 && a === b && spans.some((s) => a > s.start && a < s.end);
  el.style.caretColor = inside ? 'transparent' : '';
}
