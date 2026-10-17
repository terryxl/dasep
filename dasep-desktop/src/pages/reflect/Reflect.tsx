import { useEffect, useState } from "react";
import shell from "../../styles/layout.module.scss";
import styles from "../../styles/library.module.scss";
import { REFLECT_SYSTEMS, type RfActive } from "../../../data/reflect";
import ReflectSidebar from "../../components/reflect/ReflectSidebar";
import ReflectMain from "../../components/reflect/ReflectMain";
import { requestQuoteAsk, type QuoteAskPayload } from "../../store/quoteAsk";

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

  // 搜索时展开全部（让命中可见）；清空搜索后恢复默认。展开后仍可手动折叠。
  useEffect(() => {
    setCollapsed(defaultCollapsed(search.trim() !== ""));
  }, [search]);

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
