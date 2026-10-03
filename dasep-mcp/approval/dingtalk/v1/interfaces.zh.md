# 钉钉 OA 审批 · 接口清单（v1）

> 连接器：`approval/dingtalk/v1`，server 名 `dasep-dingtalk`。
> 认证：企业内部应用 **access_token**（`x-acs-dingtalk-access-token` 请求头），经「获取企业内部应用的 accessToken」接口取得。
> 基址：`https://api.dingtalk.com`（部分旧版走 `https://oapi.dingtalk.com`）。
> 权限边界：按 `docs/dasep/mcp.zh.md` §3 认证模型——企业托管 AppKey/Secret，我们只调公开 API；可访问范围 = 企业应用在钉钉后台配置的接口权限。
> 说明：以下 path 以钉钉开放平台新版服务端 API 为准；写操作默认不暴露（走人工确认）。
> 状态图例：✅ 已实现 ｜ 🔶 只读推荐 ｜ 📌 OA 高级版专享 ｜ ⛔ 不做 ｜ 🕐 待补

## 1. 审批实例类（核心）

| 能力 | 方法 / 路径 | 用途 | 状态 |
|---|---|---|---|
| 获取审批实例ID列表 | `POST /v1.0/workflow/processes/instanceIds/query` | 拉当前页审批实例ID + 分页游标（OA 高级版可查 5 年） | ✅ 已实现 |
| 获取单个审批实例详情 | `GET /v1.0/workflow/processInstances` | 标题、状态、发起人、审批人、表单内容（formComponentValues）、操作记录 | ✅ 已实现 |
| 发起审批实例 | `POST /v1.0/workflow/processInstances` | 发起 OA 审批（工具 `start_approval`） | ✅ 已实现 |
| 撤销审批实例 | `POST /v1.0/workflow/processInstances/terminate` | 撤销流程中实例（工具 `terminate_approval`）；需模板勾选「允许提交人撤销」 | ✅ 已实现 |
| 同意或拒绝审批任务 | `POST /v1.0/workflow/processTasks/...` | 对单个审批任务同意/拒绝（写操作） | ⛔ 默认不暴露 |
| 添加审批评论 | `POST /v1.0/workflow/processInstances/comments` | 对实例添加评论 | ⛔ 不做（用户决策） |
| 获取审批钉盘空间 | `POST /v1.0/workflow/processCentres/spaceInfos` | 获取实例关联钉盘 spaceId（附件） | 🔶 只读，附件预审用 |

## 2. 审批中心 / 待办类（待办聚合核心）

| 能力 | 方法 / 路径 | 用途 | 状态 |
|---|---|---|---|
| 查询用户待处理任务列表 | `GET /v1.0/workflow/premium/processCentres/todoTasks` | 指定用户待处理审批任务（「拉我的待办」完整列表） | 📌 OA 高级版专享 |
| 查询用户待处理任务ID列表 | `GET /v1.0/workflow/processCentres/todoTaskIds` | 指定用户待处理任务 ID（待办聚合轻量版） | 📌 OA 高级版专享，字段待精核 |
| 查询用户已发起的实例列表 | `POST /v1.0/workflow/premium/processCentres/submittedInstances` | 企业内指定用户已发起实例（自建审批中心） | 📌 OA 高级版专享 |
| 查询用户已收到的实例 | `POST /v1.0/workflow/premium/processCentres/noticedInstances` | 被知会/收到的实例 | 📌 OA 高级版专享 |
| 根据 processCode 分页获取流程数据 | 专享接口 | 表单提交时间/实例ID/提交人/表单详情（全量台账） | 📌 OA 高级版专享 |
| 获取用户待审批数量 | `dingtalk.oapi.process.gettodonum` | 待我审批数量（免费、轻量） | 🔶 只读（免费） |

> 待办聚合：免费版只能「实例ID列表 + 按申请人过滤」间接实现，能力打折；完整待办依赖 OA 高级版。接入前需确认客户 OA 版本。

## 3. 审批模板类

| 能力 | 方法 / 路径 | 用途 | 状态 |
|---|---|---|---|
| 创建或更新审批表单模板 | `POST /v1.0/workflow/processCentres/schemas` | 建/改模板，返回 processCode（每企业最多 200 个） | ⛔ 写，不暴露 |
| 获取审批模板 | `GET /v1.0/workflow/processCentres/schemas` | 查模板详情/控件/流程 | 🔶 只读，模板语义理解用 |

## 4. 流程中心集成任务（三方待办同步）

| 能力 | 方法 / 路径 | 用途 | 状态 |
|---|---|---|---|
| 创建流程中心待处理任务 | 新版待办接口 | 建待办任务 | ⛔ 写，不暴露 |
| 查询通过流程中心集成的 OA 审批任务 | `GET /v1.0/workflow/processCentres/todoTasks` | 查运行中审批任务 | 🔶 只读 |
| 更新流程中心任务状态 | 新版待办接口 | 更新待办状态 | ⛔ 写，不暴露 |

## 5. 审批回调（事件驱动刷新）

| 能力 | 事件 / 通道 | 用途 | 状态 |
|---|---|---|---|
| 审批状态变化回调 | 事件订阅（接收事件服务器） | 审批流程每次状态变化通知 → 驱动待办刷新 | 🕐 待接入 connector-hub |

## 6. 用户 / 通讯录（员工身份映射支撑）

| 能力 | 方法 / 路径 | 用途 | 状态 |
|---|---|---|---|
| 查询用户详情 | `GET /v1.0/contact/users/{userId}`（新版）/ `POST /topapi/v2/user/get`（旧版） | 按 userId 查员工信息（姓名/部门/手机） | 🔶 只读，员工身份映射 |
| 获取部门用户基础信息 | `POST /topapi/v2/user/listbypage` | 分页拉某部门员工基础信息 | 🔶 只读 |
| 获取部门用户详情 | `POST /topapi/v2/user/list` | 拉部门下员工详情（不含子部门） | 🔶 只读 |
| 通过手机号/邮箱查 userId | 通讯录接口 | dasep 账号 ↔ 钉钉 userId 自动关联 | 🔶 只读 |

> 手机号、邮箱需企业应用添加「获取通讯录手机号/邮箱」权限。

## 7. 认证 / Token

- 获取企业内部应用 access_token：`GET https://oapi.dingtalk.com/gettoken?appkey=&appsecret=`（2h 过期、**无 refresh token**，刷新必须重拿密钥）。
- 当前连接器只读 `DINGTALK_ACCESS_TOKEN` 环境变量；自动换取/预刷新为待办（按 §3.1 云端托管模型）。

## 落地规划

- [x] 发起审批实例（`start_approval`）
- [x] 撤销审批实例（`terminate_approval`）
- [x] `get_approval_detail`（查详情）—— 已实现「待办 → 详情」只读闭环
- [ ] `list_my_pending_approvals`（拉我的待办）—— todoTasks / todoTaskIds，依赖 OA 高级版
- [ ] 员工身份映射（钉钉 userId ↔ dasep 账号）
- [ ] token 自动换取 / 预刷新（云端托管模型）
- [ ] 审批回调接入 connector-hub（待办刷新）
