# DASEP 控制面 API 协议

> 客户端（工作节点）↔ SaaS 控制面之间的 HTTP 协议。**客户端视角**。
> 端点路径常量见 `dasep-common/src/constants/api-paths.ts`。
>
> ⚠️ **本文档是客户端侧口径的权威**。云端实现必须与之相符，但云端的存储、
> 分库、限流策略不在此文档范围内。

---

## 1. 总览

| 项 | 值 |
|---|---|
| 基础路径 | `/api/v1` |
| 传输 | HTTPS（TLS 1.2+）。**明文 HTTP 仅允许本地单机模式** |
| 编码 | 请求/响应均 `application/json; charset=utf-8` |
| 鉴权 | `Authorization: Bearer <serviceToken>` |
| 租户范围 | `x-dasep-merchant-id` + `x-dasep-department-id`（本层自动附加） |
| 请求摘要 | `x-dasep-ts` + `x-dasep-signature` + `x-dasep-sign-alg`（见 §2） |
| 客户端实现 | `dasep-common/src/http/dasep-client.ts`（`DasepHttpClient`） |

### 1.1 端点一览

| 端点 | 方法 | 摘要 | 用途 |
|---|---|---|---|
| `/health` | GET | ✅ | 存活探测 |
| `/tenant/dek` | POST | ✅ | 用服务令牌换本租户 DEK |
| `/models/config` | GET | ✅ | 三类模型配置包（Key 为密文） |
| `/entitlement` | GET | ✅ | 授权面（预留） |
| `/vector/...` | POST/PUT | ❌ **豁免** | 向量读写检索（见 §2.4） |

> 端点路径为**占位约定**。接入前必须与云端实际路由核对（`SAAS-API.zh.md` 当前为空）。

---

## 2. 请求摘要（Request MAC）

### 2.1 为什么需要

`serviceToken` 是**长期凭据**（登录后下发，只驻内存）。单靠 Bearer 头，
一旦它从日志、抓包或代理里泄露，攻击者可以在**任意时间、任意商户**发起任意请求。

请求摘要让云端能验证「这个请求确实由持有该令牌的客户端、在该时刻、为该动作生成」。
它**不是传输加密**（那是 TLS 的职责），而是给云端一个判定依据：

> 令牌泄露 ≠ 能伪造请求。

### 2.2 摘要输入

```
merchantId \n
departmentId \n
userId \n
timestamp \n
METHOD \n
path \n
bodySha256
```

| 字段 | 防什么 |
|---|---|
| `merchantId` | 跨商户冒用 |
| `departmentId` | 同商户跨部门越权 |
| `userId` | 同部门内冒用他人身份 |
| `timestamp` | **重放**（窗口外即失效） |
| `METHOD` | 把「创建」请求改成「删除」 |
| `path` | 改端点（换路径打另一个接口） |
| `bodySha256` | 同路径换 body（改金额、改维度、改 Key） |

**分行符分隔**是刻意的：`ab|c` 与 `a|bc` 在拼接后必须可区分，否则字段边界可被构造歧义。

- 算法：**HMAC-SHA256**（不是裸 SHA——裸哈希可被碰撞构造）
- 输出：十六进制
- 密钥（**`requestMacKey`**）：32 字节 / 64 位 hex，与用户令牌**不同的那把**，由云端按用户生成，**随登录响应下发**（`LoginResponseDto.requestMacKey`）。客户端存 `DasepHttpClient` 内存，**只用于本地计算签名、永不上行**——发出去=任何人都能伪造签名。
- `bodySha256` 用哈希而非原文：body 可能很大，签名串必须短且定长
- 空 body 的哈希取固定串 `empty`，使「无 body」也是确定值

### 2.3 请求头

| 头 | 值 |
|---|---|
| `x-dasep-ts` | Unix **秒** |
| `x-dasep-signature` | 摘要十六进制 |
| `x-dasep-sign-alg` | `sha256` |

**新鲜度窗口**：300 秒（`MAC_MAX_SKEW_SEC`）。超出即拒。

> ⚠️ 客户端时钟偏移超过窗口会导致全部请求被拒。**云端侧应同时接受双向偏移**，
> 或在登录响应里下发服务端时间供客户端校准。当前未实现校准，属已知缺口。

### 2.4 豁免：向量 / 遥测 / 登录

`EXEMPT_API_PARTS` 当前豁免三段路径：`/vector/`（大批量向量）、`/telemetry/`（遥测上报）、`/auth/login`（登录本身）。

- **`/vector/`**：body 是数百 KB ~ 数十 MB 的大批量向量，算 SHA-256 是纯开销；数据本身非机密（TLS 已保护传输），真正要防的越权由服务端按 `merchantId` / `departmentId` 隔离承担。
- **`/telemetry/`**：遥测上报，安全级别低，链路元数据（无对话正文）。
- **`/auth/login`**：登录时**还没有** serviceToken / requestMacKey / 身份，无从签名，也无可防重放的动作。

**豁免的是摘要，不是鉴权**：这些请求照样带 `Authorization` 与 scope 头。

> ⚠️ 往 `EXEMPT_API_PARTS` 加路径 = 放弃该路径的防重放。加之前先问：
> 这个 body 值得哈希吗？判断标准是「body 大到哈希开销不可接受」
> 或「body 不承载可篡改的动作」。

### 2.5 实现

```ts
import { computeMac, verifyMac, isExempt } from 'dasep-common'

const mac = computeMac({
    merchantId: 'm-1',
    departmentId: 'd-7',
    userId: 'u-42',
    timestamp: 1759000000,
    method: 'POST',
    path: '/api/v1/tenant/dek',
    body: { purpose: 'model' },
}, macKeyHex)

verifyMac(mac, headerFromRequest)   // 常量时间比较，无时序侧信道
```

云端侧**必须重新计算**再比对，不要直接信任头里的值。

---

## 3. 租户范围（scope）

### 3.1 自动附加，不由调用方指定

`DasepHttpClient` 构造时接收 `scope`，**每次请求自动附加**：

```
x-dasep-merchant-id: m-1
x-dasep-department-id: d-7
```

对象类型的 body 顶层也会并入 `merchantId` / `departmentId`。

**为什么在这一层而不是每个 API 方法自己加**：

1. **收口点唯一**。每加一个端点手写一遍 scope，迟早有一个漏掉——而漏掉的后果是跨商户数据泄漏，且不报错。
2. **漏不掉**。想漏就得显式覆盖，既有代码写的是「不带 scope」而非「忘了带」。
3. **调用方参数里没有这两个字段**，所以调用方**没有机会**指定别人的 scope。

### 3.2 body 中的 scope 不可被覆盖

若调用方 body 里的 `merchantId` 与本层不同，**抛错**而不是让调用方覆盖：

```
[dasep-http] 请求体试图覆盖 merchantId（m-999 ≠ m-1）：租户范围只能由本层决定
```

### 3.3 校验

`merchantId` 与 `departmentId` **均必填**，空串或空白即构造失败。

> 「商户级共享知识库」是真实组织形态，但它应该是一个**显式的部门记录**，
> 而不是 `departmentId: ''`。后者等于给跨部门查询留后门。

### 3.4 隔离由谁负责

⚠️ **客户端带 scope 不等于隔离成立**。真正的隔离必须在云端按**登录态**做，
且**不信任**客户端传来的值——令牌应绑定到 `(merchantId, departmentId, userId)`，
服务端校验三者一致。客户端带 scope 是让云端**能**隔离，不是隔离本身。

---

## 4. 错误约定

### 4.1 网络层不抛

`DasepHttpClient` 的**任何**失败（超时、连接被拒、非 JSON 响应、非 2xx）
都**不抛异常**，统一返回：

```ts
{ ok: false, status: number, error: string, data?: undefined }
```

理由与 DSH 现状一致：**别让一个后台网络请求崩掉 agent 进程**。
调用方判 `ok` 决定重试还是降级。

### 4.2 常见状态码

| 状态 | 含义 | 客户端应对 |
|---|---|---|
| 401 | 令牌无效/过期 | 重新登录 |
| 403 | scope 与令牌不匹配 | **安全事件**，上报 |
| 409 | 资源已存在 | 视为成功（幂等建集合） |
| 422 | 摘要不匹配 / 字段非法 | 不重试——重试同样会被拒 |
| 429 | 限流 | 按 `Retry-After` 退避 |
| 5xx | 服务端故障 | 指数退避重试 |

> 422 **不重试**：重试同一个错误请求，结果必然相同。

### 4.3 非 JSON 响应

网关错误页等非 JSON 响应，返回 `ok:false` 且 `error` 保留原文前 200 字符便于排查。

---

## 5. 幂等与同步

模型配置同步（`/models/config`）走 **revision 整包替换**：

- 响应带 `revision`
- 版本未变则**整包丢弃**：不重复解密、不重写投影
- 这是**桌面版主动拉取**（重启 / 登录后调 `/models/config`）→ `dasep-model-router` 的
  `refreshModelConfig` 应用的幂等依据（不做服务端推送）

同步必须暴露：同步时间、版本、分类错误（`AUTH_FAILED` / `NETWORK` / `MALFORMED`）。

---

## 6. 密钥处置

本节的硬约束来自 `CRYPTO.zh.md` §6：

- **模型 API Key 明文只在进程内存**，零落盘
- **不写 `config/app.json`**（明文且用户可手改）
- **不写 DSH 凭据存储**（落 `$DSH_HOME/.credentials.yaml` 明文）
- 云端下发的是**密文信封**，AAD 为 `tenant/{tenantId}/model/{modelId}`
- DEK 每次启动向 `/tenant/dek` 取，**仅在内存**，退出即消失

---

## 7. 已知缺口

- [ ] **时钟偏移**未处理：客户端与云端时间差超 300s 即全部被拒。云端应双向容忍或下发校时
- [ ] **摘要不覆盖响应体**：当前只验证请求。响应篡改（中间人改结果）需靠 TLS + 响应签名，未实现
- [ ] **`EXEMPT_API_PARTS` 是路径前缀匹配**（`includes`），若将来出现 `/vector/../admin` 这类路径需先规范化
- [ ] **令牌绑定 scope 的校验在云端**，客户端无从验证；`SAAS-API.zh.md` 尚未定义
- [x] **请求摘要密钥的获取路径已定**：随登录响应下发（`LoginResponseDto.requestMacKey`），客户端存内存、永不上行
- [ ] 无重放缓存接口定义：云端需自建（按 `(userId, signature)` 去重，窗口 300s）
- [ ] 端点路径为占位约定，`SAAS-API.zh.md` 为空，接入前须核对
