import React from "react";
// 共享运行时依赖闸口：把 react / dasep-common 等收进独立 vendor-shim chunk，
// 供动态加载的模块经 import map 共享同一份单例（见 vite.config importMapInjector）。
import "./vendor-shim";
import ReactDOM from "react-dom/client";
import App from "./App";
import { setupDesktopBehaviors } from "./services/desktop-behaviors";
import { initTheme } from "./store/themeStore";
import { initModelChain } from "@dasep-ai/component";
import { initPreferenceSettings } from "./store/preferenceSettingsStore";
import { initProcessDisplay } from "@dasep-ai/component/src/chat-view/store/thinkingChainStore.ts";
import { initChatFormDisplay } from "@dasep-ai/component/src/chat-view/store/chatFormDisplayStore.ts";
import { initChatDocDisplay } from "@dasep-ai/component/src/chat-view/store/docPreviewStore.ts";
import { initTranslateLang } from "./store/translateLangStore";
import { initSkillAutoInvoke } from "./store/skillAutoInvokeStore";
import { initDesktopLogging, installUiErrorHandlers } from "@dasep-ai/component/src/chat-view/services/log.ts";
import { getDefaultLogger } from "@dasep-ai/common";
import { installShellWorkspaceHost } from "./services/shellWorkspaceHost";
import "./styles/variables.scss";
import "./styles/base.scss";

initTheme();
// 读取「模型调用链」开关（异步：config 桥读不到时保持代码默认关闭）。
void initModelChain();
// 读取「个人偏好」两个开关（启用/禁用、自动收集）：异步，config 桥读不到时保持代码默认关闭。
void initPreferenceSettings();
// 读取「工作步骤展示」模式（异步：config 桥读不到时保持代码默认标准）。
void initProcessDisplay();
// 读取「聊天页面表单展示模式」（异步：config 桥读不到时保持代码默认折叠）。
void initChatFormDisplay();
// 读取「聊天历史文档展示」模式（异步：config 桥读不到时保持代码默认 = 预览模式）。
void initChatDocDisplay();
// 读取「翻译语言」（异步：config 桥读不到时保持代码默认 = 英语）。
void initTranslateLang();
// 读取「技能自动调用」总开关（异步：config 桥读不到时保持代码默认关闭 = 仅 / 引用可用）。
void initSkillAutoInvoke();
// 绑前端 RPC sink 为进程级默认 logger，并拉一次后端生效的全局日志级别。
initDesktopLogging();
// 注入壳侧 WorkspaceHost（client/workspaceStore/nativeFolderPicker）——必须早于任何组件渲染。
installShellWorkspaceHost();
setupDesktopBehaviors();
// 全局前端错误拦截（window.onerror / unhandledrejection → 落 DSH 进程日志）。
// 尽早安装：早于 React 挂载，首屏渲染期的异常也能收住。
installUiErrorHandlers();
getDefaultLogger("dasep-ui").info("桌面端已启动", {
  op: "startup",
  where: "main.tsx#bootstrap",
  fields: { href: location.href },
});

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
