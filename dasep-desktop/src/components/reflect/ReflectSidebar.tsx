import { ICONS } from "dasep-component"
// 产品线图标（`systemCode` → 矢量图标）在展示层：见该文件头「为什么单独一个文件」
import { systemIcon } from "../systemIcons";
import styles from "../../styles/library.module.scss";
import { useAutoScrollbar } from "../../hooks/useAutoScrollbar";
import type { QuoteAskPayload } from "../../store/quoteAsk";
import type { LocatedView, ReflectModuleNode, ReflectSystemNode, ReflectViewNode } from "dasep-common";
import { capabilityLabel, REFLECT_COUNTS, searchViews, type RfActive } from "../../../data/reflect";
import { businessOfViewId, viewOfBusiness } from "../../../data/permission-catalog"

/**
 * 叶子（表单）引用载荷：`form` 分支（只带表单名）+ **结构化定位**（`ref.data`）。
 *
 * - `businessId` 用**真实业务 id**（`businessOfViewId` 从 `viewId` 归一；无契约/查不到时兜底 viewId）；
 * - `data` 与权限目录同源（`viewOfBusiness` → connectorId / moduleId / entity）：无契约的表单
 *   （如资产卡片 `mcp:yonyou-fa-1`）也能带出 system / module / form —— 接云端时换成连接器目录查询；
 * - `ids` 缺省（`form` 分支没有选中行，主键在 `records` 分支才出现）。
 */
function leafQuotePayload(
  leaf: ReflectViewNode,
  sys: ReflectSystemNode,
  mod: ReflectModuleNode | undefined,
): QuoteAskPayload {
  const businessId = businessOfViewId(leaf.viewId) ?? leaf.viewId;
  const meta = viewOfBusiness(businessId);
  const data = {
    system: sys.connectorId,
    kind: "operation" as const,
    module: mod?.moduleId ?? meta?.moduleId ?? "",
    form: meta?.entity ?? businessId,
  };
  return {
    source: "reflect",
    kind: "form",
    ref: {
      systemId: sys.connectorId,
      ...(mod !== undefined ? { moduleId: mod.moduleId } : {}),
      businessId,
      data,
    },
    form: { title: leaf.title },
    // 引用抬头中间那段「三方系统名」（树节点自带，无需再查目录）
    extra: { systemName: sys.instanceName },
  };
}

interface FilteredSys {
  sys: ReflectSystemNode;
  /** 有模块时的模块列表（已按搜索过滤）；无模块系统为 null。 */
  mods: readonly ReflectModuleNode[] | null;
  /** 无模块系统时的直挂表单（已按搜索过滤）。 */
  bizs: readonly ReflectViewNode[] | null;
}

/**
 * 把「命中的表单」按系统 / 模块分回三级结构（左树要的是树，`searchViews` 给的是拍平行）。
 *
 * ★ **匹配规则不在这里** —— 一律交给 `data/reflect.ts#searchViews()`（= `dasep-common` 的
 * `searchViews`），与聊天输入框 `#` 检索**共用同一个方法**；本函数只负责**分组**，
 * 免得「左树搜得到、`#` 搜不到」这种口径分叉。
 *
 * ⚠️ 字段名一律用 **DTO 原名**（`instanceName` / `moduleId` / `title`）—— 页面不再有
 * `RfSystem` 那层「改名投影」（`id` / `name`），见 `data/reflect.ts` 文件头。
 */
function groupHits(systems: readonly ReflectSystemNode[], hits: readonly LocatedView[]): FilteredSys[] {
  const out: FilteredSys[] = [];
  for (const sys of systems) {
    // 命中项按系统归拢；树序不变（`searchViews` 保持树里的顺序）
    const own = hits.filter((h) => h.system.connectorId === sys.connectorId);
    if (own.length === 0) continue;
    if (sys.modules.length > 0) {
      const mods: ReflectModuleNode[] = [];
      for (const mod of sys.modules) {
        const views = own.filter((h) => h.module?.moduleId === mod.moduleId).map((h) => h.view);
        if (views.length > 0) mods.push({ moduleId: mod.moduleId, name: mod.name, views });
      }
      // 命中系统名时整棵都在；否则模块可能被过滤空 ⇒ 空模块不展示（与树的口径一致）
      if (mods.length === 0) continue;
      out.push({ sys, mods, bizs: null });
      continue;
    }
    out.push({ sys, mods: null, bizs: own.map((h) => h.view) });
  }
  return out;
}

/**
 * 全域数映 · 左菜单（独立组件，视觉与「资料库」左栏一致）。
 *
 * 结构：头部卡片 → 搜索 → 三级树：业务系统 → 业务模块 → 表单。
 * 默认展开第一级；仅「表单」这一叶子节点可点击（选中），系统 / 模块只提供展开箭头。
 *
 * ★ 吃的是 `dasep-common` 的 `ReflectSystemNode[]`（= 云端 `business-tree` 端点的形状），
 * **组件内不做任何字段改名** —— 上一版那层 `RfBusiness.name` 之类的投影已删除。
 *
 * 叶子上的 ⟲ 按钮是「引用提问」：**不选中、不切走本页视图**，只上报载荷
 * （见 `onQuoteAsk`），由 `Reflect` 页统一登记 + 跳转新建会话（`store/quoteAsk.ts`）。
 */
export default function ReflectSidebar({
  systems,
  active,
  onSelect,
  search,
  onSearch,
  collapsed,
  onToggle,
  onQuoteAsk,
}: {
  /** ★ 左树数据源（DTO 原样，通常来自 `data/reflect.ts#REFLECT_SYSTEMS`） */
  systems: readonly ReflectSystemNode[];
  active: RfActive;
  onSelect: (a: RfActive) => void;
  search: string;
  onSearch: (v: string) => void;
  collapsed: Record<string, boolean>;
  onToggle: (id: string) => void;
  /** 引用提问：把该表单交接给聊天页（只带表单名 + 结构化定位，不含数据行）。 */
  onQuoteAsk: (payload: QuoteAskPayload) => void;
}) {
  // ★ 匹配交给共用方法（`data/reflect.ts#searchViews`），本件只把结果分回三级结构
  const visible = groupHits(systems, searchViews(systems, search));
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

      {/* 三级树：业务系统 → 业务模块 → 表单 */}
      <div className={styles.lbTreeScroll} ref={sbRef}>
        <div className={styles.lbNav}>
        {visible.map(({ sys, mods, bizs }) => {
          const col = collapsed[sys.connectorId] ?? false;
          return (
            <div key={sys.connectorId} className={styles.lbGroup}>
              <div
                className={[styles.lbGroupRow, col ? styles.lbGroupCol : ""].filter(Boolean).join(" ")}
                style={{ cursor: "pointer" }}
                onClick={() => onToggle(sys.connectorId)}
              >
                <div className={styles.lbGroupToggle}>
                  <span className={styles.lbNavIc}>{systemIcon(sys.systemCode)}</span>
                  <span className={styles.lbNavText} title={sys.instanceName}>
                    {sys.instanceName}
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
                        const modCol = collapsed[mod.moduleId] ?? false;
                        return (
                          <div key={mod.moduleId}>
                            <div
                              className={[styles.lbSpaceRow, modCol ? styles.lbSpaceCol : ""]
                                .filter(Boolean)
                                .join(" ")}
                              style={{ cursor: "pointer" }}
                              onClick={() => onToggle(mod.moduleId)}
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
                                {mod.views.map((leaf) => {
                                  const leafOn = active.viewId === leaf.viewId;
                                  return (
                                    <div
                                      key={leaf.viewId}
                                      className={[styles.lbSpaceFile, leafOn ? styles.lbSpaceOn : ""]
                                        .filter(Boolean)
                                        .join(" ")}
                                      style={{ cursor: "pointer" }}
                                      onClick={() => onSelect({ viewId: leaf.viewId })}
                                    >
                                      <span className={styles.lbSpaceFileIc}>{ICONS["filetext"]}</span>
                                      <span className={styles.lbSpaceFileName} title={`${leaf.title}｜可用能力：${leaf.capabilities.map(capabilityLabel).join(' / ')}`}>
                                        {leaf.title}
                                      </span>
                                      <button
                                        type="button"
                                        className={styles.lbDots}
                                        title="引用提问（新建会话）"
                                        aria-label="引用提问（新建会话）"
                                        onClick={(e) => {
                                          // 只交接，不改选区（叶子本身的 onClick 负责选中）
                                          e.stopPropagation();
                                          onQuoteAsk(leafQuotePayload(leaf, sys, mod));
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
                    : (bizs ?? []).map((leaf) => {
                        const leafOn = active.viewId === leaf.viewId;
                        return (
                          <div
                            key={leaf.viewId}
                            className={[styles.lbSpaceFile, leafOn ? styles.lbSpaceOn : ""]
                              .filter(Boolean)
                              .join(" ")}
                            style={{ cursor: "pointer" }}
                            onClick={() => onSelect({ viewId: leaf.viewId })}
                          >
                            <span className={styles.lbSpaceFileIc}>{ICONS["filetext"]}</span>
                            <span
                              className={styles.lbSpaceFileName}
                              title={`${leaf.title}｜可用能力：${leaf.capabilities.map(capabilityLabel).join(' / ')}`}
                            >
                              {leaf.title}
                            </span>
                            <button
                              type="button"
                              className={styles.lbDots}
                              title="引用提问（新建会话）"
                              aria-label="引用提问（新建会话）"
                              onClick={(e) => {
                                // 无模块系统：ref 里就没有 moduleId（leafQuotePayload 已处理）
                                e.stopPropagation();
                                onQuoteAsk(leafQuotePayload(leaf, sys, undefined));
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
        {visible.length === 0 && <div className={styles.lbEmpty}>没有匹配的业务系统</div>}
        </div>
      </div>
    </aside>
  );
}
