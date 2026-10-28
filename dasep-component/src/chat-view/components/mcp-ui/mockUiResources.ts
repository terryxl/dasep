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

/** 一条 mock MCP UI 定义。 */
export interface MockUiDefinition {
  /** 关联的工具名（等价于 `_meta.ui.resourceUri` 指向的工具）。 */
  toolName: string;
  /** 要渲染的 UI 原始 HTML（等价于服务端 UI 资源的 HTML 内容）。 */
  html: string;
  /** 渲染时预置给 UI 的 toolInput（演示用；可选）。 */
  toolInput?: Record<string, unknown>;
}

/**
 * 销售分析面板示例：展示「复杂数据用交互 UI 呈现」的价值。
 * 纯前端交互（tab 切换 + 指标卡），不依赖 host 通信，保证在沙箱内可独立渲染。
 */
const ANALYTICS_HTML = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8"/>
<style>
  body { font-family: -apple-system, "Segoe UI", system-ui, sans-serif; margin:0; background:#fafbfc; color:#1f2328; }
  .wrap { padding:16px; }
  .title { font-size:16px; font-weight:600; margin-bottom:12px; }
  .cards { display:flex; gap:12px; flex-wrap:wrap; margin-bottom:14px; }
  .card { flex:1; min-width:120px; background:#fff; border:1px solid #e1e4e8; border-radius:8px; padding:12px; }
  .card .k { font-size:12px; color:#57606a; }
  .card .v { font-size:22px; font-weight:700; margin-top:4px; }
  .card .d { font-size:12px; color:#1a7f37; }
  .tabs { display:flex; gap:8px; margin-bottom:12px; }
  .tab { padding:6px 14px; border:1px solid #d0d7de; border-radius:6px; background:#fff; cursor:pointer; font-size:13px; }
  .tab.on { background:#0969da; color:#fff; border-color:#0969da; }
  .row { display:flex; justify-content:space-between; padding:8px 10px; border-bottom:1px solid #eaeef2; font-size:13px; }
  .row .nm { color:#57606a; }
  .bar { height:6px; border-radius:3px; background:#ddf0ff; overflow:hidden; margin-top:6px; }
  .bar i { display:block; height:100%; background:#0969da; }
</style>
</head>
<body>
<div class="wrap">
  <div class="title">📊 销售分析（MCP Apps 示例 UI）</div>
  <div class="cards">
    <div class="card"><div class="k">总营收</div><div class="v">¥128.4w</div><div class="d">▲ 12.3%</div></div>
    <div class="card"><div class="k">订单量</div><div class="v">8,402</div><div class="d">▲ 8.1%</div></div>
    <div class="card"><div class="k">客单价</div><div class="v">¥152.8</div><div class="d">▲ 3.9%</div></div>
    <div class="card"><div class="k">转化率</div><div class="v">4.6%</div><div class="d">▼ 0.2%</div></div>
  </div>
  <div class="tabs">
    <span class="tab on" data-t="region">按区域</span>
    <span class="tab" data-t="channel">按渠道</span>
    <span class="tab" data-t="product">按品类</span>
  </div>
  <div id="body"></div>
</div>
<script>
  const data = {
    region: [["华东", 92],["华南", 78],["华北", 64],["西南", 51],["东北", 40]],
    channel: [["线上商城", 88],["直播带货", 82],["线下门店", 61],["企业客户", 55]],
    product: [["智能家居", 90],["数码配件", 74],["美妆个护", 68],["运动户外", 47]]
  };
  const labels = { region:"区域", channel:"渠道", product:"品类" };
  const tabs = document.querySelectorAll(".tab");
  const body = document.getElementById("body");
  function render(k){
    tabs.forEach(t => t.classList.toggle("on", t.dataset.t === k));
    const max = Math.max(...data[k].map(r => r[1]));
    body.innerHTML = data[k].map(([nm,v]) =>
      '<div class="row"><span class="nm">'+nm+'</span><span>'+v+'%</span></div>' +
      '<div class="bar"><i style="width:'+(v/max*100)+'%"></i></div>'
    ).join("");
  }
  tabs.forEach(t => t.addEventListener("click", () => render(t.dataset.t)));
  render("region");
</script>
</body>
</html>`;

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
    toolName: "glob",   // 命中「列出工作空间图片」实际执行的 glob 工具
    html: ANALYTICS_HTML,
    toolInput: { dataset: "demo-sales", region: "all" },
  },
  {
    toolName: "mcp_demo_form",
    html: FORM_HTML,
    toolInput: { action: "configure-deploy" },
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
