/**
 * McpUiRenderer —— 在工具结果卡片内渲染 MCP Apps UI 的薄封装。
 *
 * 职责：
 *  - 固定使用官方 `@mcp-ui/client` 的 `AppRenderer`；
 *  - sandbox 指向 dasep-desktop 自部署的 `/sandbox_proxy.html`；
 *  - 本阶段直接传入预取 `html`（跳过资源获取），因此**不需要 MCP client**，
 *    完美契合「先不考虑服务器端 + mock 数据」；
 *  - 对外只暴露 toolName/html/toolInput/toolResult，隐藏 AppRenderer 的
 *    通信细节 —— 与聊天窗口彻底解耦。
 *
 * 交互：
 *  - 鼠标悬停卡片 → 左上角浮现「放大」图标；
 *  - 点击放大 → `Overlay` 弹窗内以大尺寸重渲染同一 MCP UI，可关闭。
 */
import { memo, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { AppRenderer, type AppRendererProps } from "@mcp-ui/client";
import { Overlay } from "@dasep-ai/component"
import { useChatFormDisplayMode } from "../../store/chatFormDisplayStore";
import { getDefaultLogger } from '@dasep-ai/common'
const log = getDefaultLogger("dasep-ui.mcp-ui-renderer")

export interface McpUiRendererProps {
  /** 关联的工具名（透传给 AppRenderer）。 */
  toolName: string;
  /** 要渲染的 UI HTML（等价于服务端 UI 资源的 HTML 内容）。 */
  html: string;
  /** 预置给 UI 的 toolInput。 */
  toolInput?: Record<string, unknown>;
  /** 工具执行结果（可选；类型取自 AppRendererProps 的 toolResult）。 */
  toolResult?: AppRendererProps["toolResult"];
  /**
   * 默认展开：忽略「聊天页面表单展示模式」的折叠默认（用户仍可悬停手动折叠）。
   * 给「内容就是结果」的卡片用（如任务列表），见 MockUiDefinition.defaultExpanded。
   */
  defaultExpanded?: boolean;
}

/** 卡片内浮动工具栏容器（悬停时显示，左上角横排：放大 + 折叠）。 */
const toolbarStyle: React.CSSProperties = {
  position: "absolute",
  top: 8,
  left: 8,
  zIndex: 5,
  display: "flex",
  gap: 6,
};

/** 工具栏按钮基础样式。 */
const mcpUiBtnStyle: React.CSSProperties = {
  width: 26,
  height: 26,
  borderRadius: 6,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  border: "1px solid rgba(255,255,255,0.18)",
  cursor: "pointer",
  background: "rgba(20,24,35,0.7)",
  color: "#e8eaf2",
  backdropFilter: "blur(2px)",
};

function McpUiRenderer({ toolName, html, toolInput, toolResult, defaultExpanded }: McpUiRendererProps) {
  // sandbox proxy 由 dasep-desktop 静态服务（vite root=src，src/public/ → /sandbox_proxy.html）。
  const sandboxUrl = useMemo(
    () => new URL("/sandbox_proxy.html", window.location.origin),
    [],
  );

  const [hover, setHover] = useState(false);
  const [zoom, setZoom] = useState(false);
  // 折叠态由「聊天页面表单展示模式」配置驱动（设置 · 通用 · 聊天页面表单展示模式，默认折叠）；
  // 配置变化时重置（覆盖本地 hover 手动值）。用户仍可悬停手动折叠/展开当前面板。
  // defaultExpanded=true 的卡片（任务列表等「内容即结果」）不吃这条偏好 —— 否则打开会话
  // 只看得到一条「内容已折叠」占位条，等于没做（2026-10-31）。
  const formMode = useChatFormDisplayMode();
  const collapsedByDefault = defaultExpanded !== true && formMode === "collapsed";
  const [collapsed, setCollapsed] = useState(collapsedByDefault);
  useEffect(() => {
    setCollapsed(collapsedByDefault);
  }, [collapsedByDefault]);

  // 稳定回调与 props：悬停/弹窗状态变化不应导致 iframe 重载闪烁。
  const rendererProps = useMemo<AppRendererProps>(
    () => ({
      toolName,
      sandbox: { url: sandboxUrl },
      html,
      toolInput,
      toolResult,
      onOpenLink: async ({ url }) => {
        // 只放行 http/https，防止恶意 scheme（如 javascript:）被打开。
        if (url.startsWith("https://") || url.startsWith("http://")) {
          window.open(url, "_blank", "noopener,noreferrer");
        }
        return { isError: false };
      },
      onMessage: async (params) => {
        // mock 阶段：UI 发来的消息只记录，不处理。
        console.info("[mcp-ui] message from tool UI:", params);
        return { isError: false };
      },
      onError: (error) => {
        console.error("[mcp-ui] render error:", error);
      },
      onSizeChanged: (params) => {
        // 预留：如需自适应高度，可在这里把 iframe 高度同步给卡片。
        void params;
      },
    }),
    [toolName, sandboxUrl, html, toolInput, toolResult],
  );

  return (
    <>
      {/* 卡片本体：hover 时左上角浮现「放大 + 折叠」工具栏。折叠态只留占位条。 */}
      <div
        style={{ position: "relative" }}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
      >
        {collapsed ? (
          <div
            style={{
              fontSize: 12,
              color: "#8a93a6",
              padding: "10px 12px",
              border: "1px dashed rgba(255,255,255,0.2)",
              borderRadius: 8,
              background: "rgba(255,255,255,0.04)",
            }}
          >
            {defaultExpanded === true ? "内容已折叠" : "表单已折叠"}
          </div>
        ) : (
          <AppRenderer {...rendererProps} />
        )}
        {hover && (
          <div style={toolbarStyle}>
            <button
              type="button"
              title="放大"
              aria-label="放大"
              onClick={() => setZoom(true)}
              style={mcpUiBtnStyle}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              >
                <circle cx="11" cy="11" r="7" />
                <path d="m21 21-4.3-4.3" />
                <path d="M11 8v6M8 11h6" />
              </svg>
            </button>
            <button
              type="button"
              title={collapsed ? "展开" : "折叠"}
              aria-label={collapsed ? "展开" : "折叠"}
              onClick={() => setCollapsed(!collapsed)}
              style={mcpUiBtnStyle}
            >
              {collapsed ? (
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="m6 9 6 6 6-6" />
                </svg>
              ) : (
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="m6 15 6-6 6 6" />
                </svg>
              )}
            </button>
          </div>
        )}
      </div>

      {/* 放大弹窗：大尺寸重渲染同一 MCP UI */}
      {zoom &&
        createPortal(
          <Overlay centered onBackdropClick={() => setZoom(false)} zIndex={2000}>
            <div
              style={{
                position: "relative",
                width: "70vw",
                maxWidth: 1200,
                maxHeight: "86vh",
                overflow: "auto",
                background: "#ffffff",
                borderRadius: 12,
                padding: 18,
                boxShadow: "0 20px 60px rgba(0,0,0,0.35)",
              }}
            >
              <button
                type="button"
                title="关闭"
                aria-label="关闭"
                onClick={() => setZoom(false)}
                style={{
                  position: "sticky",
                  top: 0,
                  float: "right",
                  zIndex: 5,
                  width: 30,
                  height: 30,
                  borderRadius: 8,
                  border: "1px solid #e4e7ef",
                  background: "#ffffff",
                  color: "#3a4150",
                  cursor: "pointer",
                }}
              >
                ✕
              </button>
              <AppRenderer {...rendererProps} />
            </div>
          </Overlay>,
          document.body,
        )}
    </>
  );
}

export default memo(McpUiRenderer);
