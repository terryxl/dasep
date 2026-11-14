/**
 * 聊天输入框 textarea 随内容自适应高度：最少 minLines 行、最多 maxLines 行，
 * 超过 maxLines 才固定高度并出现竖滚动条。
 *
 * 三处输入盒共用：主程序 Chat 页（`chat-view/components/chat/Composer.tsx`）、
 * 数字员工单聊 / 群聊 / 会议室（`dasep-employee` 的 `ChatComposer.tsx`）。
 * 两边都是「textarea + 绝对定位的文字透明镜像层」结构（标签底色 / 粘贴占位气泡），
 * 所以本 hook 除了高度还顺带维护 `--sb`：镜像层靠它让开滚动条宽度，否则折行位置
 * 会与 textarea 错位、底色飘到别的字上。
 *
 * 为什么不用 CSS `field-sizing: content` / 纯 `max-height`：
 * - 盒型要在 12 行处**恰好**长出滚动条、少于 12 行时**一条滚动条都不显示**，
 *   `overflow-y: auto` 常驻会残留滚动条槽，纯 CSS 无法按内容开关；
 * - 壳跑在 WebView2 上，`field-sizing` 的 Chromium 版本门槛不保证；
 * - 滚动条出现/消失会改变内容区宽度 → 折行数变 → 高度变，必须一次同步测量，
 *   否则在 12 行临界点会来回抖。
 *
 * 使用前提：textarea 的 `rows` 必须是 1（测量时临时把 height 置 auto，
 * rows 会作为最小高度参与计算，写 2/3 会让「1 行」永远量不出来）。
 * 最小高度由下面的 minLines 在 JS 里控制，不靠 rows。
 */
import { useCallback, useLayoutEffect, type RefObject } from 'react'

/** 输入框最多显示的行数，超过则固定在这个高度并出现内滚动条。 */
export const COMPOSER_MAX_LINES = 12

/** 输入框最少显示的行数：空态与「刚敲第一个字」必须等高，见 minLines 注释。 */
export const COMPOSER_MIN_LINES = 2

export interface AutoResizeOptions {
  /** 最多显示几行，默认 12。 */
  maxLines?: number
  /**
   * 最少显示几行，默认 2。空态与有内容时共用同一个下限，绝不能「空态 2 行、一有输入
   * 就降到 1 行」—— 早期版本这么做过，两个可见 bug：
   * - 主程序：敲第一个字时输入框突然矮一行（长 placeholder 撑出的空态更明显）；
   * - 员工单聊/群聊：`.chatInputArea` 是 `align-items: flex-end`，右侧竖排圆钮列有
   *   64px 高，textarea 缩到 1 行后被推到容器底部，刚输入的文字直接「掉到下一行」。
   * 统一 2 行起：1~2 行同高，第 3 行才开始长，12 行封顶。
   */
  minLines?: number
}

export function useAutoResizeTextarea(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  options: AutoResizeOptions = {},
): void {
  const maxLines = options.maxLines ?? COMPOSER_MAX_LINES
  const minLines = options.minLines ?? COMPOSER_MIN_LINES

  /** 量一次 → 写回高度 / overflow / --sb。不闭包 value，保证引用稳定（ResizeObserver 只挂一次）。 */
  const measure = useCallback(() => {
    const el = ref.current
    if (el === null) return

    const cs = getComputedStyle(el)
    const fontSize = Number.parseFloat(cs.fontSize) || 14
    const lineHeight = Number.parseFloat(cs.lineHeight) || fontSize * 1.6
    const extra =
      (Number.parseFloat(cs.paddingTop) || 0) +
      (Number.parseFloat(cs.paddingBottom) || 0) +
      (Number.parseFloat(cs.borderTopWidth) || 0) +
      (Number.parseFloat(cs.borderBottomWidth) || 0)

    const min = Math.ceil(lineHeight * minLines + extra)
    const max = Math.ceil(lineHeight * maxLines + extra)

    // 测量前解除高度与滚动约束：带滚动条时内容区窄一条、折行更多，量出来的
    // scrollHeight 会偏大；不临时关掉，滚动条来去会在 12 行临界点自激抖动。
    const savedMaxHeight = el.style.maxHeight
    el.style.height = 'auto'
    el.style.maxHeight = 'none'
    el.style.overflowY = 'hidden'
    const content = el.scrollHeight

    const next = Math.min(Math.max(content, min), max)
    el.style.height = `${next}px`
    el.style.maxHeight = savedMaxHeight
    // 只有真的超过 maxLines 行才放滚动条；12 行及以内 hidden，一条槽都不留。
    el.style.overflowY = content > max ? 'auto' : 'hidden'

    // 上面这一行若改成 auto，浏览器同步布局后滚动条已出现；此时读差值才准。
    // 父节点同时是镜像层的定位/继承基准（.c-text-stack / .chatInputShell）。
    const parent = el.parentElement
    if (parent !== null) {
      parent.style.setProperty('--sb', `${el.offsetWidth - el.clientWidth}px`)
    }
  }, [ref, maxLines, minLines])

  // 文本变化（打字、粘贴折叠 chip 展开、发送后清空）→ layout 阶段重算，不闪一下
  useLayoutEffect(() => {
    measure()
  }, [value, measure])

  // 宽度变化（窗口缩放 / 分屏 / 放大窗）会改变折行数 → 也要重算。
  // ★ 两条防自激约束（2026-11-14 修「ResizeObserver loop completed with undelivered notifications」）：
  //  1. 判据用 `offsetWidth` 而非 `clientWidth`：12 行临界点 `overflowY` 在 hidden/auto 间
  //     切换会让 clientWidth 差一条滚动条宽，用它判定会误以为「宽度变了」→ 反复 measure。
  //  2. `measure()` 必须错帧到 rAF：它会同步写**被观察元素自身**的 height / overflowY /
  //     --sb，在 ResizeObserver 通知分发期间写尺寸会立刻产生新通知，Chromium 就抛上面那条
  //     error。打字时走的另一条 `useLayoutEffect[value]` 仍是 layout 阶段同步重算，不会闪。
  useLayoutEffect(() => {
    const el = ref.current
    if (el === null || typeof ResizeObserver === 'undefined') return
    let lastWidth = el.offsetWidth
    let raf = 0
    const ro = new ResizeObserver(() => {
      const w = el.offsetWidth
      if (w === lastWidth) return
      lastWidth = w
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => { measure() })
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      cancelAnimationFrame(raf)
    }
  }, [ref, measure])
}
