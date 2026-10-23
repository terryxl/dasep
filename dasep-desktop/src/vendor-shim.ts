/**
 * 共享运行时依赖闸口（vendor-shim）。
 *
 * 功能模块以 library mode 独立打包，且 external 了 react / react-dom /
 * react/jsx-runtime / dasep-common / dasep-component：这些依赖由壳在运行时提供，
 * 避免每模块自带一份（React 多实例会导致 hook 跨边界失效，dasep-common /
 * dasep-component 多实例会破坏装配契约单例）。
 *
 * 但浏览器原生 ESM 无法解析裸说明符（"react" / "dasep-common" / "dasep-component"）
 * ——dev 下靠 Vite transform 重写裸说明符，生产（静态伺服、无 Vite）必须靠 import map。
 * 本文件**显式 re-export** 上述全部依赖，被单独打包成 vendor-shim chunk；壳在构建期把
 * import map 的 react / react-dom / react-dom/client / react/jsx-runtime / dasep-common /
 * dasep-component 全部映射到本 chunk，模块运行时即可取到与壳同一份的单例。
 *
 * 注意：`react` 的类型声明（@types/react）是 `export = React` 形态，不能 `export * from
 * "react"`（TS2498），故此处用 `import * as React` + `export { React }` 提供命名空间整体，
 * 再具名 re-export 壳与模块实际消费的运行时符号（清单随使用面增长，见各 frontend 的
 * `import { ... } from "react"`）。
 */
import * as React from "react";
export { React };
export {
  useState,
  useEffect,
  useRef,
  useCallback,
  useMemo,
  useSyncExternalStore,
  useLayoutEffect,
  Suspense,
  lazy,
  memo,
  Fragment,
  StrictMode,
  Component,
  createElement,
} from "react";
export * from "react-dom";
export * from "react-dom/client";
export * from "react/jsx-runtime";
export * from "@dasep-ai/common";
export * from "@dasep-ai/component";
