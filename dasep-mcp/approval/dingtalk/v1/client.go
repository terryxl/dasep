// Package dingtalk 实现钉钉 OA 审批「获取审批实例ID列表」API 的客户端封装。
package dingtalk

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

// baseURL 钉钉开放平台服务端 API 域名。
const baseURL = "https://api.dingtalk.com"

// ListInstanceIDsRequest 对应「获取审批实例ID列表」的请求体。
// 字段语义见：https://open.dingtalk.com/document/development/obtain-an-approval-list-of-instance-ids
type ListInstanceIDsRequest struct {
	ProcessCode string   `json:"processCode"` // 审批流的唯一码（必填）
	StartTime   int64    `json:"startTime"`   // 审批实例开始时间，Unix 毫秒（必填）
	EndTime     int64    `json:"endTime,omitempty"` // 审批实例结束时间，Unix 毫秒（可选）
	NextToken   int64    `json:"nextToken"`   // 分页游标，首次传 0（必填）
	MaxResults  int64    `json:"maxResults"`  // 每页大小，最多 20（必填）
	UserIDs     []string `json:"userIds,omitempty"`  // 发起人 userId 列表，最多 10（可选）
	Statuses    []string `json:"statuses,omitempty"` // RUNNING / TERMINATED / COMPLETED（可选）
}

// ListInstanceIDsResponse 「获取审批实例ID列表」的响应体。
type ListInstanceIDsResponse struct {
	Result struct {
		List      []string `json:"list"`      // 审批实例ID
		NextToken string   `json:"nextToken"` // 分页游标；非空表示还有更多
	} `json:"result"`
	Success bool `json:"success"`
}

// FormComponentValueDetail 审批实例表单控件值（详情）。name/value 为控件语义内容，即「要审批的内容」。
type FormComponentValueDetail struct {
	ID            string `json:"id"`            // 组件ID
	Name          string `json:"name"`          // 组件名称（如"报销金额"）
	Value         string `json:"value"`         // 标签值（填写内容）
	ExtValue      string `json:"extValue"`      // 标签扩展值
	ComponentType string `json:"componentType"` // 组件类型
}

// TaskDetail 审批实例的任务节点（详情）。
type TaskDetail struct {
	TaskID     int64  `json:"taskId"`
	UserID     string `json:"userId"`
	Status     string `json:"status"`     // NEW / RUNNING / PAUSED / CANCELED / COMPLETED / TERMINATED
	Result     string `json:"result"`     // AGREE / REFUSE / REDIRECTED
	ActivityID string `json:"activityId"`
}

// InstanceDetail 单个审批实例详情。字段见：https://open.dingtalk.com/document/development/obtains-the-details-of-a-single-approval-instance-pop
type InstanceDetail struct {
	Title               string                    `json:"title"`               // 审批实例标题
	FinishTime          string                    `json:"finishTime"`          // 结束时间
	OriginatorUserID    string                    `json:"originatorUserId"`    // 发起人 userId
	OriginatorDeptID    string                    `json:"originatorDeptId"`    // 发起人部门，-1 为根部门
	OriginatorDeptName  string                    `json:"originatorDeptName"`  // 发起人部门名称
	Status              string                    `json:"status"`              // RUNNING / TERMINATED / COMPLETED
	ApproverUserIDs     []string                  `json:"approverUserIds"`     // 审批人 userId
	CCUserIDs           []string                  `json:"ccUserIds"`           // 抄送人 userId
	Result              string                    `json:"result"`              // agree / refuse（status=COMPLETED 时）
	BusinessID          string                    `json:"businessId"`          // 业务编号
	CreateTime          string                    `json:"createTime"`          // 创建时间
	FormComponentValues []FormComponentValueDetail `json:"formComponentValues"` // 表单内容（要审批的核心）
	Tasks               []TaskDetail              `json:"tasks"`               // 任务列表
}

// GetProcessInstanceResponse 「获取单个审批实例详情」的响应体。
type GetProcessInstanceResponse struct {
	Result  InstanceDetail `json:"result"`
	Success bool           `json:"success"`
}

// Client 钉钉服务端 API 客户端。
type Client struct {
	// AccessToken 企业内部应用的 access token（经「获取企业内部应用的 accessToken」接口取得）。
	// 首个连接器先由调用方注入（如环境变量），后续再实现 token 自动换取/刷新。
	AccessToken string
	// HTTPClient 可注入自定义 http.Client（超时、代理等）；缺省用默认。
	HTTPClient *http.Client
}

// NewClient 构造钉钉客户端。
func NewClient(accessToken string) *Client {
	return &Client{
		AccessToken: accessToken,
		HTTPClient:  &http.Client{Timeout: 15 * time.Second},
	}
}

// ListApprovalInstanceIDs 调用 POST /v1.0/workflow/processes/instanceIds/query，
// 返回当前页的审批实例ID列表与分页游标。
func (c *Client) ListApprovalInstanceIDs(ctx context.Context, req ListInstanceIDsRequest) (*ListInstanceIDsResponse, error) {
	if req.ProcessCode == "" || req.StartTime == 0 {
		return nil, fmt.Errorf("dingtalk: processCode 与 startTime 为必填")
	}
	if req.MaxResults <= 0 || req.MaxResults > 20 {
		return nil, fmt.Errorf("dingtalk: maxResults 必须为 1~20")
	}

	body, err := json.Marshal(req)
	if err != nil {
		return nil, fmt.Errorf("dingtalk: 序列化请求失败: %w", err)
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/v1.0/workflow/processes/instanceIds/query", bytes.NewReader(body))
	if err != nil {
		return nil, fmt.Errorf("dingtalk: 构造请求失败: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("x-acs-dingtalk-access-token", c.AccessToken)

	resp, err := c.HTTPClient.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("dingtalk: 请求失败: %w", err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("dingtalk: 读取响应失败: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("dingtalk: HTTP %d: %s", resp.StatusCode, string(raw))
	}

	var out ListInstanceIDsResponse
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("dingtalk: 解析响应失败: %w", err)
	}
	if !out.Success {
		return nil, fmt.Errorf("dingtalk: 业务失败，响应: %s", string(raw))
	}
	return &out, nil
}

// GetProcessInstance 调用 GET /v1.0/workflow/processInstances?processInstanceId=xxx，
// 返回单个审批实例详情（含表单内容 formComponentValues）。
func (c *Client) GetProcessInstance(ctx context.Context, processInstanceID string) (*GetProcessInstanceResponse, error) {
	if processInstanceID == "" {
		return nil, fmt.Errorf("dingtalk: processInstanceId 为必填")
	}
	endpoint := baseURL + "/v1.0/workflow/processInstances?processInstanceId=" + url.QueryEscape(processInstanceID)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("dingtalk: 构造请求失败: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("x-acs-dingtalk-access-token", c.AccessToken)

	resp, err := c.HTTPClient.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("dingtalk: 请求失败: %w", err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("dingtalk: 读取响应失败: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("dingtalk: HTTP %d: %s", resp.StatusCode, string(raw))
	}

	var out GetProcessInstanceResponse
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("dingtalk: 解析响应失败: %w", err)
	}
	if !out.Success {
		return nil, fmt.Errorf("dingtalk: 业务失败，响应: %s", string(raw))
	}
	return &out, nil
}

// FormComponentValue 审批表单控件值。name 对应表单组件 label，value 为其填写值。
type FormComponentValue struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// StartProcessInstanceRequest 「发起审批实例」的请求体。
// 字段语义见：https://open.dingtalk.com/document/development/initiate-an-approval-process-without-a-process
type StartProcessInstanceRequest struct {
	ProcessCode         string               `json:"processCode"`           // 审批流唯一码（必填）
	OriginatorUserID    string               `json:"originatorUserId"`      // 发起人 userId（必填）
	DeptID              int64                `json:"deptId"`                // 发起人所在部门，根部门传 -1（必填）
	FormComponentValues []FormComponentValue `json:"formComponentValues,omitempty"` // 表单参数列表
	Approvers           []string             `json:"approvers,omitempty"`   // 审批人列表（可选，缺省按模板流程）
	CCList              []string             `json:"ccList,omitempty"`      // 抄送人列表（可选）
	CCStart             bool                 `json:"ccStart,omitempty"`     // 发起时抄送（可选）
	CCFinish            bool                 `json:"ccFinish,omitempty"`    // 结束时抄送（可选）
}

// StartProcessInstanceResponse 「发起审批实例」的响应体。
type StartProcessInstanceResponse struct {
	ProcessInstanceID string `json:"processInstanceId"`
	Success           bool   `json:"success"`
}

// StartProcessInstance 调用 POST /v1.0/workflow/processInstances，发起 OA 审批实例。
func (c *Client) StartProcessInstance(ctx context.Context, req StartProcessInstanceRequest) (*StartProcessInstanceResponse, error) {
	if req.ProcessCode == "" || req.OriginatorUserID == "" {
		return nil, fmt.Errorf("dingtalk: processCode 与 originatorUserId 为必填")
	}
	return c.postJSON[StartProcessInstanceResponse](ctx, "/v1.0/workflow/processInstances", req)
}

// TerminateProcessInstanceRequest 「撤销/终止审批实例」的请求体。
// 字段语义见：https://open.dingtalk.com/document/development/revoke-an-approval-instance
type TerminateProcessInstanceRequest struct {
	ProcessInstanceID string `json:"processInstanceId"` // 审批实例ID（必填）
	IsSystem          bool   `json:"isSystem,omitempty"` // true=系统直接终止；false=由指定操作者终止（需传发起人）
	Remark            string `json:"remark,omitempty"`   // 终止说明，≤1024 字符（可选）
	OperatingUserID   string `json:"operatingUserId,omitempty"` // 操作人 userId（isSystem=false 时必填）
}

// TerminateProcessInstanceResponse 「撤销/终止审批实例」的响应体。
type TerminateProcessInstanceResponse struct {
	Success bool `json:"success"`
}

// TerminateProcessInstance 调用 POST /v1.0/workflow/processInstances/terminate，撤销流程中的审批实例。
// 前置：模板需在钉钉管理后台勾选「允许提交人撤销审批中的审批单」，否则返回 820008。
func (c *Client) TerminateProcessInstance(ctx context.Context, req TerminateProcessInstanceRequest) (*TerminateProcessInstanceResponse, error) {
	if req.ProcessInstanceID == "" {
		return nil, fmt.Errorf("dingtalk: processInstanceId 为必填")
	}
	if !req.IsSystem && req.OperatingUserID == "" {
		return nil, fmt.Errorf("dingtalk: isSystem=false 时必须传 operatingUserId（发起人）")
	}
	return c.postJSON[TerminateProcessInstanceResponse](ctx, "/v1.0/workflow/processInstances/terminate", req)
}

// postJSON 通用 POST JSON 请求并解析响应，校验 HTTP 200 与 success=true。
func (c *Client) postJSON[T any](ctx context.Context, path string, body any) (*T, error) {
	data, err := json.Marshal(body)
	if err != nil {
		return nil, fmt.Errorf("dingtalk: 序列化请求失败: %w", err)
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+path, bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("dingtalk: 构造请求失败: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("x-acs-dingtalk-access-token", c.AccessToken)

	resp, err := c.HTTPClient.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("dingtalk: 请求失败: %w", err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("dingtalk: 读取响应失败: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("dingtalk: HTTP %d: %s", resp.StatusCode, string(raw))
	}

	var out T
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("dingtalk: 解析响应失败: %w", err)
	}
	return &out, nil
}
