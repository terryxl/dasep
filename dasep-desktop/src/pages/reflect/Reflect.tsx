import { useEffect, useRef, useState } from "react";
import shell from "../../styles/layout.module.scss";
import styles from "../../styles/library.module.scss";
import { findView, REFLECT_SYSTEMS, viewIdOfRef, type RfActive } from "../../../data/reflect";
import ReflectSidebar from "../../components/reflect/ReflectSidebar";
import ReflectMain from "../../components/reflect/ReflectMain";
import { requestQuoteAsk, type QuoteAskPayload } from "../../store/quoteAsk";
import { consumeReflectLocate, useReflectLocateRequest } from "../../store/reflectLocate";
import { toast } from "../../store/toastStore";

/** 收起状态表：展开第一级（业务系统），模块与叶子默认收起。 */
function defaultCollapsed(expandAll: boolean): Record<string, boolean> {
  const c: Record<string, boolean> = {};
  for (const sys of REFLECT_SYSTEMS) {
    c[sys.connectorId] = false;
    for (const mod of sys.modules) c[mod.moduleId] = expandAll ? false : true;
  }
  return c;
}

/**
 * 全域数映页面（右侧工作区，非弹窗）。
 *
 * 两栏：左侧是菜单组件（ReflectSidebar：头部卡片 / 搜索 / 业务系统 → 业务模块 → 表单 三级树），
 * 右侧是工作区组件（ReflectMain）。视觉与「资料库」页面保持一致。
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
}: {
  onOpenChat: (sessionId?: string) => void;
}) {
  const [active, setActive] = useState<RfActive>({});
  const [search, setSearch] = useState("");
  // 默认展开第一级（业务系统），模块与叶子默认收起
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => defaultCollapsed(false));
  /**
   * 定位请求要展开的祖先（系统 / 模块）。搜索变化会把折叠表整体重置（见下），
   * 若定位恰好同时清了搜索，展开意图得跟着那次重置一起落地 —— 否则刚展开又被收回去。
   */
  const pendingExpandRef = useRef<{ systemId?: string; moduleId?: string } | null>(null);

  // 搜索时展开全部（让命中可见）；清空搜索后恢复默认。展开后仍可手动折叠。
  useEffect(() => {
    const expand = pendingExpandRef.current;
    pendingExpandRef.current = null;
    const next = defaultCollapsed(search.trim() !== "");
    if (expand?.systemId !== undefined) next[expand.systemId] = false;
    if (expand?.moduleId !== undefined) next[expand.moduleId] = false;
    setCollapsed(next);
  }, [search]);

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
  useEffect(() => {
    if (locate === null) return;
    consumeReflectLocate();
    const viewId = viewIdOfRef(locate);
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
   * 引用提问：登记载荷 → 跳**新建会话窗口**（无参跳转 = App 把 session 置 null）。
   *
   * 内容落在哪由载荷的 `kind` 决定（消费侧见 `pages/Chat.tsx`）：
   * `form` 进输入框、`records` 进输入框上方的引用条。**不自动发送**。
   */
  const onQuoteAsk = (payload: QuoteAskPayload) => {
    requestQuoteAsk(payload);
    onOpenChat();
  };

  return (
    <div className={`${shell.page} ${styles.library}`}>
      <ReflectSidebar
        systems={REFLECT_SYSTEMS}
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
