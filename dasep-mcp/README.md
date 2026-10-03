# dasep-mcp

用友 / 金蝶 / 钉钉 / 飞书 / 聚水潭等**业务系统的 MCP 连接器集合**，统一用 Go 开发，
以标准 [Model Context Protocol](https://modelcontextprotocol.io) server 形式把三方系统能力暴露给大模型 / Agent。

面向**中小型与初创团队**——不接大型 ERP，聚焦「协同审批 + 轻量财务 + 进销存」三层业务数据。
每个连接器独立、可单独编译部署。

> 企业微信审批**暂不支持**（产品定位：企微多用于沟通 + 连接微信，审批使用率低，且缺待办 API），详见 `docs/dasep/mcp.zh.md`。

## 软件类别 / 软件 / 版本

```
dasep-mcp/
├── approval/                    # 软件类别：审批待办（钉钉 / 飞书已实现「获取审批实例ID列表」）
│   ├── dingtalk/v1/             #   钉钉 · 获取审批实例ID列表
│   └── feishu/v1/               #   飞书 · 获取多个审批实例ID
├── finance/                     # 软件类别：财务
│   ├── kingdee/v1/              #   金蝶云星辰（待实现）
│   └── chanjet/v1/              #   畅捷通好会计（待实现）
├── inventory/                   # 软件类别：进销存
│   ├── jushuitan/v1/            #   聚水潭（待实现）
│   └── guanjiapu/v1/            #   管家婆（待实现）
└── cmd/
    ├── dingtalk/                # 钉钉连接器 MCP server 入口（stdio）
    └── feishu/                  # 飞书连接器 MCP server 入口（stdio）
```

## 审批连接器（钉钉 / 飞书）

两连接器都暴露同一 MCP tool `list_approval_instance_ids`（获取审批实例ID列表），
平台差异在连接器内部适配，便于上层收敛为统一 tool 面（`list_my_pending_approvals` 等，见 `docs/dasep/mcp.zh.md`）。

### 钉钉

暴露 3 个 MCP tool：`list_approval_instance_ids`（获取审批实例ID列表）、`start_approval`（发起审批）、`terminate_approval`（撤销审批）。
评论接口不提供。撤销需模板在钉钉后台勾选「允许提交人撤销审批中的审批单」。

```bash
export DINGTALK_ACCESS_TOKEN=<企业内部应用 access token>
go run ./cmd/dingtalk
```

### 飞书

调用 `GET /open-apis/approval/v4/instances`（获取多个审批实例ID），返回当前页审批实例ID、分页游标与数量。
单次时间区间不超过 10 小时。

```bash
export FEISHU_TENANT_ACCESS_TOKEN=<应用 tenant_access_token>
go run ./cmd/feishu
```

> 两平台 token 均走环境变量读取（密钥托管，不落配置明文）；token 自动换取/刷新见 `docs/dasep/mcp.zh.md` 待办。

### 对接配置（config/app.json 参考）

连接器配置统一进 `config/app.json`，节点如：

```jsonc
"mcp": {
  "dingtalk": { "enabled": true, "accessTokenEnv": "DINGTALK_ACCESS_TOKEN" },
  "feishu":   { "enabled": true, "accessTokenEnv": "FEISHU_TENANT_ACCESS_TOKEN" }
}
```

> token 走密钥托管，不落日志/明文；接入链路见仓库 docs/dasep/crypto.zh.md。

## 开发 / 验证

```bash
go build ./...   # 编译全部
go vet ./...     # 静态检查
go test ./...    # 单元测试
```

## 许可

[MIT](LICENSE)。免费、可商用、可修改再分发，保留版权声明即可。
