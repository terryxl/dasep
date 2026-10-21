import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { setupDesktopBehaviors } from "./services/desktop-behaviors";
import { initTheme } from "./store/themeStore";
import { initModelChain } from "./store/modelChainStore";
import { initProcessDisplay } from "./store/thinkingChainStore";
import { initChatFormDisplay } from "./store/chatFormDisplayStore";
import { initChatDocDisplay } from "./store/docPreviewStore";
import { initTranslateLang } from "./store/translateLangStore";
import { initUiLogLevel, installUiErrorHandlers, uiLogger } from "./services/log";
import "./styles/variables.scss";
import "./styles/base.scss";

initTheme();
// 读取「模型调用链」开关（异步：config 桥读不到时保持代码默认关闭）。
void initModelChain();
// 读取「工作步骤展示」模式（异步：config 桥读不到时保持代码默认标准）。
void initProcessDisplay();
// 读取「聊天页面表单展示模式」（异步：config 桥读不到时保持代码默认折叠）。
void initChatFormDisplay();
// 读取「聊天历史文档展示」模式（异步：config 桥读不到时保持代码默认 = 预览模式）。
void initChatDocDisplay();
// 读取「翻译语言」（异步：config 桥读不到时保持代码默认 = 英语）。
void initTranslateLang();
// 拉一次后端生效的全局日志级别（config/app.json logging.level），低于阈值的 debug 只打 console 不入队。
initUiLogLevel();
setupDesktopBehaviors();
// 全局前端错误拦截（window.onerror / unhandledrejection → 落 DSH 进程日志）。
// 尽早安装：早于 React 挂载，首屏渲染期的异常也能收住。
installUiErrorHandlers();
uiLogger("dasep-ui").info("桌面端已启动", {
  op: "startup",
  where: "main.tsx#bootstrap",
  fields: { href: location.href },
});

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
