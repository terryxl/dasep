/**
 * MCP UI —— 本地 mock 数据。
 *
 * 在「先不考虑服务器端」阶段，把某些工具名的结果卡片渲染成交互 UI。
 * 数据结构对齐 MCP Apps 的「工具 → UI 资源（HTML）」关联：这里的 key 是
 * 工具名（等价于服务端 `_meta.ui.resourceUri` 的关联对象），value 是要渲染的 HTML。
 *
 * 接入说明：把任一真实出现的工具名作为 key 加进来，该工具的结果卡片就会用
 * AppRenderer 渲染对应的交互 UI（见 `McpUiRenderer.tsx`）。未来接真实 MCP
 * 服务器时，把这张表换成从服务端拉取的 `_meta.ui.resourceUri` → HTML 即可，
 * 聊天侧（ToolCard）只依赖 `getMockUiForTool` 这一个薄接口，无需改动。
 */

import { buildTaskPlanHtml, TASK_PLAN_TOOL_NAME } from "./taskPlanCard";

/** 一条 mock MCP UI 定义。 */
export interface MockUiDefinition {
  /** 关联的工具名（等价于 `_meta.ui.resourceUri` 指向的工具）。 */
  toolName: string;
  /** 要渲染的 UI 原始 HTML（等价于服务端 UI 资源的 HTML 内容）。 */
  html: string;
  /** 渲染时预置给 UI 的 toolInput（演示用；可选）。 */
  toolInput?: Record<string, unknown>;
  /**
   * 默认展开，忽略「聊天页面表单展示模式」的折叠默认（用户仍可悬停手动折叠）。
   *
   * 给「内容本身就是结果」的卡片用：任务列表卡片要好打开就能看见任务与状态，
   * 被全局折叠偏好折成一条占位条就失去意义了（2026-10-31）。
   */
  defaultExpanded?: boolean;
}

/**
 * 配置表单示例：展示「多选项配置用交互表单呈现」的价值。
 */
const FORM_HTML = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8"/>
<style>
  body { font-family: -apple-system, "Segoe UI", system-ui, sans-serif; margin:0; background:#fafbfc; color:#1f2328; }
  .wrap { padding:16px; max-width:420px; }
  .title { font-size:16px; font-weight:600; margin-bottom:14px; }
  label { display:block; font-size:13px; font-weight:600; margin:12px 0 4px; }
  input, select { width:100%; box-sizing:border-box; padding:8px 10px; border:1px solid #d0d7de; border-radius:6px; font-size:13px; }
  .opt { display:flex; gap:10px; margin-top:6px; }
  .opt span { flex:1; text-align:center; padding:8px; border:1px solid #d0d7de; border-radius:6px; cursor:pointer; font-size:13px; }
  .opt span.on { background:#0969da; color:#fff; border-color:#0969da; }
  .summary { margin-top:16px; background:#fff; border:1px solid #e1e4e8; border-radius:8px; padding:12px; font-size:13px; }
  .summary b { color:#0969da; }
</style>
</head>
<body>
<div class="wrap">
  <div class="title">⚙️ 部署配置（MCP Apps 示例 UI）</div>
  <label>环境</label>
  <div class="opt" id="env">
    <span class="on" data-v="dev">开发</span>
    <span data-v="staging">预发布</span>
    <span data-v="prod">生产</span>
  </div>
  <label>实例数</label>
  <input id="instances" type="number" value="2" min="1" max="10"/>
  <label>区域</label>
  <select id="region">
    <option>cn-east-1</option>
    <option>cn-north-1</option>
    <option>ap-southeast-1</option>
  </select>
  <div class="summary" id="summary"></div>
</div>
<script>
  const opts = document.querySelectorAll("#env span");
  let env = "dev";
  opts.forEach(o => o.addEventListener("click", () => {
    opts.forEach(x => x.classList.toggle("on", x === o));
    env = o.dataset.v; render();
  }));
  const instances = document.getElementById("instances");
  const region = document.getElementById("region");
  instances.addEventListener("input", render);
  region.addEventListener("change", render);
  function render(){
    document.getElementById("summary").innerHTML =
      "当前配置：<b>"+env+"</b> · <b>"+instances.value+"</b> 实例 · <b>"+region.value+"</b>";
  }
  render();
</script>
</body>
</html>`;

/**
 * mock MCP UI 注册表：工具名 → UI 定义。
 * 加新条目即可让对应工具的结果卡片渲染成交互 UI。
 */
export const MOCK_UI_RESOURCES: MockUiDefinition[] = [
  {
    toolName: "mcp_demo_form",
    html: FORM_HTML,
    toolInput: { action: "configure-deploy" },
  },
  {
    /**
     * 任务列表卡片（2026-10-31）：数字员工 Lead 用 `task_assign` 拆完任务后，
     * 结果卡片渲染成表格（任务 / 负责人 / 状态），不再是纯文本播报。
     *
     * 这里的 `html` 只是**空态兜底**：消费方（数字员工 ChatPanel）命中后会用自己的
     * 实时任务数据重新 `buildTaskPlanHtml(...)` 覆盖 `html`。模板要求数据内联，
     * 原因见 taskPlanCard.ts 顶部注释（静态 HTML 拿不到 toolInput 增量通知）。
     */
    toolName: TASK_PLAN_TOOL_NAME,
    html: buildTaskPlanHtml({ tasks: [] }),
    toolInput: { tasks: [] },
    // 任务列表是「结果本身」，全局折叠偏好不该把它折成一条占位条。
    defaultExpanded: true,
  },
];

/** 名字 → 定义 的查找表（内部缓存）。 */
const byName = new Map<string, MockUiDefinition>(
  MOCK_UI_RESOURCES.map((d) => [d.toolName, d]),
);

/** 按工具名查找 mock MCP UI 定义；无则返回 null。 */
export function getMockUiForTool(toolName: string): MockUiDefinition | null {
  return byName.get(toolName) ?? null;
}
