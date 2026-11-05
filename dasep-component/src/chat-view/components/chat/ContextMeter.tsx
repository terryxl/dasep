/**
 * 输入框工具条的「上下文用量」小圆环（2026-11-05；同日 v2 改 hover 提示）。
 *
 * 数据口径参考 vendor deepseek-harness 的同款实现
 * （ui-conversation/src/client/skeleton/ContextMeter.tsx + context-occupancy.ts）：
 * - 触发器 = 14px SVG 圆环（strokeDasharray 按百分比画弧）+ 百分比文字；
 * - **鼠标放上去**显示单行提示条：`36.4% · 109.2K / 300.0K 上下文已使用`
 *   （2026-11-05 用户口径：不要点击弹出层，hover 即看）；
 * - **任一数据未知就整体不渲染**（vendor 同款行为）——避免出现无意义的空圈。
 *
 * 数据源（dasep 侧）：
 * - `usedTokens`：会话事件流最后一条 assistant/message 的 `usage.inputTokens +
 *   cacheReadTokens`（useChatSession#contextTokens；缓存命中部分供应商单列，必须并入）；
 * - `contextWindow`：当前选中模型档案里随模型一起保存的 `contextWindow`
 *   （useModelCatalog → modelContextWindows，从 `llm-pi-ai.providers` 的生效配置取）。
 */

import { useModelCatalog } from "../../hooks/useModelCatalog";
import home from "../../styles/home.module.scss";

/** 圆环几何：14px viewBox，2px 描边（vendor 同款）。 */
const RADIUS = 5.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/** token 数格式化（提示条用）：恒一位小数 + 大写 K / M，如 109.2K、300.0K。 */
function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

export default function ContextMeter({ usedTokens }: { usedTokens: number | null }) {
  // 目录只在「有用量可显示」时才拉（useModelCatalog 内部 60s 模块级缓存，与 ModelPicker 共享）。
  const { contextWindow } = useModelCatalog(usedTokens !== null);

  const available =
    usedTokens !== null && contextWindow !== null && contextWindow > 0 && usedTokens >= 0;
  if (!available) return null;

  const used = usedTokens ?? 0;
  const window0 = contextWindow ?? 0;
  // 提示条带一位小数（36.4%）；圆环弧长取整即可。
  const percentExact = Math.min(100, (used / window0) * 100);
  const percentText = percentExact.toFixed(1).replace(/\.0$/, "") + "%";
  const percentRing = Math.round(percentExact);
  // 占比弧色：接近写满给警示色，让「快满了」一眼可见。
  const barColor =
    percentRing >= 90 ? home.ctxFillHot : percentRing >= 70 ? home.ctxFillWarm : home.ctxFill;

  return (
    <span className={home.ctxRoot} role="status" aria-label={`上下文已用 ${percentText}`}>
      <span className={home.ctxTrigger} title="">
        <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden>
          <circle className={home.ctxTrack} cx="7" cy="7" r={RADIUS} />
          <circle
            className={barColor}
            cx="7"
            cy="7"
            r={RADIUS}
            strokeDasharray={`${(CIRCUMFERENCE * percentRing) / 100} ${CIRCUMFERENCE}`}
            transform="rotate(-90 7 7)"
          />
        </svg>
        {/* <span className={home.ctxReading}>{percentText}</span> */}
      </span>
      {/* hover 提示条：单行「36.4% · 109.2K / 300.0K 上下文已使用」，CSS :hover 显隐 */}
      <span className={home.ctxTip} role="tooltip" aria-hidden>
        {percentText} · {formatTokens(used)} / {formatTokens(window0)} 上下文已使用
      </span>
    </span>
  );
}
