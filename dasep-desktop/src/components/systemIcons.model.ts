/**
 * 产品线（`ConnectorDescriptor.systemCode`）→ 图标键 —— **纯逻辑，不碰 React**。
 *
 * 拆出来的唯一原因：`.tsx` 含 JSX，`node --test` 直接跑不了（type-stripping 不转 JSX）；
 * 而归类里"**必须带词边界**"这类规则最容易写错 ⇒ 得能单测（见 `tests/system-icons.test.ts`）。
 * 图形与取用入口在 `systemIcons.tsx`。命名与 `at-menu.model.ts` / `hash-menu.model.ts` 同一套分法。
 *
 * @module components/systemIcons.model
 */

/** 产品线图标键（`systemCode` 归类后的结果）。 */
export type SystemIconKey = 'yonyou' | 'kingdee' | 'feishu' | 'dingtalk' | 'wecom' | 'oa' | 'system'

/** 默认图标键 —— 认不出产品线时用它（页面上永远有图标）。 */
export const DEFAULT_SYSTEM_ICON: SystemIconKey = 'system'

/** 全部图标键（顺序 = `SYSTEM_ICONS` 表的顺序，供遍历 / 断言用）。 */
export const SYSTEM_ICON_KEYS: readonly SystemIconKey[] = [
  'yonyou',
  'kingdee',
  'feishu',
  'dingtalk',
  'wecom',
  'oa',
  'system',
]

/**
 * 产品线品牌色 —— 值是 **CSS 变量名**（深浅两套定义见 `styles/variables.scss`）。
 *
 * ★ 品牌色是这批图标「一眼区分产品线」的**主要手段**（15px 下形状认不出细节，颜色认得出）。
 * `undefined` = 不着色、沿用宿主的 `currentColor` —— 默认图标就属于这种（它代表"不认识的系统"，
 * 不该有品牌身份）。
 */
export const BRAND_COLOR: Readonly<Record<SystemIconKey, string | undefined>> = {
  yonyou: 'var(--brand-yonyou)',
  kingdee: 'var(--brand-kingdee)',
  feishu: 'var(--brand-feishu)',
  dingtalk: 'var(--brand-dingtalk)',
  wecom: 'var(--brand-wecom)',
  oa: 'var(--brand-oa)',
  system: undefined,
}

/** 精确 `systemCode`（含常见别名）→ 图标键。 */
const BY_CODE: Readonly<Record<string, SystemIconKey>> = {
  // 用友系
  yonyou: 'yonyou',
  yonbip: 'yonyou',
  u8: 'yonyou',
  u9: 'yonyou',
  // 金蝶系
  kingdee: 'kingdee',
  k3: 'kingdee',
  k3cloud: 'kingdee',
  cosmic: 'kingdee',
  // 协同 / IM
  feishu: 'feishu',
  lark: 'feishu',
  dingtalk: 'dingtalk',
  dingding: 'dingtalk',
  wecom: 'wecom',
  wxwork: 'wecom',
  // OA
  oa: 'oa',
  weaver: 'oa',
  seeyon: 'oa',
  landray: 'oa',
}

/**
 * 带修饰的 `systemCode`（`yonyou-cloud` / `kingdee_k3` / `feishu-prod`）按厂商关键词兜一层。
 *
 * ⚠️ **必须带词边界**：裸 `/oa/` 会把 `load` / `boat` / `roadmap` 这类无关 code 判成 OA。
 * 顺序有意义（先命中先算）—— 用友/金蝶放前面，避免 `yonyou-oa` 被 OA 抢走。
 */
const BY_KEYWORD: readonly (readonly [RegExp, SystemIconKey])[] = [
  [/(^|[-_])u8|(^|[-_])u9|yonyou|yonbip/, 'yonyou'],
  [/(^|[-_])k3|kingdee|cosmic/, 'kingdee'],
  [/feishu|lark/, 'feishu'],
  [/dingtalk|dingding/, 'dingtalk'],
  [/wecom|wxwork|wechat/, 'wecom'],
  [/(^|[-_])oa([-_]|$)|weaver|seeyon|landray/, 'oa'],
]

/** `systemCode` → 图标键（精确 → 关键词 → **默认**，三级回落；空串也走默认）。 */
export function systemIconKey(systemCode: string): SystemIconKey {
  const code = systemCode.trim().toLowerCase()
  return BY_CODE[code] ?? BY_KEYWORD.find(([re]) => re.test(code))?.[1] ?? DEFAULT_SYSTEM_ICON
}
