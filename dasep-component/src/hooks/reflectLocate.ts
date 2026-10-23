/**
 * reflectLocate —— 「聊天气泡上的外部引用 → 回到全域数映并定位」的跨页交接通道。
 *
 * ## 为什么需要一条通道
 *
 * 外部引用（全域数映「引用提问」带过来的选中行）在聊天里没有可跳转的「原消息」
 * （`<quote from="external">` 只带 `data` 里的结构化定位：系统 / 模块 / 表单 / 主键 ids）。
 * 所以「点引用卡回到数据源头」只能**换页 + 在目标页重放一次选中态** —— 换页由 App 负责
 * （`onOpenReflect`），选中态由本通道交接（与 `store/quoteAsk.ts` 同一套理由与写法：
 * 一次性、必须先登记再跳转、不进 URL、不持久化）。
 *
 * ## 载荷
 *
 * 直接就是 `<quote data>` 里的三段码，不做二次封装：
 *
 * ```json
 * { "system": "yonyou-prod", "module": "yonyou-gl", "form": "voucher" }
 * ```
 *
 * ★ **只定位到表单页，不做行级选中**（用户 2026-10-17 明确：回到列表就行）。
 * `ids` 不参与交接 —— 就算引用时勾了行，回到列表也是看整张表，不预选、不筛选。
 *
 * 定位到哪一张表由接收侧（`pages/reflect/Reflect.tsx`）解析：`system/module/form` →
 * 树叶子 `viewId`（见 `data/reflect.ts#viewIdOfRef`）。
 *
 * @module store/reflectLocate
 */

import { useSyncExternalStore } from "react";
// 带 `.ts` 后缀：与 quoteAsk / gateConfigStore 同款，可被 node 直接冒烟
import { getDefaultLogger } from "@dasep-ai/common"

const log = getDefaultLogger("dasep-ui.reflect-locate");

/** 请求存活时长：超过就没收 —— 避免「很久以后切过去突然跳到一个莫名其妙的表单」。 */
const TTL_MS = 60_000;

/** 一次定位请求（= `<quote data>` 的三段码；不含主键 —— 回列表不预选行）。 */
export interface ReflectLocateRequest {
  /** 业务系统 = `connectorId`（如 `'yonyou-prod'`）。 */
  readonly system?: string;
  /** 业务模块 = `moduleId`（无模块层系统缺省）。 */
  readonly module?: string;
  /** 表单 = `entity ?? businessId`（如 `'voucher'`）。 */
  readonly form?: string;
  /** 业务 id（有的引用载荷带它，带了就多一道校验）。 */
  readonly businessId?: string;
  /**
   * 树叶子 `viewId` 直达（`#` 弹层跳转用）：调用方手里就是 `LocatedView`，不必反推
   * `system/module/form` 三段码再让接收侧反查一遍。带它就优先用它。
   */
  readonly viewId?: string;
  /**
   * 来源会话（2026-10-18）：从聊天表格行跳过来时带上 —— 全域数映里「引用提问」
   * 据此**回到原会话**而不是新建（`Reflect.tsx` 的 `onQuoteAsk` 消费）。
   * 普通侧栏进来的定位没有此字段 → 保持「新建会话」的老行为。
   */
  readonly sessionId?: string;
}

interface Pending {
  readonly request: ReflectLocateRequest;
  readonly at: number;
}

let pending: Pending | null = null;
let revision = 0;
const listeners = new Set<() => void>();

function emit(): void {
  revision += 1;
  listeners.forEach((l) => l());
}

/** 惰性过期：读到超时的请求就作废。 */
function live(): Pending | null {
  if (pending === null) return null;
  if (Date.now() - pending.at > TTL_MS) {
    pending = null;
    return null;
  }
  return pending;
}

/**
 * 从引用卡的 `data`（`<quote data>` 解出来的自由对象）**安全**提取定位字段。
 *
 * 解出来的是 `Record<string, unknown>`（老消息 / 手工写的标签都可能缺字段、类型还不一定对），
 * 所以这里逐字段判型 —— 拿不到任何有用字段时返回 `null`（调用方据此决定卡片可不可点）。
 */
export function locateRequestOf(data: Readonly<Record<string, unknown>> | null | undefined): ReflectLocateRequest | null {
  if (data === null || data === undefined) return null;
  const str = (key: string): string | undefined => {
    const v = data[key];
    return typeof v === "string" && v !== "" ? v : undefined;
  };
  const system = str("system");
  const module = str("module");
  const form = str("form");
  const businessId = str("businessId");
  const sessionId = str("sessionId");
  const viewId = str("viewId");
  // 至少要有一个能定位的键（system 单独存在也可能定位到系统；form 单独存在可全树找）
  if (system === undefined && form === undefined && businessId === undefined && viewId === undefined) return null;
  return {
    ...(system !== undefined ? { system } : {}),
    ...(module !== undefined ? { module } : {}),
    ...(form !== undefined ? { form } : {}),
    ...(businessId !== undefined ? { businessId } : {}),
    ...(viewId !== undefined ? { viewId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  };
}

/**
 * 登记一次「回到全域数映」的定位请求。
 *
 * 只管登记 —— 切页由 App 的 `onOpenReflect()` 负责（与 quoteAsk / taskRerun 的分工一致）。
 * 后登记的覆盖先登记的：这是「用户此刻的意图」，不排队。
 */
export function requestReflectLocate(request: ReflectLocateRequest): void {
  pending = { request, at: Date.now() };
  log.info("登记回到全域数映定位", {
    op: "reflect-locate.request",
    where: "store/reflectLocate.ts#requestReflectLocate",
    fields: {
      system: request.system ?? "",
      module: request.module ?? "",
      form: request.form ?? "",
    },
  });
  emit();
}

/** 取走并清空（目标页消费后调用；重复调用安全）。 */
export function consumeReflectLocate(): void {
  if (pending === null) return;
  pending = null;
  emit();
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

function getRevision(): number {
  return revision;
}

/** Hook：订阅当前挂起的定位请求（全域数映页用它决定何时切换选中态）。 */
export function useReflectLocateRequest(): ReflectLocateRequest | null {
  // revision 只作重渲染触发器，真正的值走 live()（含惰性过期判定）。
  useSyncExternalStore(subscribe, getRevision);
  return live()?.request ?? null;
}
