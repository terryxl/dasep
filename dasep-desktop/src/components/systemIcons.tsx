/**
 * 业务系统（三方产品线）图标 —— **展示层**的事，不属于任何契约。
 *
 * ## 为什么单独一个文件
 *
 * - `icons.tsx` 是**通用图标库**（`ICONS` 键 → ReactNode 的平表）；这里是**产品线专题**：
 *   七个图标（六个产品线 + 一个默认）以及 `systemCode → 图标` 的取用入口 `systemIcon()`。
 * - 它必须能被 `chat/HashMenu` **直接引** —— 那里不能碰 `data/reflect.ts`，
 *   否则会把 mock openapi + 契约编译器 + fixture 拖进聊天主包（见该文件头「包体」一条）。
 *   所以产品线图标映射从 `data/reflect.ts` 搬到了这里（它本来就写着「展示层的事」）。
 * - **归类逻辑**（`systemCode` → 图标键：别名表 + 关键词回落 + 默认）在 `systemIcons.model.ts`：
 *   纯逻辑拆出去才跑得了单测（`.tsx` 含 JSX，`node --test` 不转）。
 *
 * ## ⚠️ 这些是**中性业务意象 + 品牌色**，不是厂商 logo
 *
 * 查过了：simple-icons（v15 与 v9）与 Iconify `logos:` 品牌集**都没有**飞书 / 钉钉 / 企业微信 /
 * 用友 / 金蝶的官方 logo（只有 `wechat` / `sap` / `huawei` 这类在册），而商标也不该由我们照着复刻。
 * 加之这些位置只有 **15~16px**——多色、细折角的官方 logo 缩到这个尺寸只会糊成一小块色斑。
 *
 * ⇒ 本文件的口径：**统一的单色描边业务意象**（账本 / 表格 / 审批 / 气泡 / 流程…）+ **产品线品牌色**。
 * **靠颜色区分产品线**（小尺寸下颜色比形状好认），形状只表达"这是个什么类别的系统"。
 * 认不出的产品线一律回落 `system`（立方体、**不着色**）—— 页面上不会出现"缺图标"的洞。
 *
 * 真要上官方 logo 的正确做法是**走资源位**：把官方素材放进 `public/`，在这张表里指过去即可
 * （那时建议顺带把图标显示尺寸放大，否则 logo 认不出来）—— 而不是照着手画：既不准，也不合规。
 *
 * @module components/systemIcons
 */

import type { ReactNode } from 'react'
import { Svg } from "dasep-component"
// 归类是纯逻辑（可单测），拆在 `.model.ts`：见该文件头
import { BRAND_COLOR, systemIconKey, type SystemIconKey } from './systemIcons.model'

/* ── 矢量图形 ─────────────────────────────────────────────────────────────── */

/** 用友（ERP / 财务）：账簿 + 分录行。 */
export function IconYonyou() {
  return (
    <Svg sw={1.8}>
      <path d="M7.4 3.5h9.1a2.5 2.5 0 0 1 2.5 2.5v12a2.5 2.5 0 0 1-2.5 2.5H7.4z" />
      <path d="M7.4 3.5a2.2 2.2 0 0 0-2.2 2.2v12.6a2.2 2.2 0 0 0 2.2 2.2" />
      <path d="M10.2 8.5h6M10.2 12h6M10.2 15.5h3.8" />
    </Svg>
  )
}

/** 金蝶：双翼 + 身（"蝶"）。 */
export function IconKingdee() {
  return (
    <Svg sw={1.8}>
      <path d="M12 8.6v9.4" />
      <path d="M12 9.4C10.6 6 7.4 4.6 4.9 6.3 3 7.6 3.7 10.6 6.5 11.9c1.8.8 4 .4 5.5-.6" />
      <path d="M12 9.4c1.4-3.4 4.6-4.8 7.1-3.1 1.9 1.3 1.2 4.3-1.6 5.6-1.8.8-4 .4-5.5-.6" />
      <circle cx="12" cy="19.4" r="1.3" />
    </Svg>
  )
}

/** 飞书：表格网格（对应"云文档 / 多维表格" —— 协作套件里最"数据"的那一面）。 */
export function IconFeishu() {
  return (
    <Svg sw={1.8}>
      <rect x="3.6" y="4.6" width="16.8" height="14.8" rx="2.4" />
      <path d="M3.6 9.8h16.8M3.6 14.4h16.8M11.8 4.6v14.8" />
    </Svg>
  )
}

/** 钉钉：闪电 + 风线（"飞"）。 */
export function IconDingtalk() {
  return (
    <Svg sw={1.8}>
      <path d="M14.4 2.5 6.6 12.9h4.3l-1.3 8.6 8.2-11h-4.6z" />
      <path d="M3 10.4h2.6M2.4 14.4h1.8" />
    </Svg>
  )
}

/** 企业微信：两个错落的对话气泡（一前一后 = "企业沟通"）。 */
export function IconWecom() {
  return (
    <Svg sw={1.8}>
      <path d="M11.9 3.6H8.4a3.1 3.1 0 0 0-3.1 3.1v1a3.1 3.1 0 0 0 3.1 3.1h.4l2.3 1.6v-1.6h.8a3.1 3.1 0 0 0 3.1-3.1v-1a3.1 3.1 0 0 0-3.1-3.1z" />
      <path d="M15.6 12.4h-3.5a3.1 3.1 0 0 0-3.1 3.1v1a3.1 3.1 0 0 0 3.1 3.1h.4l2.3 1.6v-1.6h.8a3.1 3.1 0 0 0 3.1-3.1v-1a3.1 3.1 0 0 0-3.1-3.1z" />
    </Svg>
  )
}

/** OA / 协同办公：流程节点（两段 + 折线）。 */
export function IconOa() {
  return (
    <Svg sw={1.8}>
      <rect x="3" y="3.6" width="6.6" height="5.2" rx="1.6" />
      <rect x="14.4" y="15.2" width="6.6" height="5.2" rx="1.6" />
      <path d="M6.3 8.8v6.4a2.6 2.6 0 0 0 2.6 2.6h5.5" />
    </Svg>
  )
}

/** 默认（识不出的产品线）：立方体 —— 最中性的「一个业务系统」。 */
export function IconSystemGeneric() {
  return (
    <Svg sw={1.8}>
      <path d="M3.6 7.5 12 3.3l8.4 4.2-8.4 4.2z" />
      <path d="M3.6 7.5v9l8.4 4.2 8.4-4.2v-9" />
      <path d="M12 11.7v9" />
    </Svg>
  )
}

/* ── 归类与取用 ───────────────────────────────────────────────────────────── */

/** 图标表 —— 与 `SystemIconKey` 一一对应（漏一个 TS 就报错）。 */
export const SYSTEM_ICONS: Readonly<Record<SystemIconKey, ReactNode>> = {
  yonyou: <IconYonyou />,
  kingdee: <IconKingdee />,
  feishu: <IconFeishu />,
  dingtalk: <IconDingtalk />,
  wecom: <IconWecom />,
  oa: <IconOa />,
  system: <IconSystemGeneric />,
}

/**
 * `systemCode` → 图标节点。
 *
 * ★ **着色在这里**：认得出的产品线套自己的品牌色（`var(--brand-*)`），认不出的回落默认图标
 * 且**不着色**（沿用宿主的 `currentColor`）—— 它代表"不认识的系统"，不该有品牌身份。
 * 品牌色写在内联 `style` 上（优先级高于宿主的 `.rowIcon` 之类），深浅主题各一套，见 `variables.scss`。
 */
export function systemIcon(systemCode: string): ReactNode {
  const key = systemIconKey(systemCode)
  const color = BRAND_COLOR[key]
  const icon = SYSTEM_ICONS[key]
  return color === undefined ? icon : <span style={{ color }}>{icon}</span>
}
