// 该文件会被注入 react / dasep-common 等模块的 vendor-shim chunk
// 在老版本浏览器 import map 同一单文件（vite.config importMapInjector）
//
// ⚠️ 必须经 `keepExportsAtRuntime` 侧载，不能写成副作用导入 `import "./vendor-shim"`：
// vendor-shim 的具名导出（useState / ChatHistory / createDshRpc 等）真实消费者是**运行时 import map**
// （动态加载的模块 bundle），构建期不可见 ⇒ 没有具名 import 消费者时会被 Rollup 摇掉。
// `keepExportsAtRuntime` 正是为此存在的跨 chunk 具名消费者，详见该文件头部注释。
import "./keepExportsAtRuntime";
import ReactDOM from "react-dom/client";
import App from "./App";
import { setupDesktopBehaviors } from "./services/desktop-behaviors";
import { initTheme } from "./store/themeStore";
import { initModelChain } from "@dasep-ai/component";
import { initPreferenceSettings } from "./store/preferenceSettingsStore";
import { initProcessDisplay } from "@dasep-ai/component/chat-view/store/thinkingChainStore.ts";
import { initChatFormDisplay } from "@dasep-ai/component/chat-view/store/chatFormDisplayStore.ts";
import { initChatDocDisplay } from "@dasep-ai/component/chat-view/store/docPreviewStore.ts";
import { initFollowupMode } from "@dasep-ai/component/chat-view/store/followupModeStore.ts";
import { initTranslateLang } from "./store/translateLangStore";
import { initSkillAutoInvoke } from "./store/skillAutoInvokeStore";
import { initLongConversationSettings } from "./store/longConversationSettingsStore";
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
// 异步，执行中追加消息模式，启动（因为 config 加载异步不完成前不能保证代码执行 = 追加消息模式）
void initFollowupMode();
// 异步，翻译配置，（因为 config 加载异步不完成前不能保证代码执行 = 翻译）
void initTranslateLang();
// 异步，技能自动调用，启动（因为 config 加载异步不完成前不能保证代码执行启动 = 启用/关闭使用）
void initSkillAutoInvoke();
// 异步，长会话配置（P0-1 骨架），启动（因为 config 加载异步不完成前不能保证代码执行 = 设置页回填）
void initLongConversationSettings();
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

// ⚠️ 不包 React.StrictMode（2026-11-03）：StrictMode 只在 dev 下把每个 effect **跑两遍**
// 以暴露副作用问题 —— 但本项目大量「挂载即拉数据」的 effect，实测每次切菜单整批请求 ×2
// （浏览器探针：新建任务 6→3、市场 10→5、数字员工 19→10），生产构建不受影响但用户全程
// 在 dev 下用，噪音全吃。副作用正确性靠「挂载即拉」的幂等性 + 显式去重保证，不再靠双跑暴露。
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<App />);
