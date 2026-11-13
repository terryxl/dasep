import { useEffect, useRef, useState } from "react";
import type { ReflectSystemNode } from "@dasep-ai/common";
import { findView, loadRealCatalog, reflectSystems, viewIdOfRef, type RfActive } from "./data/reflect";
import ReflectSidebar from "./components/ReflectSidebar";
import ReflectMain from "./components/ReflectMain";
import { requestQuoteAsk, type QuoteAskPayload, consumeReflectLocate, useReflectLocateRequest, toast } from '@dasep-ai/component';

/** 收起状态表：展开第一级（业务系统），模块与叶子默认收起。 */
function defaultCollapsed(systems: readonly ReflectSystemNode[], expandAll: boolean): Record<string, boolean> {
  const c: Record<string, boolean> = {};
  for (const sys of systems) {
    c[sys.connectorId] = false;
    for (const mod of sys.modules) c[mod.moduleId] = expandAll ? false : true;
  }
  return c;
}

/**
 * 全域数映页面（右侧工作区，非弹窗）。
 *
 * 两栏：左侧是菜单组件（ReflectSidebar：头部卡片 / 搜索 / 业务系统 → 业务模块 → 表单 三级树），
 * 右侧是工作区组件（ReflectMain）。视觉与「知识库」页面保持一致。
 *
 * ★ 左树数据源就是 `dasep-common` 的 `ReflectSystemNode[]`（`data/reflect.ts` 原样转发
 * 云端 `business-tree` 端点的形状）—— 本页**不做任何投影**，接云端只改 `data/reflect.ts`。
 *
 * **「引用提问」的唯一交接点在本页**：左栏业务叶子上的 ⟲ 与右栏列表勾选后的批量动作
 * 都只上报一份载荷（`QuoteAskPayload`），由本页统一做「登记 → 跳转新建会话」——
 * 登记必须**早于**跳转，聊天页挂载时才取得到（见 `store/quoteAsk.ts`）。
 */
export default function Reflect({
  onOpenChat,
  currentChatSession = null,
}: {
  onOpenChat: (sessionId?: string) => void;
  /**
   * App 记着的当前聊天窗口（`null` = 当前就是「新建会话」窗口）。
   *
   * 「引用提问」的落点：**回这个窗口**，而不是永远新开一个 —— 否则用户先挂的历史消息引用
   * 留在原会话的草稿里，全域数映这条落在另一个窗口，看起来就是「两者不能并存」。
   * 从聊天里的「数据引用」图标跳过来的那一次，来源会话更精确（定位载荷里带着），
   * 在 `originSession` 里，优先于本 prop。
   */
  currentChatSession?: string | null;
}) {
  const [active, setActive] = useState<RfActive>({});
  const [search, setSearch] = useState("");
  /** 左树数据源：真实目录（P3）优先，后端空目录时回落 mock。 */
  const [systems, setSystems] = useState<readonly ReflectSystemNode[]>(() => reflectSystems());
  // 默认展开第一级（业务系统），模块与叶子默认收起
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => defaultCollapsed(reflectSystems(), false));

  /**
   * ★ 挂载时拉一次真实目录（`dasep-business/business/reflectCatalog`）：
   * 系统清单来自 `dasep_business_system`、表单来自**已提交契约**编译的 `ResourceSpec`。
   * 返回 false（没登记系统 / 没有 committed 契约 / RPC 失败）→ 保持 mock 目录不变，页面照旧可用。
   */
  useEffect(() => {
    let alive = true;
    void loadRealCatalog().then(() => {
      if (!alive) return;
      const next = reflectSystems();
      setSystems(next);
      // 目录换了：折叠表重建；旧选区若已不在新树里则清空（否则右侧停在空态）
      setCollapsed(defaultCollapsed(next, false));
      setActive((prev) => (prev.viewId !== undefined && findView(prev.viewId) === undefined ? {} : prev));
    });
    return () => {
      alive = false;
    };
  }, []);
  /**
   * 定位请求要展开的祖先（系统 / 模块）。搜索变化会把折叠表整体重置（见下），
   * 若定位恰好同时清了搜索，展开意图得跟着那次重置一起落地 —— 否则刚展开又被收回去。
   */
  const pendingExpandRef = useRef<{ systemId?: string; moduleId?: string } | null>(null);

  // 搜索时展开全部（让命中可见）；清空搜索后恢复默认。展开后仍可手动折叠。
  useEffect(() => {
    const expand = pendingExpandRef.current;
    pendingExpandRef.current = null;
    const next = defaultCollapsed(systems, search.trim() !== "");
    if (expand?.systemId !== undefined) next[expand.systemId] = false;
    if (expand?.moduleId !== undefined) next[expand.moduleId] = false;
    setCollapsed(next);
  }, [search, systems]);

  /**
   * ★ 聊天里点**外部引用卡**回到这里定位（交接见 `store/reflectLocate.ts`）。
   *
   * 载荷就是 `<quote data>` 的三段码 → `viewIdOfRef()` 反查树叶子（只在树里找
   * ⇒ 找得到就意味着有授权）。查不到 = 这条引用指向的表单不在授权范围内（或数据源头
   * 不在这套 mock 里），给一句明确提示，别把用户丢到一个空白页。
   *
   * 展开祖先与选中是两件事：选中只认 `viewId`（树不因选中而展开）。
   */
  const locate = useReflectLocateRequest();
  // 来源会话（聊天表格行跳过来时带上）：「引用提问」据此回原会话而不是新建。
  // 在 consume 前捕获 —— locate 是一次性载荷，消费就没了；捕获后随组件态存活，不受 60s TTL 限制。
  const [originSession, setOriginSession] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (locate === null) return;
    if (locate.sessionId !== undefined) setOriginSession(locate.sessionId);
    consumeReflectLocate();
    // `viewId` 直达（`#` 弹层的「数据引用」手里就是 LocatedView）；其余载荷走三段码反查。
    const viewId = locate.viewId ?? viewIdOfRef(locate);
    if (viewId === undefined) {
      toast("这条引用指向的表单不在你的授权范围内，无法定位", { kind: "error" });
      return;
    }
    const hit = findView(viewId);
    const expand = { systemId: hit?.system.connectorId, moduleId: hit?.module?.moduleId };
    pendingExpandRef.current = expand;
    setActive({ viewId });
    // 清掉搜索（否则左树是过滤视图，可能根本不含这张表）；已经是空的就不动，
    // 免得白跑一次「重置折叠表」。
    setSearch((prev) => (prev === "" ? prev : ""));
    // 搜索没变 ⇒ 上面那个 effect 不会重跑，展开在这里直接落地。
    setCollapsed((c) => ({
      ...c,
      ...(expand.systemId !== undefined ? { [expand.systemId]: false } : {}),
      ...(expand.moduleId !== undefined ? { [expand.moduleId]: false } : {}),
    }));
  }, [locate]);

  const onSelect = (a: RfActive) => setActive(a);

  /**
   * 引用提问：登记载荷 → 跳聊天窗口。
   *
   * 内容落在哪由载荷的 `kind` 决定（消费侧见 `pages/Chat.tsx`）：
   * `form` 进输入框、`records` 进输入框上方的引用条。**不自动发送**。
   *
   * 落到哪个会话（2026-10-18）：**回用户刚才那个聊天窗口**，两条来源按精度取——
   * - 从聊天里的「数据引用」图标跳过来的：来源会话在定位请求里（`originSession`，consume 前
   *   已捕获，不受 60s TTL 限制）；
   * - 自己从顶部导航 / 侧栏切过来的：用 App 记着的当前会话（`currentChatSession`）。
   *
   * 都不明确才新建会话窗口。不这么做的话，先挂的历史引用和全域数映这条会落在两个窗口里，
   * 用户看到的就是「引用不能并存」。
   */
  const onQuoteAsk = (payload: QuoteAskPayload) => {
    requestQuoteAsk(payload);
    onOpenChat(originSession ?? currentChatSession ?? undefined);
  };

  return (
    <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "row", maxWidth: "none", overflow: "hidden" }}>
      <ReflectSidebar
        systems={systems}
        active={active}
        onSelect={onSelect}
        search={search}
        onSearch={setSearch}
        collapsed={collapsed}
        onToggle={(id) => setCollapsed((c) => ({ ...c, [id]: !c[id] }))}
        onQuoteAsk={onQuoteAsk}
      />
      <ReflectMain active={active} onQuoteAsk={onQuoteAsk} />
    </div>
  );
}
