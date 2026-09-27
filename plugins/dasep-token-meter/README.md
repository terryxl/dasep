## dasep‑token‑meter Token 用量计量插件

1. 接收 dasep‑model‑proxy 上报输入输出 token 消耗数据
2. 按会话、用户维度统计大模型 token 消耗用量
3. 提供用量查询接口、简单用量阈值告警；**只做计量统计，不做计费逻辑**
4. SaaS 模式用于租户用量统计；单机模式可关闭