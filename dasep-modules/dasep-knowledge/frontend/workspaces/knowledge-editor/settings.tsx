/**
 * 资料库模块设置页（插件化）。
 * 由 dasep-knowledge/frontend/index.ts 经 registerSetting 贡献，插入壳设置弹窗，
 * 并保证「管理中心 / 关于」仍固定在设置菜单最底部。
 *
 * 页面内容完全参考壳设置页各页（SettingsHeader / wm-head）：标题区作为根元素，
 * 横线 `1px solid var(--line-soft)` 沿 `border-bottom` 贯穿右侧主内容区全宽，
 * 左/右内边距 22px、上下 14px/12px 与「我的提示词」等页一致。
 */
export default function KnowledgeSettings() {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "14px 22px 12px",
        borderBottom: "1px solid var(--line-soft)",
      }}
    >
      <div>
        <div style={{ fontSize: 14, fontWeight: 700, color: "var(--text)" }}>我的资料库</div>
        <div style={{ fontSize: 12, color: "var(--text-3)", marginTop: 1 }}>
          我的资料库 · 索引、检索引用与数据范围
        </div>
      </div>
    </div>
  );
}
