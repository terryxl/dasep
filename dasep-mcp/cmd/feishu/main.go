// Command feishu 以 stdio transport 启动飞书审批 MCP server。
// 暴露「获取多个审批实例ID」（list_approval_instance_ids）。
//
// 用法：
//
//	export FEISHU_TENANT_ACCESS_TOKEN=<应用 tenant_access_token>
//	go run ./cmd/feishu
package main

import (
	"log"
	"os"

	"github.com/dasep/dasep-mcp/approval/feishu/v1"
	"github.com/mark3labs/mcp-go/server"
)

func main() {
	accessToken := os.Getenv("FEISHU_TENANT_ACCESS_TOKEN")
	var client *feishu.Client
	if accessToken != "" {
		client = feishu.NewClient(accessToken)
	}

	s := feishu.NewServer(client)
	log.Printf("[dasep-feishu] MCP server 就绪（tenant_access_token 已配置: %v）", accessToken != "")
	if err := server.ServeStdio(s); err != nil {
		log.Fatalf("[dasep-feishu] server 退出: %v", err)
	}
}
