import SettingsHeader from "../../components/setting/SettingsHeader";
import Toggle from "../../components/setting/Toggle";
import { ICONS } from "@dasep-ai/component";
import {
  usePreferenceEnabled,
  usePreferenceInjectPrompt,
  setPreferenceEnabled,
  setPreferenceInjectPrompt,
} from "../../store/preferenceSettingsStore";

export const name = "setting-preference";
/**
 * 设置 · 我的偏好
 *
 * 标题行右侧（靠右）两个开关：自动收集 / 启用·禁用。
 * 两个开关的状态持久化到桌面端偏好配置（dasep-config 桥 →
 * `~/.dasep/dasep-desktop/config.yml` 的 `preferenceInjectPrompt` / `preferenceEnabled`），
 * 默认开启（代码与 app.json 默认均为 true），用户设置覆盖默认。
 */
export default function PreferenceSettings() {
  const enabled = usePreferenceEnabled();
  const injectPrompt = usePreferenceInjectPrompt();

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
            <Toggle on={injectPrompt} onChange={(v) => { void setPreferenceInjectPrompt(v); }} />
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
            <span>启用/禁用</span>
            <Toggle on={enabled} onChange={(v) => { void setPreferenceEnabled(v); }} />
          </span>
        </div>
      }
    />
  );
}
