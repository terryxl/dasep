/** 市场图标（24 视口描边）—— 插件图标，模块私有，不进 dasep-component 的公共 ICONS。 */
export const PLUGIN_ICONS: Record<string, React.ReactNode> = {
  puzzle: (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M9.5 3a2 2 0 0 1 2 2v1h1a2 2 0 0 1 2 2v1a2 2 0 0 1-2 2h-1v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4h1a2 2 0 0 0 0-4H3V7a2 2 0 0 1 2-2h4.5z" />
      <path d="M19 3h-3.5a2 2 0 0 0-2 2v1a2 2 0 0 0 2 2H19a2 2 0 0 1 2 2v3h-1a2 2 0 0 0 0 4h1v2a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2v-1" />
    </svg>
  ),
  plus: (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  ),
};
