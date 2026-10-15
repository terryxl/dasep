/**
 * useTheme —— 订阅全局主题选择（配合 src/store/themeStore.ts）。
 *
 * 挂 <html data-theme> 后所有 CSS 令牌即时换肤，颜色计算不在组件里；
 * 这里只供 UI（设置·外观）回显当前选择。
 */
import { useSyncExternalStore } from "react";
import {
  getResolvedTheme,
  getThemeChoice,
  setThemeChoice,
  subscribeTheme,
  type ResolvedTheme,
  type ThemeChoice,
} from "../store/themeStore.ts";

export function useTheme(): {
  /** 用户选择：dark | light | system。 */
  choice: ThemeChoice;
  /** 实际生效色系：dark | light（system 时为系统偏好解析结果）。 */
  resolved: ResolvedTheme;
  /** 切换并持久化。 */
  set: (next: ThemeChoice) => void;
} {
  const choice = useSyncExternalStore(subscribeTheme, getThemeChoice, getThemeChoice);
  const resolved = useSyncExternalStore(
    subscribeTheme,
    getResolvedTheme,
    getResolvedTheme,
  );
  return { choice, resolved, set: setThemeChoice };
}