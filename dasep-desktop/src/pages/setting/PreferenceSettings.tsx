import { useState } from "react";
import SettingsHeader from "../../components/setting/SettingsHeader";
import Toggle from "../../components/setting/Toggle";
import { ICONS } from "dasep-component";

/**
 * 设置 · 我的偏好
 *
 * 标题行右侧（靠右）两个开关：自动收集 / 启用·禁用。
 * 这两个开关原先散落在「资料库」侧栏「我的偏好」项的三点菜单里，现统一收口到
 * 设置页标题行，便于集中管理（沿用原有的本地开关状态）。
 */
export default function PreferenceSettings() {
  const [autoCollect, setAutoCollect] = useState(true);
  const [prefsEnabled, setPrefsEnabled] = useState(true);

  return (
    <SettingsHeader
      title="我的偏好"
      subtitle="我的偏好配置（JSON 编辑）"
      action={
        <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 7,
              fontSize: 12.5,
              color: "var(--text-2)",
            }}
          >
            {ICONS["refresh"]}
            <span>自动收集</span>
            <Toggle on={autoCollect} onChange={setAutoCollect} />
          </span>
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 7,
              fontSize: 12.5,
              color: "var(--text-2)",
            }}
          >
            {ICONS["shield"]}
            <span>启用 / 禁用</span>
            <Toggle on={prefsEnabled} onChange={setPrefsEnabled} />
          </span>
        </div>
      }
    />
  );
}
