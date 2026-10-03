// Command dingtalk 以 stdio transport 启动钉钉审批 MCP server。
// 首次连接器：暴露「获取审批实例ID列表」（list_approval_instance_ids）。
//
// 用法：
//
//	export DINGTALK_ACCESS_TOKEN=<企业内部应用 accessToken>
//	go run ./cmd/dingtalk
package main

import (
	"log"
	"os"

	"github.com/dasep/dasep-mcp/approval/dingtalk/v1"
	"github.com/mark3labs/mcp-go/server"
)

func main() {
	accessToken := os.Getenv("DINGTALK_ACCESS_TOKEN")
	// token 未配置时仍启动 server（工具注册时静默跳过），便于结构验证与错误提示。
	// 真实接入时需先经「获取企业内部应用的 accessToken」接口换 token。
	var client *dingtalk.Client
	if accessToken != "" {
		client = dingtalk.NewClient(accessToken)
	}

	s := dingtalk.NewServer(client)
	log.Printf("[dasep-dingtalk] MCP server 就绪（access_token 已配置: %v）", accessToken != "")
	if err := server.ServeStdio(s); err != nil {
		log.Fatalf("[dasep-dingtalk] server 退出: %v", err)
	}
}
