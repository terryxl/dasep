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
import * as JsxRuntime from "react/jsx-runtime";
import * as ReactDOM from "react-dom";
import * as ReactDOMClient from "react-dom/client";

/* 命名空间整体：兜底（`import * as React from "react"` 形态的消费方走这里）。 */
export { React, JsxRuntime, ReactDOM, ReactDOMClient };

/**
 * 具名导出必须**逐个取变量再导出**（`export const { useState } = React`），不能写
 * `export { useState } from "react"` —— react 是 CJS，经 Vite/Rollup 的 interop 后具名 re-export
 * 会被降级成命名空间引用（`reactExports` / `jsxRuntimeExports`），产物的 `export{...}` 里
 * **查不到 `useState`/`jsx`/`createRoot` 这些字面名**；而经 import map 解析裸说明符的模块 bundle
 * 只能按字面名取，于是生产报 `does not provide an export named 'useState'`（dev 不受影响）。
 * 同理这里不能再 `export * from "react-dom"` 等 —— 会与下面的显式导出重名（TS2308）。
 *
 * 清单随模块/壳的实际使用面增长：每加一个 react 具名符号，就要在这里补一项，否则生产缺件。
 * **验证手法**：构建后跑
 * `node -e "const s=require('fs').readFileSync('dist/vendor-shim.js','utf8');console.log(/ as useState[,}]/.test(s))"`。
 */
export const {
  Children,
  Component,
  Fragment,
  Profiler,
  StrictMode,
  Suspense,
  cloneElement,
  createContext,
  createElement,
  createRef,
  forwardRef,
  isValidElement,
  lazy,
  memo,
  startTransition,
  useCallback,
  useContext,
  useDebugValue,
  useDeferredValue,
  useEffect,
  useId,
  useImperativeHandle,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} = React;
/** JSX 运行时的自动导入形态（`jsx` / `jsxs` 由编译产物直接引用，必须具名可导）。 */
export const { jsx, jsxs } = JsxRuntime;
/** 挂在 react-dom 上的渲染/portal API。 */
export const { createPortal, flushSync } = ReactDOM;
/** 挂载入口（壳 main.tsx 与模块均在 client 入口下）。 */
export const { createRoot, hydrateRoot } = ReactDOMClient;

/* workspace 契约包是纯 ESM（`export *` 能保住字面导出名，已实测 `createDshRpc` /
   `getDefaultLogger` / `ICONS` / `ChatHistory` 全部在产物 export 列表里）。 */
export * from "@dasep-ai/common";
export * from "@dasep-ai/component";

/**
 * 🔥 强制保留：上面从 `react` 解构的 `useState` / `useEffect` / `lazy` … 等具名导出，
 * 在构建期**没有任何直接消费者**（动态加载的模块 bundle 经运行时 import map 取它们）。
 * 纯 `import * as vendorShim` 挂到 globalThis **拦不住 tree-shaking** —— Rollup 能证明
 * 每个单属性导出都没被读取而整组摇掉，产物里就查不到 `useState`。
 *
 * 解决：把所有具名符号整体写进一个对象（每个都被真实引用）→ Rollup 无法摇除；
 * 再挂到 globalThis 只是顺手暴露、便于排障。`minifyInternalExports:false`（vite.config）
 * 已保证这里导出的**名字**原样保留，二者缺一不可。
 */
const __dasepShimRegistry = {
  React,
  JsxRuntime,
  ReactDOM,
  ReactDOMClient,
  Children,
  Component,
  Fragment,
  Profiler,
  StrictMode,
  Suspense,
  cloneElement,
  createContext,
  createElement,
  createRef,
  forwardRef,
  isValidElement,
  lazy,
  memo,
  startTransition,
  useCallback,
  useContext,
  useDebugValue,
  useDeferredValue,
  useEffect,
  useId,
  useImperativeHandle,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
  jsx,
  jsxs,
  createPortal,
  flushSync,
  createRoot,
  hydrateRoot,
};
(globalThis as Record<string, unknown>).__dasepVendorShimRegistry = __dasepShimRegistry;
