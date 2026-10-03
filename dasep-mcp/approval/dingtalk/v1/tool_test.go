package dingtalk

import (
	"testing"
)

// 验证：即使 client 未配置（token 空），server 也会注册工具（tool 面完整，
// 调用时返回明确错误提示），结构可被 MCP client 正常发现。
func TestNewServerRegistersTool(t *testing.T) {
	s := NewServer(nil)
	tools := s.ListTools()
	if len(tools) != 4 {
		t.Fatalf("期望注册 4 个 tool（list/start/terminate/detail），实际 %d 个", len(tools))
	}
	for _, name := range []string{toolName, "start_approval", "terminate_approval", "get_approval_detail"} {
		if _, ok := tools[name]; !ok {
			t.Fatalf("未注册 tool %s", name)
		}
	}
}
