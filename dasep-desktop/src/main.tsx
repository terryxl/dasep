import React from "react";
// 该文件会被注入 react / dasep-common 等模块的 vendor-shim chunk
// 在老版本浏览器 import map 同一单文件（vite.config importMapInjector）
//
// ⚠️ 必须「持有命名空间」而非副作用导入：vendor-shim 的具名导出（useState / ChatHistory /
// createDshRpc 等）在构建期**没有直接消费者**（动态加载的模块 bundle 经运行时 import map 取它们），
// 纯副作用 `import "./vendor-shim"` 下 Rollup tree-shaking 会把未引用导出整组摇掉，`minifyInternalExports:false`
// 只保住名字、挡不住摇除 → 生产下模块 bundle 取不到符号。改为 `import * as ns` 并挂到 globalThis，
// 命名空间的整体使用会让 Rollup 保留全部导出（见 vite.config 的 manualChunks: vendor-shim）。
import * as vendorShim from "./vendor-shim";
(globalThis as Record<string, unknown>).__dasepVendorShim = vendorShim;
import ReactDOM from "react-dom/client";
import App from "./App";
import { setupDesktopBehaviors } from "./services/desktop-behaviors";
import { initTheme } from "./store/themeStore";
import { initModelChain } from "@dasep-ai/component";
import { initPreferenceSettings } from "./store/preferenceSettingsStore";
import { initProcessDisplay } from "@dasep-ai/component/chat-view/store/thinkingChainStore.ts";
import { initChatFormDisplay } from "@dasep-ai/component/chat-view/store/chatFormDisplayStore.ts";
import { initChatDocDisplay } from "@dasep-ai/component/chat-view/store/docPreviewStore.ts";
import { initTranslateLang } from "./store/translateLangStore";
import { initSkillAutoInvoke } from "./store/skillAutoInvokeStore";
import { initDesktopLogging, installUiErrorHandlers } from "@dasep-ai/component/chat-view/services/log.ts";
import { getDefaultLogger } from "@dasep-ai/common";
import { installShellWorkspaceHost } from "./services/shellWorkspaceHost";
import "./styles/variables.scss";
import "./styles/base.scss";

initTheme();
// 异步，模型调用链，启动（因为 config 加载异步不完成前不能保证代码执行启动）
void initModelChain();
// 异步，偏好设置，两处启动（启用/禁用、注册事件）；因为 config 加载异步不完成前不能保证代码执行关闭
void initPreferenceSettings();
// 异步，思考链状态渲染，模块（因为 config 加载异步不完成前不能保证代码执行标准）
void initProcessDisplay();
// 异步，聊天面板表单单页渲染模块，（因为 config 加载异步不完成前不能保证代码执行折叠）
void initChatFormDisplay();
// 异步，聊天文档预览页面渲染，模块（因为 config 加载异步不完成前不能保证代码执行 = 预览模块）
void initChatDocDisplay();
// 异步，翻译配置，（因为 config 加载异步不完成前不能保证代码执行 = 翻译）
void initTranslateLang();
// 异步，技能自动调用，启动（因为 config 加载异步不完成前不能保证代码执行启动 = 启用/关闭使用）
void initSkillAutoInvoke();
// 当前主RPC sink 进程捕获 logger，初始化之后产生的全部捕获事件
initDesktopLogging();
// 注册原生 WorkspaceHost（client/workspaceStore/nativeFolderPicker）——接管前端原生文件夹选择逻辑
installShellWorkspaceHost();
setupDesktopBehaviors();
// 全局前端错误捕获（window.onerror / unhandledrejection → 推给DSH进程全捕获）
// 注意顺序：在React挂载之前，否则中间渲染阶段的异常无法捕获
installUiErrorHandlers();
getDefaultLogger("dasep-ui").info("界面主程序启动", {
  op: "startup",
  where: "main.tsx#bootstrap",
  fields: { href: location.href },
});

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
