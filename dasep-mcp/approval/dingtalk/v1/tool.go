package dingtalk

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/mark3labs/mcp-go/mcp"
	"github.com/mark3labs/mcp-go/server"
)

// toolName 「获取审批实例ID列表」的 MCP tool 名。对模型暴露为统一 tool 面。
const toolName = "list_approval_instance_ids"

// NewServer 组装钉钉 MCP server，注册「获取审批实例ID列表」tool。
// client 为已配置 access token 的钉钉客户端（nil 时静默跳过工具注册，不 panic）。
func NewServer(client *Client) *server.MCPServer {
	s := server.NewMCPServer(
		"dasep-dingtalk",
		"v1",
		server.WithToolCapabilities(true),
	)

	// tool 参数统一走 string（由 handler 转换），降低对 mark3labs 版本 API 的依赖。
	tool := mcp.NewTool(
		toolName,
		mcp.WithDescription("获取钉钉 OA 审批的审批实例ID列表。返回当前页的审批实例ID、分页游标与数量。"),
		mcp.WithString("processCode", mcp.Required(), mcp.Description("审批流的唯一码 processCode（必填）")),
		mcp.WithString("startTime", mcp.Required(), mcp.Description("审批实例开始时间，Unix 毫秒时间戳，如 1586448000000（必填）")),
		mcp.WithString("endTime", mcp.Description("审批实例结束时间，Unix 毫秒时间戳（可选，缺省取当前时间）")),
		mcp.WithString("nextToken", mcp.Description("分页游标，首次传 0（必填）")),
		mcp.WithString("maxResults", mcp.Description("每页大小，最多 20（必填）")),
		mcp.WithString("userIds", mcp.Description("发起人 userId 列表，逗号分隔，最多 10（可选）")),
		mcp.WithString("statuses", mcp.Description("流程实例状态，逗号分隔，枚举 RUNNING/TERMINATED/COMPLETED（可选，缺省查全部）")),
	)

	s.AddTool(tool, func(ctx context.Context, request mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		if client == nil {
			return textResult(`{"error":"dingtalk client 未配置（缺少 access token）"}`), nil
		}
		args, ok := request.Params.Arguments.(map[string]any)
		if !ok {
			return textResult(`{"error":"arguments 非法"}`), nil
		}
		req, err := parseArgs(args)
		if err != nil {
			return textResult(fmt.Sprintf(`{"error":%q}`, err.Error())), nil
		}
		resp, err := client.ListApprovalInstanceIDs(ctx, req)
		if err != nil {
			return textResult(fmt.Sprintf(`{"error":%q}`, err.Error())), nil
		}
		// 仅返回实例ID与游标，不透出敏感明细；详情由 get_approval_detail 承接（后续连接器）。
		out := map[string]any{
			"count":       len(resp.Result.List),
			"instanceIds": resp.Result.List,
			"nextToken":   resp.Result.NextToken,
		}
		data, _ := json.Marshal(out)
		return textResult(string(data)), nil
	})

	// 发起审批实例（写操作——用户决策保留；调用方需自行确认是否允许发起）
	startTool := mcp.NewTool(
		"start_approval",
		mcp.WithDescription("发起一个钉钉 OA 审批实例。需提供审批流 processCode、发起人 userId、部门；表单值按模板控件以 JSON 传入。"),
		mcp.WithString("processCode", mcp.Required(), mcp.Description("审批流唯一码 processCode（必填）")),
		mcp.WithString("originatorUserId", mcp.Required(), mcp.Description("审批发起人的 userId（必填）")),
		mcp.WithString("deptId", mcp.Required(), mcp.Description("发起人所在部门，根部门传 -1（必填）")),
		mcp.WithString("formValues", mcp.Description("表单参数 JSON，如 [{\"name\":\"请假类型\",\"value\":\"事假\"}]（可选）")),
		mcp.WithString("approvers", mcp.Description("审批人 userId 列表，逗号分隔（可选，缺省按模板流程）")),
		mcp.WithString("ccList", mcp.Description("抄送人 userId 列表，逗号分隔（可选）")),
		mcp.WithString("ccStart", mcp.Description("发起时抄送，true/false（可选）")),
		mcp.WithString("ccFinish", mcp.Description("结束时抄送，true/false（可选）")),
	)
	s.AddTool(startTool, func(ctx context.Context, request mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		if client == nil {
			return textResult(`{"error":"dingtalk client 未配置（缺少 access token）"}`), nil
		}
		args, ok := request.Params.Arguments.(map[string]any)
		if !ok {
			return textResult(`{"error":"arguments 非法"}`), nil
		}
		req, err := parseStartArgs(args)
		if err != nil {
			return textResult(fmt.Sprintf(`{"error":%q}`, err.Error())), nil
		}
		resp, err := client.StartProcessInstance(ctx, req)
		if err != nil {
			return textResult(fmt.Sprintf(`{"error":%q}`, err.Error())), nil
		}
		data, _ := json.Marshal(map[string]any{"processInstanceId": resp.ProcessInstanceID, "success": resp.Success})
		return textResult(string(data)), nil
	})

	// 撤销/终止审批实例（写操作——用户决策保留）
	terminateTool := mcp.NewTool(
		"terminate_approval",
		mcp.WithDescription("撤销（终止）流程中的钉钉 OA 审批实例。需模板已在钉钉后台勾选「允许提交人撤销审批中的审批单」。"),
		mcp.WithString("processInstanceId", mcp.Required(), mcp.Description("审批实例ID（必填）")),
		mcp.WithString("isSystem", mcp.Description("true=系统直接终止；false=由指定操作者终止（需传发起人），默认 true（可选）")),
		mcp.WithString("remark", mcp.Description("终止说明，≤1024 字符（可选）")),
		mcp.WithString("operatingUserId", mcp.Description("操作人 userId，isSystem=false 时必填（可选）")),
	)
	s.AddTool(terminateTool, func(ctx context.Context, request mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		if client == nil {
			return textResult(`{"error":"dingtalk client 未配置（缺少 access token）"}`), nil
		}
		args, ok := request.Params.Arguments.(map[string]any)
		if !ok {
			return textResult(`{"error":"arguments 非法"}`), nil
		}
		req, err := parseTerminateArgs(args)
		if err != nil {
			return textResult(fmt.Sprintf(`{"error":%q}`, err.Error())), nil
		}
		resp, err := client.TerminateProcessInstance(ctx, req)
		if err != nil {
			return textResult(fmt.Sprintf(`{"error":%q}`, err.Error())), nil
		}
		data, _ := json.Marshal(map[string]any{"success": resp.Success})
		return textResult(string(data)), nil
	})

	// 获取单个审批实例详情（只读——「待办 → 详情」闭环：拿审批内容）
	detailTool := mcp.NewTool(
		"get_approval_detail",
		mcp.WithDescription("获取单个钉钉 OA 审批实例详情。按审批实例ID返回标题、状态、发起人、审批人、表单内容（formComponentValues，即要审批的内容）等。"),
		mcp.WithString("processInstanceId", mcp.Required(), mcp.Description("审批实例ID（必填，取自 list_approval_instance_ids 的 instanceIds）")),
	)
	s.AddTool(detailTool, func(ctx context.Context, request mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		if client == nil {
			return textResult(`{"error":"dingtalk client 未配置（缺少 access token）"}`), nil
		}
		args, ok := request.Params.Arguments.(map[string]any)
		if !ok {
			return textResult(`{"error":"arguments 非法"}`), nil
		}
		pid := str(args["processInstanceId"])
		if pid == "" {
			return textResult(`{"error":"processInstanceId 为必填"}`), nil
		}
		resp, err := client.GetProcessInstance(ctx, pid)
		if err != nil {
			return textResult(fmt.Sprintf(`{"error":%q}`, err.Error())), nil
		}
		d := resp.Result
		out := map[string]any{
			"processInstanceId": pid,
			"title":             d.Title,
			"status":            d.Status,
			"originatorUserId":  d.OriginatorUserID,
			"originatorDeptName": d.OriginatorDeptName,
			"approverUserIds":   d.ApproverUserIDs,
			"ccUserIds":         d.CCUserIDs,
			"result":            d.Result,
			"businessId":        d.BusinessID,
			"createTime":        d.CreateTime,
			"finishTime":        d.FinishTime,
			"form":              d.FormComponentValues,
			"tasks":             d.Tasks,
		}
		data, _ := json.Marshal(out)
		return textResult(string(data)), nil
	})

	return s
}

// parseStartArgs 把 MCP 参数转成 StartProcessInstanceRequest。
func parseStartArgs(args map[string]any) (StartProcessInstanceRequest, error) {
	var req StartProcessInstanceRequest
	req.ProcessCode = str(args["processCode"])
	req.OriginatorUserID = str(args["originatorUserId"])
	if req.ProcessCode == "" || req.OriginatorUserID == "" {
		return req, fmt.Errorf("processCode、originatorUserId 为必填")
	}
	var err error
	req.DeptID, err = int64Val(args["deptId"])
	if err != nil {
		return req, fmt.Errorf("deptId 非法: %w", err)
	}
	if v, ok := args["formValues"]; ok && str(v) != "" {
		if err := json.Unmarshal([]byte(str(v)), &req.FormComponentValues); err != nil {
			return req, fmt.Errorf("formValues 非法 JSON: %w", err)
		}
	}
	if v, ok := args["approvers"]; ok && v != nil {
		req.Approvers = splitCSV(str(v))
	}
	if v, ok := args["ccList"]; ok && v != nil {
		req.CCList = splitCSV(str(v))
	}
	if v, ok := args["ccStart"]; ok && v != nil {
		req.CCStart, err = boolVal(v)
		if err != nil {
			return req, fmt.Errorf("ccStart 非法: %w", err)
		}
	}
	if v, ok := args["ccFinish"]; ok && v != nil {
		req.CCFinish, err = boolVal(v)
		if err != nil {
			return req, fmt.Errorf("ccFinish 非法: %w", err)
		}
	}
	return req, nil
}

// parseTerminateArgs 把 MCP 参数转成 TerminateProcessInstanceRequest。
func parseTerminateArgs(args map[string]any) (TerminateProcessInstanceRequest, error) {
	var req TerminateProcessInstanceRequest
	req.ProcessInstanceID = str(args["processInstanceId"])
	if req.ProcessInstanceID == "" {
		return req, fmt.Errorf("processInstanceId 为必填")
	}
	var err error
	req.IsSystem = true // 默认系统直接终止
	if v, ok := args["isSystem"]; ok && v != nil {
		req.IsSystem, err = boolVal(v)
		if err != nil {
			return req, fmt.Errorf("isSystem 非法: %w", err)
		}
	}
	req.Remark = str(args["remark"])
	req.OperatingUserID = str(args["operatingUserId"])
	return req, nil
}

func boolVal(v any) (bool, error) {
	switch t := v.(type) {
	case bool:
		return t, nil
	case string:
		return strconv.ParseBool(strings.TrimSpace(t))
	case nil:
		return false, nil
	default:
		return false, fmt.Errorf("无法识别为布尔: %v", v)
	}
}

// parseArgs 把 MCP 参数（map[string]any）转成 ListInstanceIDsRequest。
func parseArgs(args map[string]any) (ListInstanceIDsRequest, error) {
	var req ListInstanceIDsRequest
	var err error

	req.ProcessCode = str(args["processCode"])
	req.StartTime, err = int64Val(args["startTime"])
	if err != nil {
		return req, fmt.Errorf("startTime 非法: %w", err)
	}
	if v, ok := args["endTime"]; ok && v != nil {
		req.EndTime, err = int64Val(v)
		if err != nil {
			return req, fmt.Errorf("endTime 非法: %w", err)
		}
	}
	// nextToken 缺省 0，maxResults 缺省 20
	req.NextToken, _ = int64Val(args["nextToken"])
	if v, ok := args["maxResults"]; ok && v != nil {
		req.MaxResults, err = int64Val(v)
		if err != nil {
			return req, fmt.Errorf("maxResults 非法: %w", err)
		}
	} else {
		req.MaxResults = 20
	}
	if v, ok := args["userIds"]; ok && v != nil {
		req.UserIDs = splitCSV(str(v))
	}
	if v, ok := args["statuses"]; ok && v != nil {
		req.Statuses = splitCSV(str(v))
	}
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

func splitCSV(s string) []string {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	var out []string
	for _, part := range strings.Split(s, ",") {
		if p := strings.TrimSpace(part); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// textResult 构造一个纯文本的 MCP tool 结果。
func textResult(text string) *mcp.CallToolResult {
	return &mcp.CallToolResult{
		Content: []mcp.Content{mcp.TextContent{Type: "text", Text: text}},
	}
}
