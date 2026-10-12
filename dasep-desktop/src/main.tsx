import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { setupDesktopBehaviors } from "./desktop";
import { initTheme } from "./data/themeStore";
import { initModelChain } from "./data/modelChainStore";
import { initThinkingChain } from "./data/thinkingChainStore";
import { installUiErrorHandlers, uiLogger } from "./dsh/log";
import "./styles/variables.scss";
import "./styles/base.scss";

initTheme();
// 读取「模型调用链」开关（异步：config 桥读不到时保持代码默认关闭）。
void initModelChain();
// 读取「思考执行链」开关（异步：config 桥读不到时保持代码默认关闭）。
void initThinkingChain();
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
