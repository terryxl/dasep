/**
 * MCP UI —— 解耦模块的统一出口。
 *
 * 聊天窗口侧（ToolCard）只依赖本模块暴露的薄接口，不关心内部用的是
 * 官方 AppRenderer、mock 数据还是未来的真实 MCP 服务器。
 */
export { getMockUiForTool, MOCK_UI_RESOURCES } from "./mockUiResources";
export type { MockUiDefinition } from "./mockUiResources";
export { buildTaskPlanHtml, TASK_PLAN_TOOL_NAME } from "./taskPlanCard";
export type { TaskPlanCardData, TaskPlanCardTask, TaskPlanCardStatus } from "./taskPlanCard";
export { default as McpUiRenderer } from "./McpUiRenderer";
export type { McpUiRendererProps } from "./McpUiRenderer";
