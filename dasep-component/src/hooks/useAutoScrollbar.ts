import { useCallback, useRef } from "react";

/** 滚动条只在滚动时出现：滚动时给元素写 data-sb="on"，停手 delay(ms) 后移除淡出。
 *  用 ref 回调实现，元素条件渲染（折叠/展开）时也能正确挂卸监听。 */
export function useAutoScrollbar<T extends HTMLElement>(delay = 1400) {
  const detach = useRef<(() => void) | null>(null);

  return useCallback(
    (el: T | null) => {
      detach.current?.();
      detach.current = null;
      if (!el) return;

      let timer = 0;
      const show = () => {
        el.dataset.sb = "on";
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          delete el.dataset.sb;
        }, delay);
      };

      el.addEventListener("scroll", show, { passive: true });
      detach.current = () => {
        el.removeEventListener("scroll", show);
        window.clearTimeout(timer);
        delete el.dataset.sb;
      };
    },
    [delay],
  );
}
