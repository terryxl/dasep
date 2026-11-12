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
 * 🔥 具名导出必须**逐符号包一层再导出**，且函数型一律用 `.bind(null)` —— **绝不能**写
 * `export const { useState } = React`（解构简写），也**不能**写 `export { useState } from "react"`。
 *
 * 三个坑逐条对应：
 *  1. `export { useState } from "react"`：react 是 CJS，经 interop 后具名 re-export 降级成命名空间
 *     引用（`reactExports`），产物 `export{...}` 里查不到 `useState` 字面名；
 *  2. `export const { useState } = React`：Rollup 会把这类解构**折叠成 `React.useState` 内联值**，
 *     而本 shim 在构建期没有任何直接消费者（模块 bundle 经**运行时 import map** 取符号），
 *     折叠值连同名导出被 tree-shake 整组删掉 → 生产报 `does not provide an export named 'useState'`；
 *  3. `.bind(null)` 返回一个**独立函数对象**，Rollup 无法折叠回 `React.useState` ⇒ 具名导出必然保留。
 *
 * 类/对象型（Component / Fragment / Suspense…）不是函数调用，直接 `export const X = React.X` 即可
 * （属性引用不会被折叠）。`minifyInternalExports:false`（vite.config）保住导出**名字**不被压缩。
 *
 * 清单随模块/壳的实际使用面增长：每加一个 react 具名符号，就要在这里补一项，否则生产缺件。
 * **验证手法**（构建后必跑）：
 * `node -e "const s=require('fs').readFileSync('dist/vendor-shim.js','utf8');console.log(/ as useState[,}]/.test(s))"`。
 */
export const Children = React.Children;
export const Component = React.Component;
export const Fragment = React.Fragment;
export const Profiler = React.Profiler;
export const StrictMode = React.StrictMode;
export const Suspense = React.Suspense;
export const cloneElement = React.cloneElement.bind(null);
export const createContext = React.createContext.bind(null);
export const createElement = React.createElement.bind(null);
export const createRef = React.createRef.bind(null);
export const forwardRef = React.forwardRef.bind(null);
export const isValidElement = React.isValidElement.bind(null);
export const lazy = React.lazy.bind(null);
export const memo = React.memo.bind(null);
export const startTransition = React.startTransition.bind(null);
export const useCallback = React.useCallback.bind(null);
export const useContext = React.useContext.bind(null);
export const useDebugValue = React.useDebugValue.bind(null);
export const useDeferredValue = React.useDeferredValue.bind(null);
export const useEffect = React.useEffect.bind(null);
export const useId = React.useId.bind(null);
export const useImperativeHandle = React.useImperativeHandle.bind(null);
export const useInsertionEffect = React.useInsertionEffect.bind(null);
export const useLayoutEffect = React.useLayoutEffect.bind(null);
export const useMemo = React.useMemo.bind(null);
export const useReducer = React.useReducer.bind(null);
export const useRef = React.useRef.bind(null);
export const useState = React.useState.bind(null);
export const useSyncExternalStore = React.useSyncExternalStore.bind(null);
export const useTransition = React.useTransition.bind(null);
/** JSX 运行时的自动导入形态（`jsx` / `jsxs` 由编译产物直接引用，必须具名可导）。 */
export const jsx = JsxRuntime.jsx.bind(null);
export const jsxs = JsxRuntime.jsxs.bind(null);
/** 挂在 react-dom 上的渲染/portal API。 */
export const createPortal = ReactDOM.createPortal.bind(null);
export const flushSync = ReactDOM.flushSync.bind(null);
/** 挂载入口（壳 main.tsx 与模块均在 client 入口下）。 */
export const createRoot = ReactDOMClient.createRoot.bind(null);
export const hydrateRoot = ReactDOMClient.hydrateRoot.bind(null);

/* workspace 契约包是纯 ESM（`export *` 能保住字面导出名，已实测 `createDshRpc` /
   `getDefaultLogger` / `ICONS` / `ChatHistory` 全部在产物 export 列表里）。 */
export * from "@dasep-ai/common";
export * from "@dasep-ai/component";

/**
 * 右侧分屏公共模块（`SplitLayout` / `SplitPaneBar` / `useSplitWorkspace` / `splitCss` …）。
 *
 * 这些符号**只在模块前端运行时**经 import map 取用（数字员工单聊 / 群聊），壳自己的
 * 构建图里有直接消费者的只有 `SplitLayout` / `useSplitWorkspace` / `splitCss` 与两个
 * 作用域函数。纯靠上面那行 `export *` 时，Rollup 会认为其余符号「无人使用」而从
 * vendor-shim 产物里摇掉 → 模块侧运行时报 `does not provide an export named 'SplitPaneBar'`。
 *
 * 因此这里逐符号**显式再导出**（保住导出名）并放进下面的 registry（保住值不被摇除）。
 * 清单与 `dasep-component/src/chat-view/split/index.ts` 的导出面保持一致。
 *
 * 实测（2026-11-12 构建后核对）：`SplitLayout` / `useSplitWorkspace` / `splitCss` /
 * `installSplitScopeTracking` / `isSplitScopeAllowed` 都在产物 export 列表里；
 * `SplitPane` / `SplitPaneBar` / `registerSplitBridge` 因**没有模块直接 import** 仍会被
 * 摇除（它们是 `SplitLayout` 的内部件，已内联在壳 bundle 里）。若将来模块侧要直接
 * import 这三个，必须让模块代码真实用到（有消费者），否则运行时会取不到。
 */
import {
  SplitLayout as SplitLayoutExport,
  SplitPane as SplitPaneExport,
  SplitPaneBar as SplitPaneBarExport,
  useSplitWorkspace as useSplitWorkspaceExport,
  splitCss as splitCssExport,
  registerSplitBridge as registerSplitBridgeExport,
  installSplitScopeTracking as installSplitScopeTrackingExport,
  isSplitScopeAllowed as isSplitScopeAllowedExport,
} from "@dasep-ai/component";

export {
  SplitLayoutExport as SplitLayout,
  SplitPaneExport as SplitPane,
  SplitPaneBarExport as SplitPaneBar,
  useSplitWorkspaceExport as useSplitWorkspace,
  splitCssExport as splitCss,
  registerSplitBridgeExport as registerSplitBridge,
  installSplitScopeTrackingExport as installSplitScopeTracking,
};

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
  /* 右侧分屏公共模块：模块前端运行时取用，构建期无消费者 → 一并保活。 */
  SplitLayoutExport,
  SplitPaneExport,
  SplitPaneBarExport,
  useSplitWorkspaceExport,
  splitCssExport,
  registerSplitBridgeExport,
  installSplitScopeTrackingExport,
  isSplitScopeAllowedExport,
};
(globalThis as Record<string, unknown>).__dasepVendorShimRegistry = __dasepShimRegistry;
