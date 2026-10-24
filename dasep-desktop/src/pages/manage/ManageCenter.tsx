import SettingsHeader from "../../components/setting/SettingsHeader";

export const name = "setting-manage";
/** 管理中心（设置弹窗左侧「管理中心」菜单） */
export default function ManageCenter() {
  return <SettingsHeader title="管理中心" subtitle="角色、数据域授权与系统设置" />;
}
