# 飞书审批 · 接口清单（v1）

> 连接器：`approval/feishu/v1`，server 名 `dasep-feishu`。
> 认证：**tenant_access_token**（`Authorization: Bearer <token>` 请求头），经「获取 tenant_access_token」接口取得。
> 基址：`https://open.feishu.cn/open-apis/approval/v4`。限流 1000 次/分 & 50 次/秒。
> 权限边界：按 `docs/dasep/mcp.zh.md` §3 认证模型——企业托管 AppKey/Secret，我们只调公开 API；可访问范围 = 企业应用在飞书后台配置的应用权限。
> 说明：以下 path 以飞书开放平台 Server API 为准；写操作默认不暴露（走人工确认）。
> 状态图例：✅ 已实现 ｜ 🔶 只读推荐 ｜ ⛔ 不做 ｜ 🕐 待补

## 1. 审批实例类（核心）

| 能力 | 方法 / 路径 | 用途 | 状态 |
|---|---|---|---|
| 获取多个审批实例ID | `GET /instances` | 按 approval_code 拉当前页实例ID + 分页游标（单次区间≤10 小时） | ✅ 已实现 |
| 获取单个审批实例详情 | `GET /instances/:instance_id` | 名称、状态、创建时间、发起人、表单内容（form）、任务列表 | ✅ 已实现 |
| 查询实例列表 | `POST /instances/search` | 按条件查询审批实例（过滤已撤销） | 🔶 只读，条件检索 |
| 预览审批流程 | `POST /instances/preview` | 预览审批流程 | 🔶 只读 |
| 创建审批实例 | `POST /instances` | 发起审批（用 approval_code + 表单 Value） | 🔶 写，走人工确认 |

## 2. 任务类（待办聚合）

| 能力 | 方法 / 路径 | 用途 | 状态 |
|---|---|---|---|
| 查询任务列表 | `POST /tasks/search` | 按条件查询审批任务 | 🔶 只读 |
| 查询用户的任务列表 | `GET /tasks/query` | 从用户维度查任务（待办）——「拉我的待办」 | 🔶 只读（待补） |
| 获取三方审批任务状态 | `GET /external_task/list` | 按实例/用户/状态查询三方审批任务 | 🔶 只读，三方任务聚合 |

## 3. 三方实例同步（外部任务接入）

| 能力 | 方法 / 路径 | 用途 | 状态 |
|---|---|---|---|
| 同步三方审批实例 | `POST /external_instance/create` | 把三方系统实例同步到飞书审批中心（实例/任务/抄送） | 🕐 待评估（外部接入） |

## 4. 审批回调（事件驱动刷新）

| 能力 | 事件 / 通道 | 用途 | 状态 |
|---|---|---|---|
| 审批变更推送 | 事件订阅 | 实例状态变化回调 → 驱动待办刷新 | 🕐 待接入 connector-hub |

## 5. 通讯录 / 用户（员工身份映射支撑）

| 能力 | 方法 / 路径 | 用途 | 状态 |
|---|---|---|---|
| 获取单个用户信息 | `GET /open-apis/contact/v3/users/:user_id` | 按 user_id 查员工信息（ID/名称/邮箱/手机/部门） | 🔶 只读，员工身份映射 |
| 批量获取用户信息 | `GET /open-apis/contact/v3/users/batch` | 批量查用户信息 | 🔶 只读 |
| 通过手机号/邮箱获取用户 ID | 通讯录接口 | dasep 账号 ↔ 飞书 user_id 自动关联 | 🔶 只读 |
| 获取部门用户列表 | `GET /open-apis/contact/v3/users/find_by_department` | 拉部门下用户 | 🔶 只读 |

## 6. 认证 / Token

- 获取 tenant_access_token：`POST /open-apis/auth/v3/tenant_access_token/internal`（app_id + app_secret；2h 过期、**无 refresh token**，刷新必须重拿密钥）。
- 当前连接器只读 `FEISHU_TENANT_ACCESS_TOKEN` 环境变量；自动换取/预刷新为待办（按 §3.1 云端托管模型）。

## 落地规划

- [x] `get_approval_detail`（查详情）—— 已实现「待办 → 详情」只读闭环
- [ ] `list_my_pending_approvals`（拉我的待办）—— `tasks/query`
- [ ] 员工身份映射（飞书 user_id ↔ dasep 账号）
- [ ] token 自动换取 / 预刷新（云端托管模型）
- [ ] 审批回调接入 connector-hub（待办刷新）
