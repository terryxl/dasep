---
name: openapi-forge
description: 契约生产端：只给一个业务系统地址即可——先自动探测它自带的 OpenAPI/Swagger（命中就直接用），确认没有文档才转浏览器旁观录制抓包，反向生成该系统的 OpenAPI 3.x 契约初稿（含路径模板归一、脱敏、风险建议、覆盖缺口报告）。全程用户无感，只读旁观，不代输账号密码，不上传任何数据。契约生成后支持在本机闭环：用 openapi_deploy_local_connector 把契约直接注册成「本地可用」的 DSH 工具（落业务系统行 + 加密存用户凭据，无子进程），无需任何 SaaS。
triggers: [/openapi]
allow_tools: [openapi_probe_source, openapi_record_start, openapi_record_stop, openapi_build_spec, openapi_coverage_report, openapi_write_contract, openapi_deploy_local_connector, openapi_set_local_credential, openapi_list_local_connectors, openapi_remove_local_connector]
permission: workspace-write
risk: high
write_ops: true
output_format: draft 契约（yaml）+ contract-manifest.json + coverage-report.md
disable-model-invocation: true

---

# 契约生产端（openapi-forge）

从「一个系统地址」到「一份可审、可复现的 OpenAPI 3.x 契约」。**只做生产端**：上传、连接器、MCP 运行层都是下游独立的事。

## 什么时候用

- 客户给了一个系统地址，**不确定**它有没有接口文档 —— 这正是主场景
- 系统自带 `openapi.json` / `swagger.json`（探测命中，直接用，少人工）
- 系统完全没有接口文档（确认探测落空后再录制，可信度取决于覆盖度）
- 系统改版后要重新生成、并与上一版对比

**不要用**：只想调一个接口（直接写代码）。
**本机访问不到的系统不要接**：目标系统必须能从这台机器直连（外网可达）。探测返回 `unknown` 且原因是网络不可达时，直接说明"本环境无法访问该系统"，**不要**建议用户去自己的机器上跑采集脚本带回语料——那条路径不在本技能范围内。

**不要问用户「你的系统有没有 swagger」** —— 这句话把他的系统分类问题转嫁给了不懂技术的甲方。入口只有一个地址，分类由探测完成。

## 路由表（入口自动判定，用户无感）

`openapi_probe_source` 返回 `route`，按它决定下一步：

| route | 含义 | 下一步 |
|---|---|---|
| `native` | 自带可用规范（JSON 或 YAML，含 Swagger 2.0，需转换） | 直接 `openapi_build_spec`，**跳过录制** |
| `reverse` | 确认没有规范（约定地址逐个落空 / 返回的不是规范） | 进入录制：`openapi_record_start` |
| `unknown` | **探测本身没做成**（不可达、超时、解析失败、鉴权被拒） | 停下来向用户确认地址/鉴权，或请他直接给 `specUrl`；**禁止**自行转录制 |

`unknown` 与 `reverse` 的区别就是这条技能的诚信边界：探测失败不是"没有规范"，把故障当结论，会凭空多出一场录制。

`unknown` 里还要再分一层：如果 `attempts` 全是网络失败（不可达 / 超时 / DNS），这是**环境问题不是系统问题** —— 直说"这台机器访问不到该地址"并结束，不要引导用户换机器跑采集脚本（内网系统不在本技能范围内）。

## 六步流程（严格按序，不要跳步）

1. **`openapi_probe_source`** —— 入口。只填 `baseUrl`。
   `route=native` → 跳到第 4 步（**不要**录制）；`route=reverse` → 第 2 步；`route=unknown` → 停下来问。
   命中判定看内容不看路径：有的系统 `/openapi.json` 返回的是 YAML，一样算命中，不必让用户先转格式。
2. **`openapi_record_start`** —— 未命中才录制。**必须**把浏览器交给用户自己登录；
   本技能**不代输账号密码、不自动填表**，也**不保存登录信息**（浏览器配置目录是临时的，停止即删）。
   用户点完一条完整业务流程后再停止。
3. **`openapi_record_stop`** —— 停止并把语料完整落盘，返回采集质量统计（请求数 / 保留数 / 各噪声类丢弃数 / host 列表），同时写 `corpus-summary.json`。
   统计里 `dropped` 偏大不是坏事，说明噪声被正确分类；但 `kept=0` 要警觉：多半是用户没在页面上真正操作。
4. **`openapi_build_spec`** —— 编译初稿（`evidence` 填探测给出的 `native` 或 `har`）。
   **同一系统已录过、这次只补了流程时**：把历次录制的语料目录以 `corpusDirs` 数组一起传，
   合并编译才能补上覆盖（默认新录制的语料会追加进同一目录，所以多数情况下直接重编即可）。
   重点核对路径模板是否归一正确（`/order/12345/detail` → `/order/{id}/detail`）；归一错了后面全错。
   同一步会补 `x-mcp-tool-name`（工具名，规则生成、全局唯一）、中文 `summary`/`description`、
   `x-mcp-depends`（依赖位）与 `x-desc-source`（`rule` / `llm`）。模型只做改写：
   编造的 path、参数、依赖目标一律被丢弃并计入 `enhanceRejected`，因此**不要相信**描述里的新字段。
5. **`openapi_coverage_report`** —— **必须跑**。把缺口逐条念给用户，请他补点对应页面。
   `native` 来源时缺口主要来自"规范声明了但实现不可用"，同样要列。
   拿不到覆盖报告，就不要交付契约。
6. **`openapi_write_contract`** —— 只写 draft。`approved` 必须人工确认，本技能无权写。

## 交付时必须说清的三句话

- 这份契约覆盖的是「导航可达 + 实际走过」的部分，**不是整个系统的 API**。
- 没被任何页面触发的接口，抓包永远观测不到；缺口清单见 `coverage-report.md`。
- 契约里的风险等级只是**建议**（`x-risk-level`），以人工确认为准（`x-risk-reasons` 写明理由）。

## 安全与合规（硬约束）

- **不代输密码**、不存明文 cookie；凭证字段一律脱敏，只保留形状。
- **不保存登录态**：录制用临时浏览器配置目录，停止即删（用户若要免重登，自己在「设置 · 契约生成」里开「保留登录态」）。
- 语料**只落工作区**，不上传、不外发、不进日志正文；默认保留不删。
- 不主动调用客户系统的任何写接口 —— 采集只靠用户在界面上的真实操作。
- 录制期间会以用户身份访问目标系统；开始前必须让用户明确确认目标地址。

## 完成判据

- `draft.yaml` 合法（OpenAPI 3.x，可被解析器加载）
- 每个 endpoint 都有 `x-mcp-tool-name` 且全局唯一；`x-desc-source` 能区分规则生成与模型改写
- `contract-manifest.json` 含 `specHash` / `corpusHash` / 风险分布 / 覆盖摘要
- `coverage-report.md` 非空，缺口逐条列明（没有缺口也要写「无」，不能留空）
