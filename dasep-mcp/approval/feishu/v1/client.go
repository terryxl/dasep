// Package feishu 实现飞书审批「获取多个审批实例ID（list instances）」API 的客户端封装。
package feishu

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

// baseURL 飞书开放平台 API 域名。
const baseURL = "https://open.feishu.cn"

// ListInstancesRequest 「获取多个审批实例ID」的查询参数。
// 字段语义见：https://open.feishu.cn/document/server-docs/approval-v4/instance/list
type ListInstancesRequest struct {
	ApprovalCode string // 审批定义 Code（必填）
	StartTime    string // 创建时间区间起点，Unix 毫秒字符串（必填）
	EndTime      string // 创建时间区间终点，Unix 毫秒字符串（必填）；单次查询范围不超过 10 小时
	PageSize     int64  // 分页大小，1~100（可选，缺省 100）
	PageToken    string // 分页游标（可选，首次不传）
}

// Instance 审批实例的简要信息（首期只保留实例ID）。
type Instance struct {
	InstanceCode string `json:"instance_code"`
}

// ListInstancesResponse 「获取多个审批实例ID」的响应体。
type ListInstancesResponse struct {
	Code int    `json:"code"`
	Msg  string `json:"msg"`
	Data struct {
		Instances []Instance `json:"instances"`
		PageToken string     `json:"page_token"`
		HasMore   bool       `json:"has_more"`
	} `json:"data"`
}

// Client 飞书开放平台 API 客户端。
type Client struct {
	// TenantAccessToken 应用 tenant_access_token（经「获取 tenant_access_token」接口取得）。
	// 首个连接器先由调用方注入（如环境变量），后续再实现自动换取/刷新。
	TenantAccessToken string
	// HTTPClient 可注入自定义 http.Client；缺省用默认。
	HTTPClient *http.Client
}

// NewClient 构造飞书客户端。
func NewClient(tenantAccessToken string) *Client {
	return &Client{
		TenantAccessToken: tenantAccessToken,
		HTTPClient:        &http.Client{Timeout: 15 * time.Second},
	}
}

// ListInstances 调用 GET /open-apis/approval/v4/instances，
// 返回当前页的审批实例ID列表与分页信息。
func (c *Client) ListInstances(ctx context.Context, req ListInstancesRequest) (*ListInstancesResponse, error) {
	if req.ApprovalCode == "" || req.StartTime == "" || req.EndTime == "" {
		return nil, fmt.Errorf("feishu: approval_code、start_time、end_time 为必填")
	}

	q := url.Values{}
	q.Set("approval_code", req.ApprovalCode)
	q.Set("start_time", req.StartTime)
	q.Set("end_time", req.EndTime)
	if req.PageSize > 0 {
		q.Set("page_size", strconv.FormatInt(req.PageSize, 10))
	}
	if req.PageToken != "" {
		q.Set("page_token", req.PageToken)
	}

	endpoint := baseURL + "/open-apis/approval/v4/instances?" + q.Encode()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("feishu: 构造请求失败: %w", err)
	}
	httpReq.Header.Set("Authorization", "Bearer "+c.TenantAccessToken)
	httpReq.Header.Set("Content-Type", "application/json; charset=utf-8")

	resp, err := c.HTTPClient.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("feishu: 请求失败: %w", err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("feishu: 读取响应失败: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("feishu: HTTP %d: %s", resp.StatusCode, string(raw))
	}

	var out ListInstancesResponse
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("feishu: 解析响应失败: %w", err)
	}
	if out.Code != 0 {
		return nil, fmt.Errorf("feishu: 业务失败 code=%d msg=%s", out.Code, out.Msg)
	}
	return &out, nil
}

// FormControl 审批实例表单控件值（详情）。value 类型随控件而异（string/数组/对象），用 any 承接。
type FormControl struct {
	ID    string `json:"id"`    // 控件ID
	Name  string `json:"name"`  // 控件名称
	Type  string `json:"type"`  // 控件类型（input/amount/date/contact…）
	Value any    `json:"value"` // 填写内容（要审批的核心）
}

// ApprovalTask 审批实例的任务（详情）。
type ApprovalTask struct {
	TaskID string `json:"task_id"`
	UserID string `json:"user_id"`
	Status string `json:"status"` // PENDING / APPROVED / REJECTED / CANCELED / TRANSFERRED…
	Comment string `json:"comment"`
}

// InstanceDetail 单个审批实例详情。字段见：https://open.feishu.cn/document/server-docs/approval-v4/instance/get
type InstanceDetail struct {
	ApprovalName string         `json:"approval_name"` // 审批定义名称
	Status       string         `json:"status"`        // 审批状态
	StartTime    string         `json:"start_time"`    // 开始时间（Unix 毫秒字符串）
	EndTime      string         `json:"end_time"`      // 结束时间
	UserID       string         `json:"user_id"`       // 发起人 user_id
	OpenID       string         `json:"open_id"`       // 发起人 open_id
	SerialNumber string         `json:"serial_number"` // 单据编号
	Form         []FormControl  `json:"form"`          // 表单内容（要审批的核心）
	TaskList     []ApprovalTask `json:"task_list"`     // 任务列表
}

// GetInstanceResponse 「获取单个审批实例详情」的响应体。
type GetInstanceResponse struct {
	Code int            `json:"code"`
	Msg  string         `json:"msg"`
	Data InstanceDetail `json:"data"`
}

// GetInstance 调用 GET /open-apis/approval/v4/instances/:instance_id，
// 返回单个审批实例详情（含表单内容 form）。
func (c *Client) GetInstance(ctx context.Context, instanceCode string) (*GetInstanceResponse, error) {
	if instanceCode == "" {
		return nil, fmt.Errorf("feishu: instance_id 为必填")
	}
	endpoint := baseURL + "/open-apis/approval/v4/instances/" + url.PathEscape(instanceCode)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("feishu: 构造请求失败: %w", err)
	}
	httpReq.Header.Set("Authorization", "Bearer "+c.TenantAccessToken)
	httpReq.Header.Set("Content-Type", "application/json; charset=utf-8")

	resp, err := c.HTTPClient.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("feishu: 请求失败: %w", err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("feishu: 读取响应失败: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("feishu: HTTP %d: %s", resp.StatusCode, string(raw))
	}

	var out GetInstanceResponse
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("feishu: 解析响应失败: %w", err)
	}
	if out.Code != 0 {
		return nil, fmt.Errorf("feishu: 业务失败 code=%d msg=%s", out.Code, out.Msg)
	}
	return &out, nil
}
