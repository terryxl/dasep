import {  useEffect, useState } from "react";
import SettingsHeader from "../../components/setting/SettingsHeader";
import Toggle from "../../components/setting/Toggle";
import { ICONS, toast } from "@dasep-ai/component";
import { createRpcClient } from "@dasep-ai/component";
import {
  usePreferenceEnabled,
  usePreferenceInjectPrompt,
  setPreferenceEnabled,
  setPreferenceInjectPrompt,
} from "../../store/preferenceSettingsStore";
import { errorFields } from "@dasep-ai/component/src/chat-view/services/log.ts";
import { getDefaultLogger } from "@dasep-ai/common";
import styles from "../../styles/preference-settings.module.scss";

const client = createRpcClient();
const log = getDefaultLogger("dasep-ui.preference");

export const name = "setting-preference";
/**
 * 设置 · 我的偏好
 *
 * 标题行右侧（靠右）两个开关：自动收集 / 启用·禁用（持久化到 config.yml）。
 * 开关右侧是「保存」按钮；正文区为 PREFERENCE.md（`~/.dasep/storage/PREFERENCE.md`）
 * 的**原始文本**编辑：不做 markdown 渲染、不做行解析/截断，直接编辑原文，
 * 保存后原样原子落盘（写坏不丢数据），之后对话即生效。
 * 文件不存在时显示空编辑区（默认空），输入内容保存即创建。
 */
export default function PreferenceSettings() {
  const enabled = usePreferenceEnabled();
  const injectPrompt = usePreferenceInjectPrompt();
  // 偏好原文（磁盘真源）与编辑草稿。
  const [raw, setRaw] = useState("");
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let alive = true;
    void client
      .readPreference()
      .then((text) => {
        if (!alive) return;
        setRaw(text);
        setDraft(text);
        setLoading(false);
      })
      .catch((err) => {
        if (!alive) return;
        setLoading(false);
        toast("读取个人偏好失败", { kind: "error" });
        log.warn("读取个人偏好失败", {
          op: "readPreference",
          where: "pages/setting/PreferenceSettings.tsx",
          fields: errorFields(err),
        });
      });
    return () => {
      alive = false;
    };
  }, []);

  const dirty = draft !== raw;

  const save = async () => {
    if (saving || !dirty) return;
    setSaving(true);
    try {
      await client.writePreference(draft);
      setRaw(draft);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 1500);
      toast("偏好已保存", { kind: "success" });
    } catch (err) {
      log.warn("保存个人偏好失败", {
        op: "writePreference",
        where: "pages/setting/PreferenceSettings.tsx",
        fields: errorFields(err),
      });
      toast("保存偏好失败", { kind: "error" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <SettingsHeader
        title="我的偏好"
        subtitle="原始文本编辑，保存后对话即生效"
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
            <button
              type="button"
              className={styles.saveBtn}
              onClick={() => void save()}
              disabled={!dirty || saving}
            >
              {ICONS["save"]}
              {saved ? "已保存" : "保存"}
            </button>
          </div>
        }
      />
      <div className={styles.root}>
        {loading ? (
          <div className={styles.loading}>读取中…</div>
        ) : (
          <textarea
            className={styles.editor}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={
              "还没有偏好内容。每行写一条偏好，保存后会在之后的对话中生效，例如：\n用中文回复\n代码评审时关注可维护性"
            }
            spellCheck={false}
            aria-label="个人偏好原文（PREFERENCE.md）"
          />
        )}
      </div>
    </>
  );
}
