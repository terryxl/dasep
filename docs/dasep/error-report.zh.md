# 运行时错误收口（分级上抛 UI + 全量上云上报）

## 1. 定位

客户端所有 `error` 级日志在**唯一收口点**（`logger.error(...)`）被拦截，做两件事：
- **分级上抛 UI**：内部错误用户能看到（限频去重 + 脱敏）；
- **批量上报云端**：全量 Error 上云，供"简端客户端"远程诊断（**与对话链路遥测完全独立**）。

## 2. 收口点与链路

- **钩子**：`ILogger` 的 `error()` 写盘后触发 `onError`（`dasep-common/log/logger.ts`）。
  host 装配的 `ErrorReporter`（`dasep-core/error/ErrorReporter.ts`）作为 onError 注入
  `hostLogger` + 每个插件的 `createPluginLogger`（loader 透传同一代理），
  `ctx.dasepErrorReporter` 收口。
- **脱敏**（`dasep-common/log/sanitize.ts`）：token / JWT / 64 位 hex（DEK、模型明文 Key、
  requestMacKey 同形量）/ mac 签名 / 敏感绝对路径 / 邮箱 / 手机号——**明文密钥等敏感量
  绝不上 UI、绝不出本机**。
- **分级上抛**：默认 error 上抛 UI（`kind:'system.error'`，channel system）；
  `fields.ui === false` 可显式抑制（后台可恢复错误只记日志 + 上云，不上抛）。
  同一 scope+message 在 10s 内只抛一次（限频去重）。

## 3. 批量缓冲 + 上传（用户核心诉求）

错误**不是逐条上传**，而是：

```
logger.error(...) → ErrorReporter → 脱敏 → 落盘 ~/.dasep/log/error.json（FileErrorStore）
   → 满 maxBatch 条（默认 10）或距上次 ≥ intervalMs（默认 5 分钟）→ 批量上传一次
   → 上传成功 → 清空 error.json；失败 → 保留等下次 / 联网补发
```

- **落盘**：`~/.dasep/log/error.json`（JSON 数组，上限 500 条丢最旧；原子写临时文件 + rename）。
- **批量 wire**：一次 `POST /api/v1/logs/errors`，body 为 `ErrorReportDto[]`（**免 MAC**——
  诊断数据安全级别低，见 request-mac.ts EXEMPT_API_PARTS）。
- **去重**：落盘 append 按 `scope|message` 去重（同错替换为最新）；上传前再兜底去重。
- **断网**：请求经 HttpClient（networkGuard）短路，上传失败保留缓冲；联网（订阅
  `ctx.dasepNetwork.on('change')`）触发一次补发。
- **无身份**（未登录，无租户归属）：只上抛 UI + 不落盘不上报（无 merchantId 无法归属）。

## 4. 配置（config/app.json `errorReport`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 云端上报开关；`false` 只本地上抛 + 落盘，不上报 |
| `maxBatch` | `10` | 满 N 条触发批量上传 |
| `intervalMs` | `300000` | 距上次 ≥ N ms 触发批量上传（5 分钟） |
| `clientVersion` | 无 | 上报附带的客户端版本 |

## 5. 归属

- 契约：`dasep-common`（`dtos/error-report.dto.ts` / `types/log-upload.types.ts` /
  `types/error-buffer.types.ts` / `types/error-reporter.types.ts` / `log/sanitize.ts`）。
- 落盘实现：`dasep-storage/error/FileErrorStore`。
- 收口实现：`dasep-core/error/ErrorReporter`。
- SDK 实现：`dasep-remote-client/src/sdk/log-sdk.ts`（`installLogSdk` 装配 `ctx.dasepLogSdk`）。
- 装配：`host/bootstrap.ts`（读 errorReport 配置 → 建 FileErrorStore → 装配 ErrorReporter
  → 注入 ctx + `ILogger.onError` 代理）。
