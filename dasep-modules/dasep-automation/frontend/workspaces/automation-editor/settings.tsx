/**
 * 自动化模块设置页（插件化示例）。
 * 由 dasep-automation/frontend/index.ts 经 registerSetting 贡献，插入壳设置弹窗。
 * 占位：触发规则 / 定时任务 / 运行日志配置项待业务填充。
 */
export default function AutomationSettings() {
  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ margin: "0 0 8px", fontSize: 16 }}>自动化设置</h2>
      <p style={{ margin: 0, color: "#9aa3b2", fontSize: 13 }}>
        触发规则、定时任务与运行日志相关的配置项将在此呈现（模块插件贡献的设置页）。
      </p>
    </div>
  );
}
