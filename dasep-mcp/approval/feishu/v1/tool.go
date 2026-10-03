package feishu

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/mark3labs/mcp-go/mcp"
	"github.com/mark3labs/mcp-go/server"
)

// toolName 「获取多个审批实例ID」的 MCP tool 名。与钉钉/企微连接器保持同构的
// "list_approval_instance_ids"，便于上层收敛为统一 tool 面。
const toolName = "list_approval_instance_ids"

// NewServer 组装飞书 MCP server，注册「获取多个审批实例ID」tool。
// client 为已配置 tenant_access_token 的飞书客户端（nil 时静默跳过工具注册，不 panic）。
func NewServer(client *Client) *server.MCPServer {
	s := server.NewMCPServer(
		"dasep-feishu",
		"v1",
		server.WithToolCapabilities(true),
	)

	tool := mcp.NewTool(
		toolName,
		mcp.WithDescription("批量获取飞书审批实例ID列表。返回当前页的审批实例ID、分页游标与数量。"),
		mcp.WithString("approvalCode", mcp.Required(), mcp.Description("审批定义 Code（必填）")),
		mcp.WithString("startTime", mcp.Required(), mcp.Description("创建时间区间起点，Unix 毫秒时间戳（必填）")),
		mcp.WithString("endTime", mcp.Required(), mcp.Description("创建时间区间终点，Unix 毫秒时间戳（必填）；与 startTime 跨度不超过 10 小时）")),
		mcp.WithString("pageSize", mcp.Description("分页大小，1~100（可选，缺省 100）")),
		mcp.WithString("pageToken", mcp.Description("分页游标（可选，首次不传，后续用返回的 pageToken）")),
	)

	s.AddTool(tool, func(ctx context.Context, request mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		if client == nil {
			return textResult(`{"error":"feishu client 未配置（缺少 tenant_access_token）"}`), nil
		}
		args, ok := request.Params.Arguments.(map[string]any)
		if !ok {
			return textResult(`{"error":"arguments 非法"}`), nil
		}
		req, err := parseArgs(args)
		if err != nil {
			return textResult(fmt.Sprintf(`{"error":%q}`, err.Error())), nil
		}
		resp, err := client.ListInstances(ctx, req)
		if err != nil {
			return textResult(fmt.Sprintf(`{"error":%q}`, err.Error())), nil
		}
		ids := make([]string, 0, len(resp.Data.Instances))
		for _, ins := range resp.Data.Instances {
			ids = append(ids, ins.InstanceCode)
		}
		out := map[string]any{
			"count":       len(ids),
			"instanceIds": ids,
			"hasMore":     resp.Data.HasMore,
			"pageToken":   resp.Data.PageToken,
		}
		data, _ := json.Marshal(out)
		return textResult(string(data)), nil
	})

	// 获取单个审批实例详情（只读——「待办 → 详情」闭环：拿审批内容）
	detailTool := mcp.NewTool(
		"get_approval_detail",
		mcp.WithDescription("获取单个飞书审批实例详情。按审批实例 Code 返回名称、状态、发起人、表单内容（form，即要审批的内容）等。"),
		mcp.WithString("instanceId", mcp.Required(), mcp.Description("审批实例 Code（必填，取自 list_approval_instance_ids 的 instanceIds）")),
	)
	s.AddTool(detailTool, func(ctx context.Context, request mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		if client == nil {
			return textResult(`{"error":"feishu client 未配置（缺少 tenant_access_token）"}`), nil
		}
		args, ok := request.Params.Arguments.(map[string]any)
		if !ok {
			return textResult(`{"error":"arguments 非法"}`), nil
		}
		code := str(args["instanceId"])
		if code == "" {
			return textResult(`{"error":"instanceId 为必填"}`), nil
		}
		resp, err := client.GetInstance(ctx, code)
		if err != nil {
			return textResult(fmt.Sprintf(`{"error":%q}`, err.Error())), nil
		}
		d := resp.Data
		out := map[string]any{
			"instanceCode": code,
			"approvalName": d.ApprovalName,
			"status":       d.Status,
			"startTime":    d.StartTime,
			"endTime":      d.EndTime,
			"userId":       d.UserID,
			"openId":       d.OpenID,
			"serialNumber": d.SerialNumber,
			"form":         d.Form,
			"taskList":     d.TaskList,
		}
		data, _ := json.Marshal(out)
		return textResult(string(data)), nil
	})

	return s
}

// parseArgs 把 MCP 参数转成 ListInstancesRequest。飞书 start_time/end_time 本身即毫秒字符串，原样透传。
func parseArgs(args map[string]any) (ListInstancesRequest, error) {
	var req ListInstancesRequest

	req.ApprovalCode = str(args["approvalCode"])
	req.StartTime = str(args["startTime"])
	req.EndTime = str(args["endTime"])
	if req.ApprovalCode == "" || req.StartTime == "" || req.EndTime == "" {
		return req, fmt.Errorf("approvalCode、startTime、endTime 为必填")
	}
	if v, ok := args["pageSize"]; ok && v != nil {
		n, err := int64Val(v)
		if err != nil {
			return req, fmt.Errorf("pageSize 非法: %w", err)
		}
		req.PageSize = n
	} else {
		req.PageSize = 100
	}
	req.PageToken = str(args["pageToken"])
	return req, nil
}

func str(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case nil:
		return ""
	default:
		return fmt.Sprintf("%v", t)
	}
}

func int64Val(v any) (int64, error) {
	switch t := v.(type) {
	case float64:
		return int64(t), nil
	case json.Number:
		return t.Int64()
	case string:
		return strconv.ParseInt(strings.TrimSpace(t), 10, 64)
	case nil:
		return 0, nil
	default:
		return 0, fmt.Errorf("无法识别为整数: %v", v)
	}
}

func textResult(text string) *mcp.CallToolResult {
	return &mcp.CallToolResult{
		Content: []mcp.Content{mcp.TextContent{Type: "text", Text: text}},
	}
}
