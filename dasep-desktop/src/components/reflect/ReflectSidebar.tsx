import { ICONS } from "../icons";
import styles from "../../styles/library.module.scss";
import { useAutoScrollbar } from "../../hooks/useAutoScrollbar";
import type { QuoteAskPayload } from "../../store/quoteAsk";
import {
  REFLECT_COUNTS,
  REFLECT_SYSTEMS,
  type RfActive,
  type RfBusiness,
  type RfModule,
  type RfSystem,
} from "../../../data/reflect";

interface FilteredSys {
  sys: RfSystem;
  /** 有模块时的模块列表（已按搜索过滤）；无模块系统为 null。 */
  mods: RfModule[] | null;
  /** 无模块系统时的直挂业务（已按搜索过滤）。 */
  bizs: RfBusiness[] | null;
}

/** 按搜索词过滤系统树：命中系统名→整棵保留；命中模块名→保留该模块全部业务；否则按业务名过滤。 */
function filterSystems(kw: string): FilteredSys[] {
  if (!kw) {
    return REFLECT_SYSTEMS.map((sys) => ({ sys, mods: sys.modules ?? null, bizs: sys.businesses ?? null }));
  }
  const out: FilteredSys[] = [];
  for (const sys of REFLECT_SYSTEMS) {
    if (sys.name.toLowerCase().includes(kw)) {
      out.push({ sys, mods: sys.modules ?? null, bizs: sys.businesses ?? null });
      continue;
    }
    if (sys.modules) {
      const mods = sys.modules
        .map((m) =>
          m.name.toLowerCase().includes(kw)
            ? m
            : { ...m, businesses: m.businesses.filter((b) => b.name.toLowerCase().includes(kw)) },
        )
        .filter((m) => m.businesses.length > 0);
      if (mods.length > 0) out.push({ sys, mods, bizs: null });
      continue;
    }
    const bizs = (sys.businesses ?? []).filter((b) => b.name.toLowerCase().includes(kw));
    if (bizs.length > 0) out.push({ sys, mods: null, bizs });
  }
  return out;
}

/**
 * 全域数映 · 左菜单（独立组件，视觉与「资料库」左栏一致）。
 *
 * 结构：头部卡片 → 搜索 → 三级树：业务系统 → 业务模块 → 业务（表单）。
 * 默认展开第一级；仅「业务（表单）」这一叶子节点可点击（选中），系统 / 模块只提供展开箭头。
 *
 * 叶子上的 ⟲ 是「引用提问」：**不选中、不切走本页视图**，只上报载荷（见 `onQuoteAsk`），
 * 由 `Reflect` 页统一登记 + 跳到新建会话（`store/quoteAsk.ts`）。
 */
export default function ReflectSidebar({
  active,
  onSelect,
  search,
  onSearch,
  collapsed,
  onToggle,
  onQuoteAsk,
}: {
  active: RfActive;
  onSelect: (a: RfActive) => void;
  search: string;
  onSearch: (v: string) => void;
  collapsed: Record<string, boolean>;
  onToggle: (id: string) => void;
  /** 引用提问：把该业务（表单）交接给新建会话（只带表单名，不含数据）。 */
  onQuoteAsk: (payload: QuoteAskPayload) => void;
}) {
  const kw = search.trim().toLowerCase();
  const systems = filterSystems(kw);
  const sbRef = useAutoScrollbar<HTMLDivElement>();

  return (
    <aside className={`${styles.lbSide} ${styles.lbSideFix}`}>
      <div className={styles.lbSideTop}>
        {/* 头部卡片 */}
        <div className={styles.lbHero}>
          <span className={styles.lbHeroIc}>{ICONS["book"]}</span>
          <span className={styles.lbHeroMain}>
            <span className={styles.lbHeroTitle}>全域数映</span>
            <span className={styles.lbHeroSub}>
              {REFLECT_COUNTS.systems} 个系统 · {REFLECT_COUNTS.businesses} 个业务
            </span>
          </span>
        </div>

        {/* 搜索 */}
        <label className={styles.lbSearch}>
          {ICONS["search"]}
          <input
            value={search}
            placeholder="搜索业务系统 / 业务"
            onChange={(e) => onSearch(e.target.value)}
          />
          {search !== "" && (
            <button
              type="button"
              className={styles.lbSearchClear}
              aria-label="清空"
              onClick={() => onSearch("")}
            >
              {ICONS["x"]}
            </button>
          )}
        </label>
      </div>

      {/* 三级树：业务系统 → 业务模块 → 业务（表单） */}
      <div className={styles.lbTreeScroll} ref={sbRef}>
        <div className={styles.lbNav}>
        {systems.map(({ sys, mods, bizs }) => {
          const col = collapsed[sys.id] ?? false;
          return (
            <div key={sys.id} className={styles.lbGroup}>
              <div
                className={[styles.lbGroupRow, col ? styles.lbGroupCol : ""].filter(Boolean).join(" ")}
                style={{ cursor: "pointer" }}
                onClick={() => onToggle(sys.id)}
              >
                <div className={styles.lbGroupToggle}>
                  <span className={styles.lbNavIc}>{ICONS[sys.icon]}</span>
                  <span className={styles.lbNavText} title={sys.name}>
                    {sys.name}
                  </span>
                </div>
                <span className={styles.lbGroupCaretBtn} aria-hidden="true">
                  <span className={styles.lbGroupCaret}>{ICONS["down"]}</span>
                </span>
              </div>

              {!col && (
                <div className={styles.lbGroupBody}>
                  {mods
                    ? mods.map((mod) => {
                        const modCol = collapsed[mod.id] ?? false;
                        return (
                          <div key={mod.id}>
                            <div
                              className={[styles.lbSpaceRow, modCol ? styles.lbSpaceCol : ""]
                                .filter(Boolean)
                                .join(" ")}
                              style={{ cursor: "pointer" }}
                              onClick={() => onToggle(mod.id)}
                            >
                              <div className={styles.lbSpaceSel}>
                                <span className={styles.lbSpaceIc}>{ICONS["layers"]}</span>
                                <span className={styles.lbSpaceName} title={mod.name}>
                                  {mod.name}
                                </span>
                              </div>
                              <span className={styles.lbSpaceCaretBtn} aria-hidden="true">
                                <span className={styles.lbSpaceCaret}>{ICONS["down"]}</span>
                              </span>
                            </div>
                            {!modCol && (
                              <div className={styles.lbSpaceBody}>
                                {mod.businesses.map((b) => {
                                  const bizOn = active.businessId === b.id;
                                  return (
                                    <div
                                      key={b.id}
                                      className={[styles.lbSpaceFile, bizOn ? styles.lbSpaceOn : ""]
                                        .filter(Boolean)
                                        .join(" ")}
                                      style={{ cursor: "pointer" }}
                                      onClick={() =>
                                        onSelect({ systemId: sys.id, moduleId: mod.id, businessId: b.id })
                                      }
                                    >
                                      <span className={styles.lbSpaceFileIc}>{ICONS["filetext"]}</span>
                                      <span className={styles.lbSpaceFileName} title={b.name}>
                                        {b.name}
                                      </span>
                                      <button
                                        type="button"
                                        className={styles.lbDots}
                                        title="引用提问"
                                        aria-label="引用提问"
                                        onClick={(e) => {
                                          // 只交接，不改选区（叶子本身的 onClick 负责选中）
                                          e.stopPropagation();
                                          onQuoteAsk({
                                            source: "reflect",
                                            kind: "form",
                                            ref: { systemId: sys.id, moduleId: mod.id, businessId: b.id },
                                            form: { title: b.name },
                                          });
                                        }}
                                      >
                                        {ICONS["reply"]}
                                      </button>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })
                    : (bizs ?? []).map((b) => {
                        const bizOn = active.businessId === b.id;
                        return (
                          <div
                            key={b.id}
                            className={[styles.lbSpaceFile, bizOn ? styles.lbSpaceOn : ""]
                              .filter(Boolean)
                              .join(" ")}
                            style={{ cursor: "pointer" }}
                            onClick={() => onSelect({ systemId: sys.id, businessId: b.id })}
                          >
                            <span className={styles.lbSpaceFileIc}>{ICONS["filetext"]}</span>
                            <span className={styles.lbSpaceFileName} title={b.name}>
                              {b.name}
                            </span>
                            <button
                              type="button"
                              className={styles.lbDots}
                              title="引用提问"
                              aria-label="引用提问"
                              onClick={(e) => {
                                // 无模块系统：ref 里就没有 moduleId
                                e.stopPropagation();
                                onQuoteAsk({
                                  source: "reflect",
                                  kind: "form",
                                  ref: { systemId: sys.id, businessId: b.id },
                                  form: { title: b.name },
                                });
                              }}
                            >
                              {ICONS["reply"]}
                            </button>
                          </div>
                        );
                      })}
                </div>
              )}
            </div>
          );
        })}
        {systems.length === 0 && <div className={styles.lbEmpty}>没有匹配的业务系统</div>}
        </div>
      </div>
    </aside>
  );
}
