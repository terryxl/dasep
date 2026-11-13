/**
 * 聊天输入框 textarea 随内容自适应高度：最高 maxLines 行，超过才出现竖滚动条。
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
 */
import { useCallback, useLayoutEffect, type RefObject } from 'react'

/** 输入框最多显示的行数，超过则固定在这个高度并出现内滚动条。 */
export const COMPOSER_MAX_LINES = 12

export interface AutoResizeOptions {
  /** 最多显示几行，默认 12。 */
  maxLines?: number
  /**
   * 空内容（只有 placeholder）时保留几行，默认 2。
   * 主程序的 placeholder 是一长串 `# / @` 用法提示，压到 1 行会被裁掉；
   * 一旦有真实输入就按实际行数（最小 1 行）走，不浪费垂直空间。
   */
  emptyLines?: number
}

export function useAutoResizeTextarea(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  options: AutoResizeOptions = {},
): void {
  const maxLines = options.maxLines ?? COMPOSER_MAX_LINES
  const emptyLines = options.emptyLines ?? 2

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

    const minLines = el.value === '' ? emptyLines : 1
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
  }, [ref, maxLines, emptyLines])

  // 文本变化（打字、粘贴折叠 chip 展开、发送后清空）→ layout 阶段重算，不闪一下
  useLayoutEffect(() => {
    measure()
  }, [value, measure])

  // 宽度变化（窗口缩放 / 分屏 / 放大窗）会改变折行数 → 也要重算。
  // 只认宽度真的变了才动手：改 height 本身也会触发 ResizeObserver，不过滤会自激循环。
  useLayoutEffect(() => {
    const el = ref.current
    if (el === null || typeof ResizeObserver === 'undefined') return
    let lastWidth = el.clientWidth
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth
      if (w === lastWidth) return
      lastWidth = w
      measure()
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref, measure])
}
