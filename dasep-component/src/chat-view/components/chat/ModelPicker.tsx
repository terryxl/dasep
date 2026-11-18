import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useModelCatalog, type CatalogModelRow } from "../../hooks/useModelCatalog"
import { getModelLabel, setModelLabel, setModelSelection } from "../../store/modelStore";
import type { ModelSelection } from "../../services/types";
import { activeEffortId, autoEffortOptions, EFFORT_AUTO_ID, effortOptions, providerLabel } from "./catalogView.ts";
import { modelButtonLabel } from "./modelButtonLabel.ts";
import { ICONS, IconCaret } from "@dasep-ai/component"
import home from "../../styles/home.module.scss";
import { friendlyModelError } from "../../services/modelProfile.ts";
import { createRpcClient, type RpcClient } from "../../services/client.ts";
import { getDefaultLogger } from '@dasep-ai/common'
import {
  conversationKey,
  whenSessionStateReady,
  useSessionStateLease,
  type SessionScope,
} from "../../store/sessionStateStore.ts";
const log = getDefaultLogger("dasep-ui.model-picker")

/**
 * 模型选择：工具条最右。
 *
 * 触发按钮 = 图标 + 当前模型名（最多 4 字宽，超出隐藏，完整名看 tooltip）；
 * 点击在右上方弹出 DSH 真实模型目录：按 provider 分组列出可用模型，
 * 底部固定「配置自定义模型」。弹层用 Portal 挂到 body 并 fixed 定位，
 * 绕开 .composer 的 overflow:hidden 裁剪。
 *
 * **悬停详情面板**（参照 DeepSeek 官方客户端的交互）：悬停模型行 → 在弹层**左侧**
 * 弹出详情面板（弹层贴屏幕右缘，向右没有空间），含模型名 / 描述；模型**声明了
 * 推理档位**时再有「思考强度」行，点击向左再弹一级档位子菜单（动态渲染
 * `reasoning.efforts`，读不到 = 不支持 = 不出现该行，见 `catalogView.ts#effortOptions`）。
 * 点档位 = 对该模型下发 `session/selectModel`（模型不同则连模型一起切）。
 * 两级面板与主弹层之间留 180ms 桥接计时器，鼠标跨缝不闪断。
 *
 * 列表不是前端写死的：`useModelCatalog(open)` 走 DSH `session/modelCatalog`，
 * 即用户配好凭据的 provider 与其真实可用模型（含 reasoning 档位）。
 * **只在弹层打开时才拉**（`session/modelCatalog` + `settings/describe` 都很重）；
 * 关闭态按钮文案用 modelStore 上次的显示名兜底，不会因为不加载目录而变成「选择模型」。
 *
 * **只列用户自己配的路由**：钩子已按「已声明路由」（`llm-pi-ai.providers` 的 key）
 * 过滤过一轮，DSH 基座自带的 `deepseek-official` / `deepseek-account` 不会出现在
 * 这里（口径与设置页「已配置的模型」一致，理由见 `components/chat/catalogView.ts`）。
 * 所以分组的抬头直接写真实 provider 名 —— 列表里已经没有"不是用户配的东西"了。
 */

/** 设置弹窗菜单路由键（settingsMenu 中 `model` = 模型与智能，见 SettingsModal PAGES）。 */
const MODEL_MENU_ID = "model";

/** config 桥客户端（与 useModelCatalog 同款模块级单例）。 */
const client: RpcClient = createRpcClient();

/** 空态里给用户的下一步指引（设置弹窗的菜单名）。 */
const SETTINGS_LABEL = "设置 → 模型与智能";

/** 悬停详情面板宽度（与 .model-detail 的 width 同步改）。 */
const DETAIL_W = 216;

/** 档位子菜单宽度（与 .model-effort-pop 的 width 同步改）。 */
const EFFORT_W = 148;

/** 面板间距（与 scss 里的偏移一致）。 */
const PANEL_GAP = 8;

/** 上下文窗口格式化（详情面板行用）：整数 K/M，去掉多余的 .0 —— 200000→「200K」、32768→「32.8K」。 */
function fmtContextWindow(v: number): string {
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(v);
}

/**
 * 把 session_meta.model 列里的 JSON 字符串解析成 ModelSelection（脏值返回 null）。
 * 校验 provider/model 非空；reasoningEffort 可选（非空字符串才收）。
 */
function parseSessionModel(raw: string): ModelSelection | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== 'object' || value === null) return null
    const v = value as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
    if (typeof v.provider !== 'string' || !v.provider) return null
    if (typeof v.model !== 'string' || !v.model) return null
    return {
      provider: v.provider,
      model: v.model,
      ...(typeof v.reasoningEffort === 'string' && v.reasoningEffort !== '' ? { reasoningEffort: v.reasoningEffort } : {}),
    }
  } catch {
    return null
  }
}

/** 鼠标从模型行 / 面板移出后，多久才收起详情（跨缝桥接）。 */
const DETAIL_LEAVE_MS = 180;

export default function ModelPicker({
  onOpenSettings,
  sessionId,
  scope = "main",
  fallbackModel = null,
}: {
  onOpenSettings: (page?: string) => void;
  /** 当前真实会话 id：传入时把模型选择同步到该会话（selectModel）；缺省只写本地指针。 */
  sessionId?: string | null;
  /** 窗口归属（主任务对话 / 员工单聊 / 群聊），决定读哪个会话状态实例；共用组件靠它隔离。 */
  scope?: SessionScope;
  /** 会话上一轮实际使用的模型：会话库没存模型、目录又未加载时的按钮回显兜底。 */
  fallbackModel?: ModelSelection | null;
}) {
  const sid = sessionId ?? null;
  const stateKey = conversationKey(scope, sid);
  useSessionStateLease(stateKey, sid, true, scope === "main");
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const btnRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  // 悬停详情面板 + 档位子菜单（都是 Portal 里的兄弟节点，outside-click 要单独判）
  const detailRef = useRef<HTMLDivElement>(null);
  const effortRef = useRef<HTMLDivElement>(null);
  const leaveTimer = useRef<number | null>(null);
  const [detail, setDetail] = useState<{ top: number; left: number } | null>(null);
  const [detailRow, setDetailRow] = useState<CatalogModelRow | null>(null);
  /** 档位子菜单的 top（与「思考强度」行齐顶）；`null` = 收起。 */
  const [effortTop, setEffortTop] = useState<number | null>(null);
  /** 已折叠的 provider 分组（key = provider 路由 id）。**默认空表 = 全部展开**。 */
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  /** 模型列表滚动容器 + 当前模型所在行（打开弹层后把当前模型滚进视野）。 */
  const listRef = useRef<HTMLDivElement>(null);
  const activeRowRef = useRef<HTMLDivElement | null>(null);

  // 模型目录（`session/modelCatalog` + `settings/describe`）只在**下拉打开时**才加载：
  // 前者要遍历所有 provider 逐个 listModels、后者拉全量设置，是进对话页最重的一对请求，
  // 而工具条上只需要一个名字。关闭态用 modelStore 里上次的显示名兜底（见 fallbackName）。
  const { groups, failures, current, currentRow, status, error, reload, select, applying, applyError, contextWindows } =
    useModelCatalog(open, fallbackModel);

  /**
   * 目录未加载时按钮文案兜底：上次展示过的显示名，**按当前 current 校验**
   * （modelStore#getModelLabel 内部比对 provider/model，旧模型的名字不会串到新模型上）。
   *
   * 2026-11-06 修：原来写成 useState(() => getModelLabel(getModelSelection()))，
   * 只在 ModelPicker 挂载时算一次。切换会话时 Chat / Composer / ModelPicker 都不重建，
   * 会话模型回显又是异步的（getSessionMeta → select → setModelSelection），按钮就一直
   * 端着上一个会话的名字，直到点开下拉把目录拉回来才「突然变对」。改成随 current
   * 派生的响应式值后，回显一到就立刻显示新会话模型。
   */
  const fallbackName = useMemo(() => getModelLabel(current), [current]);

  // 目录读到当前模型后记下显示名，供下次冷启动（还没打开过下拉）兜底
  useEffect(() => {
    if (current === null || currentRow === null) return;
    setModelLabel(current, currentRow.model.name);
  }, [current, currentRow]);

  /** 每个模型各自的档位策略（key = `provider:model`，与 config defaultModels.llm.id 同格式）。
   *  值 = `auto`（该模型走自动判定）| 具体档位（手动）；**模型没写 = 用目录 defaultEffort，不干预**。
   *  没有全局 mode（2026-10-17 去掉 reasoningEffortMode：全局开关会让「给 A 设 auto → 全部被覆盖」）。 */
  const [effortByModel, setEffortByModel] = useState<Record<string, string>>({});

  /** 模型在 config 里的键（provider:model）。 */
  const modelKey = (row: { provider: string; model: { id: string } }) =>
    `${row.provider}:${row.model.id}`;

  // 挂载时读一次当前策略（弹层打开期间不会有人改 yml，读一次足够；改动经本弹窗写入）。
  useEffect(() => {
    let alive = true;
    void client
      .getDesktopConfig()
      .then((cfg) => {
        if (!alive) return;
        const byModel = cfg.reasoningEffortByModel;
        setEffortByModel(
          byModel !== null && typeof byModel === "object" && !Array.isArray(byModel)
            ? (byModel as Record<string, string>)
            : {},
        );
      })
      .catch(() => {
        /* 读不到配置按空表兜底（模型没设 = 目录默认，与 host 口径一致），不弹错 */
      });
    return () => {
      alive = false;
    };
  }, []);

  // 对话级模型回显（2026-11-14 用户口径）：**只有用户在输入框下面主动选模型才允许
  // 调 `sessionMeta/setModel` 写库**。切进一个对话只是「读回显」，绝不能顺手写一次库：
  //  - 库里有值 → 只做本地指针回显 + `session/selectModel` 下发（把该会话存的模型装到
  //    DSH 会话，保证对话级模型生效），**不调 setSessionModel**；
  //  - 库里没值 → 清空本地指针，current 自然回落 `catalog.default`（设置·模型与智能
  //    的主模型），不写库、不干预；
  //  - 读库失败 → 保持当前显示，不弹错。
  // `select()` 仍只由用户点击模型时调用（那里才会落库）。
  useEffect(() => {
    if (!sid) return;
    let alive = true;
    void (async () => {
      try {
        // ★ 不再单发 sessionMeta/get：读本对话实例那一行（进会话只加载一次，四个组件共享）。
        const state = await whenSessionStateReady(stateKey, sid);
        if (!alive || state === null) return; // 加载期间窗口切走、实例已销毁 → 放弃回显
        // 读库失败 ≠ 库里没值：前者保持当前显示（不弹错），后者才回落主模型。
        if (!state.metaOk) return;
        const raw = state.pending.model ?? state.meta?.model;
        if (!raw) {
          setModelSelection(null); // 取不到对话模型 → 全部走主模型（默认配置）
          return;
        }
        const parsed = parseSessionModel(raw);
        if (!parsed) return;
        setModelSelection(parsed);
        await client.selectModel({
          sessionId: sid,
          provider: parsed.provider,
          model: parsed.model,
          ...(parsed.reasoningEffort === undefined ? {} : { reasoningEffort: parsed.reasoningEffort }),
        });
      } catch (e) {
        /* 读库/下发失败不干预当前显示（目录当前/默认兜底），不弹错 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [stateKey, sid]);


  const closeDetail = () => {
    setDetail(null);
    setDetailRow(null);
    setEffortTop(null);
  };

  const scheduleCloseDetail = () => {
    if (leaveTimer.current !== null) window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(closeDetail, DETAIL_LEAVE_MS);
  };

  const cancelCloseDetail = () => {
    if (leaveTimer.current !== null) {
      window.clearTimeout(leaveTimer.current);
      leaveTimer.current = null;
    }
  };

  // 卸载时兜底清计时器
  useEffect(() => cancelCloseDetail, []);

  // 打开期间：点击外部 / Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target)) return;
      // 弹层与两块悬停面板都是 Portal 到 body 的，不在触发按钮子树里，得逐个判
      if (popRef.current?.contains(target)) return;
      if (detailRef.current?.contains(target)) return;
      if (effortRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("click", onDoc);
    window.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("click", onDoc);
      window.removeEventListener("keydown", onEsc);
    };
  }, [open]);

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.top, right: window.innerWidth - r.right });
    // 每次打开都回到「全部展开」（折叠状态只是本次浏览用的临时态，不跨次记忆）
    setCollapsedGroups({});
    setOpen(true);
    closeDetail();
  };

  /** 折叠/展开一个 provider 分组。折叠后该组模型行隐藏；若正悬停着该组的行，顺手收起详情面板。 */
  const toggleGroup = (groupId: string) => {
    setCollapsedGroups((prev) => {
      const next = { ...prev, [groupId]: prev[groupId] !== true };
      if (next[groupId] === true && detailRow !== null && detailRow.provider === groupId) closeDetail();
      return next;
    });
  };

  /**
   * 打开弹层后把**当前选中模型**滚进列表视野（列表有滚动，当前模型可能落在可视区外）。
   * 目录是异步拉的，`groups` 变了会再跑一次；只滚 `.model-list` 内部，不牵动页面。
   * 用矩形差算，而不是 offsetTop：`.model-pop` 是 fixed + translateY(-100%)，
   * offsetParent 链算出来的位置不可靠。
   */
  useEffect(() => {
    if (!open) return;
    const list = listRef.current;
    const row = activeRowRef.current;
    if (list === null || row === null) return;
    const listRect = list.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    if (rowRect.top >= listRect.top && rowRect.bottom <= listRect.bottom) return; // 已在视野内
    list.scrollTop += rowRect.top - listRect.top - (listRect.height - rowRect.height) / 2;
  }, [open, groups, collapsedGroups, current]);

  // 按钮文字：目录正式名 → 已按 current 校验的上次显示名 → 当前模型 id → 占位。
  // 判定收口在 modelButtonLabel.ts（纯函数，tests/model-button-label.test.ts 守护），
  // 避免「切换会话后按钮还显示上一个会话模型、点开下拉才变回来」再次发生。
  const label = modelButtonLabel({
    current,
    catalogName: currentRow?.model.name ?? null,
    remembered: fallbackName,
    status,
  });
  // tooltip 里的档位：优先用目录声明的显示名（如「高」），声明里找不到再亮原 id
  const activeEffort = activeEffortId(current, currentRow?.model);
  const effortLabel =
    activeEffort === null
      ? undefined
      : (effortOptions(currentRow?.model).find((e) => e.id === activeEffort)?.name ?? activeEffort);
  const effortTip =
    (() => {
      if (currentRow === undefined || currentRow === null) return "";
      const entry = effortByModel[modelKey(currentRow)];
      if (entry === EFFORT_AUTO_ID) return " · 推理 自动";
      if (entry !== undefined && entry !== "") {
        const n = effortOptions(currentRow.model).find((e) => e.id === entry)?.name;
        return n === undefined ? ` · 推理 ${entry}` : ` · 推理 ${n}`;
      }
      // 没在表里：会话/目录生效档位（模型不支持档位时 activeEffort 为 null → 不显示）
      return effortLabel === undefined ? "" : ` · 推理 ${effortLabel}`;
    })();
  const empty = groups.length === 0;

  // 详情面板里那行的生效档位：正在看的就是当前模型 → 用显式选择；否则按目录默认值展示
  const detailActiveEffort =
    detailRow === null
      ? null
      : activeEffortId(
          current !== null && current.provider === detailRow.provider && current.model === detailRow.model.id
            ? current
            : null,
          detailRow.model,
        );
  const detailEfforts = effortOptions(detailRow?.model);
  // 子菜单 = Auto（固定首项）+ 模型实际声明档位（模型不支持档位时整行隐藏，不造默认）。
  const menuEfforts = autoEffortOptions(detailEfforts);
  // 悬停模型的上下文窗口（模型档案随模型保存的 contextWindow；未声明 → 不显示该行）。
  const detailContextWindow =
    detailRow === null ? undefined : contextWindows.get(modelKey(detailRow));
  // 思考强度行上显示的名字：该模型在表里的策略（effortByModel[key]）——
  // 'auto' → 「自动」；具体档位 → 档位名；**没写 → 回落会话/目录生效档位（detailActiveEffort）**。
  // 防御：空值/非法值按「没设」处理，绝不把 'auto' 当档位下发给 DSH（会 UNSUPPORTED_REASONING_EFFORT）。
  const rawByModel = detailRow === null ? undefined : effortByModel[modelKey(detailRow)];
  const detailEffortName =
    rawByModel === EFFORT_AUTO_ID
      ? "自动"
      : rawByModel !== undefined && rawByModel !== ""
        ? (detailEfforts.find((e) => e.id === rawByModel)?.name ?? rawByModel)
        : detailActiveEffort === null
          ? undefined
          : (detailEfforts.find((e) => e.id === detailActiveEffort)?.name ?? detailActiveEffort);

  /** 悬停模型行：把详情面板定位到主弹层左侧、与该行齐顶（弹层贴屏幕右缘，只能向左弹）。
   *  面板恒弹（模型名 + 描述 + 思考强度行）：思考强度是**每个模型自己的策略**（config
   *  reasoningEffortByModel，值 auto/档位/没写=目录默认），不是全局模式——模型没声明档位时
   *  子菜单只有「自动」一项。 */
  const hoverRow = (row: CatalogModelRow, el: HTMLElement) => {
    cancelCloseDetail();
    const pop = popRef.current?.getBoundingClientRect();
    if (pop === undefined) return;
    const r = el.getBoundingClientRect();
    setDetailRow(row);
    setEffortTop(null);
    setDetail({
      top: Math.max(8, r.top - 6),
      left: pop.left - DETAIL_W - PANEL_GAP,
    });
  };

  /** 点档位：写**该模型自己的策略**（reasoningEffortByModel 合并写整表，不覆盖别的模型）。
   *  自动 → 该模型走 host 自动判定（effort-router 查表='auto' 时按文本选档）——
   *      select **不带 effort**（DSH 用目录 defaultEffort 作合法底值，由 host 每请求覆盖）；
   *  具体档位 → 手动档，select 带 effort 落 DSH 会话（host 查表=档位时同样覆盖，双保险）。 */
  const pickEffort = (effortId: string) => {
    if (detailRow === null || applying) return;
    const key = modelKey(detailRow);
    // 合并写 per-model 表（patchConfigFile 是浅合并，必须带上完整表，否则清掉别的模型档位）
    const nextByModel = { ...effortByModel, [key]: effortId };
    setEffortByModel(nextByModel);
    void client
      .setDesktopConfig({ reasoningEffortByModel: nextByModel })
      .catch(() => { /* 写失败不阻断切换 */ });
    if (effortId === EFFORT_AUTO_ID) {
      // 自动不进 selectModel（DSH 会抛 UNSUPPORTED_REASONING_EFFORT）：下发模型本身即可，
      // 不带 reasoningEffort → DSH 用目录 defaultEffort 作合法底值，由 host 每请求自动判定覆盖。
      void select({ provider: detailRow.provider, model: detailRow.model.id }, sessionId ?? undefined);
      return;
    }
    void select(
      { provider: detailRow.provider, model: detailRow.model.id, reasoningEffort: effortId },
      sessionId ?? undefined,
    );
  };

  return (
    <>
      <div
        className={
          open ? `${home.tool} ${home.modelTool} ${home.open}` : `${home.tool} ${home.modelTool}`
        }
        id="modelTool"
        ref={btnRef}
        title={`当前模型：${label}${effortTip}`}
        onClick={toggle}
      >
        {ICONS["sparkles"]}
        <span className={home.modelName}>{label}</span>
        <IconCaret />
      </div>
      {open &&
        pos &&
        createPortal(
          <>
            <div
              ref={popRef}
              className={home.modelPop}
              style={{ top: pos.top, right: pos.right }}
              onMouseLeave={scheduleCloseDetail}
            >
              {empty ? (
                <div className={home.modelNote}>
                  {/* `idle` 也算加载中：目录改为打开才拉，开的第一帧 status 还是 idle，
                      不并进来会先闪一下「还没配置模型」再变「正在读取」。 */}
                  {status === "loading" || status === "idle" ? (
                    "正在读取 DSH 模型目录…"
                  ) : error !== null ? (
                    <>
                      <span className={home.modelNoteBad}>读取失败</span>
                      <span className={home.modelNoteMsg} title={friendlyModelError(error)}>
                        {friendlyModelError(error)}
                      </span>
                      <button className={home.modelRetry} onClick={reload}>
                        重试
                      </button>
                    </>
                  ) : (
                    <>
                      <span className={home.modelNoteBad}>还没配置模型</span>
                      <span className={home.modelNoteMsg}>
                        在「{SETTINGS_LABEL}」里添加一个模型，它就会出现在这里
                      </span>
                    </>
                  )}
                </div>
              ) : (
                <div className={home.modelList} ref={listRef}>
                  {groups.map((group) => {
                    const collapsed = collapsedGroups[group.id] === true;
                    return (
                    <div className={home.modelGroup} key={group.id}>
                      {/* 组头 = 折叠/展开开关：点击收起或展开该 provider 下的模型行；
                          箭头只在悬停时出现（不占常驻视线，见 .model-group-caret）。
                          默认全部展开（collapsedGroups 每次打开清空）。 */}
                      <div
                        className={home.modelGroupHead}
                        title={`provider 路由 ${group.id}（点击${collapsed ? "展开" : "折叠"}）`}
                        data-collapsed={collapsed ? "true" : "false"}
                        onClick={() => toggleGroup(group.id)}
                      >
                        {providerLabel(group)}
                        <span className={home.modelGroupCaret}>
                          <IconCaret />
                        </span>
                      </div>
                      {!collapsed && group.models.map((model) => {
                        const on = current !== null && current.provider === group.id && current.model === model.id;
                        return (
                          <div
                            className={on ? `${home.mi} ${home.on}` : home.mi}
                            key={model.id}
                            ref={
                              on
                                ? (node) => {
                                    activeRowRef.current = node;
                                  }
                                : undefined
                            }
                            onMouseEnter={(e) => hoverRow({ provider: group.id, providerName: providerLabel(group), model }, e.currentTarget)}
                            onClick={() => {
                              // 切模型：带该模型自己的策略——'auto' → 不带 effort（host 自动判定，
                              // DSH 用 defaultEffort 作合法底值）；具体档位 → 带；没写 → 目录 defaultEffort。
                              // 各模型各用各的档位策略，互不串。
                              log.info("用户切换模型", { op: "select-model", where: "components/chat/ModelPicker.tsx#modelRowClick", fields: { provider: group.id, model: model.id } });
                              const entry = effortByModel[`${group.id}:${model.id}`];
                              const effort =
                                entry !== undefined &&
                                entry !== "" &&
                                entry !== EFFORT_AUTO_ID
                                  ? entry
                                  : undefined;
                              const defaultEffort = model.reasoning?.defaultEffort;
                              void select(
                                {
                                  provider: group.id,
                                  model: model.id,
                                  ...(effort !== undefined
                                    ? { reasoningEffort: effort }
                                    : defaultEffort === undefined
                                      ? {}
                                      : { reasoningEffort: defaultEffort }),
                                },
                                sessionId ?? undefined,
                              );
                              setOpen(false);
                            }}
                          >
                            {ICONS["sparkles"]}
                            <span className={home.miName}>{model.name}</span>
                            {on && activeEffort !== null && (
                              <span className={home.miMeta}>{effortLabel}</span>
                            )}
                            {on && <span className={home.miCheck}>{ICONS["check"]}</span>}
                          </div>
                        );
                      })}
                    </div>
                    );
                  })}
                </div>
              )}

              {/* 读目录时的局部失败（如某个 provider 缺 Key）——不挡用，提示一下 */}
              {failures.length > 0 && (
                <div
                  className={home.modelFail}
                  title={failures.map((f) => `${f.name}（${f.id}）：${friendlyModelError(f.message)}`).join("\n")}
                >
                  {failures.length} 个 provider 取不到模型
                </div>
              )}
              {/* 同步给 DSH 的状态（当前对话页还没有真实会话，通常不出现） */}
              {applying && <div className={home.modelFail}>正在同步到 DSH…</div>}
              {applyError !== null && (
                <div className={`${home.modelFail} ${home.modelFailBad}`} title={friendlyModelError(applyError)}>
                  同步失败：{friendlyModelError(applyError)}
                </div>
              )}

              <div
                className={home.modelCfg}
                onClick={() => {
                  setOpen(false);
                  onOpenSettings(MODEL_MENU_ID);
                }}
              >
                {ICONS["gear"]}
                <span>配置自定义模型</span>
              </div>
            </div>

                {/* 悬停详情面板：主弹层左侧（fixed 独立定位），内容 = 模型名 / 描述 / 思考强度入口。
                    思考强度行：**模型声明了档位**才可点（点开档位子菜单）；模型无档位声明
                    （intern-s1 等）→ 整行禁用（无下拉箭头、点击无反应、置灰）——Auto 是全局
                    模式仍生效（host 每请求判定），但手动选档位对该模型没有意义，不给误导性入口。 */}
            {detail !== null && detailRow !== null && (
              <div
                ref={detailRef}
                className={home.modelDetail}
                style={{ top: detail.top, left: detail.left }}
                onMouseEnter={cancelCloseDetail}
                onMouseLeave={scheduleCloseDetail}
              >
                <div className={home.modelDetailName}>{detailRow.model.name}</div>
                {detailRow.model.description !== undefined && (
                  <div className={home.modelDetailDesc}>{detailRow.model.description}</div>
                )}
                {/* 上下文窗口行（静态信息，不可点）：模型档案里随模型保存的 contextWindow；
                    未声明 → 不显示。放在「思考强度（自动）」行上面（2026-11-05）。 */}
                {detailContextWindow !== undefined && (
                  <div
                    className={`${home.modelDetailRow} ${home.modelDetailRowStatic}`}
                    title="该模型的上下文窗口（随模型一起保存在档案里）"
                  >
                    <span>上下文窗口</span>
                    <span className={home.modelDetailVal}>{fmtContextWindow(detailContextWindow)}</span>
                  </div>
                )}
                <div
                  className={`${home.modelDetailRow}${
                    detailEfforts.length === 0 ? ` ${home.modelDetailRowDisabled}` : ""
                  }`}
                  title={
                    detailEfforts.length === 0
                      ? "该模型不支持推理档位，按自动档运行"
                      : "选择该模型的推理档位"
                  }
                  onClick={
                    detailEfforts.length === 0
                      ? undefined
                      : (e) => {
                          const r = e.currentTarget.getBoundingClientRect();
                          setEffortTop((v) => (v === null ? Math.max(8, r.top - 6) : null));
                        }
                  }
                >
                  <span>思考强度</span>
                  <span className={home.modelDetailVal}>
                    {detailEffortName ?? "自动"}
                    {detailEfforts.length > 0 && <IconCaret />}
                  </span>
                </div>
              </div>
            )}

            {/* 档位子菜单：详情面板再往左一级、与「思考强度」行齐顶；点档位对该模型重发
                selectModel（面板不关，看对号移动）。 */}
            {effortTop !== null && detail !== null && detailRow !== null && (
              <div
                ref={effortRef}
                className={home.modelEffortPop}
                style={{ top: effortTop, left: detail.left - EFFORT_W - PANEL_GAP }}
                onMouseEnter={cancelCloseDetail}
                onMouseLeave={scheduleCloseDetail}
              >
                {menuEfforts.map((effort) => {
                  // 高亮：勾「该模型自己的策略」——'auto' 勾「自动」；具体档位勾对应档位；
                  // 没写回落会话/目录生效档位（detailActiveEffort）。各模型独立，互不串。
                  const entry = effortByModel[modelKey(detailRow)];
                  const on =
                    entry === EFFORT_AUTO_ID
                      ? effort.id === EFFORT_AUTO_ID
                      : entry !== undefined && entry !== ""
                        ? entry === effort.id
                        : detailActiveEffort === effort.id;
                  return (
                    <div
                      className={on ? `${home.mi} ${home.on}` : home.mi}
                      key={effort.id}
                      title={effort.name === effort.id ? effort.id : `${effort.name}（${effort.id}）`}
                      onClick={() => pickEffort(effort.id)}
                    >
                      <span className={home.miName}>{effort.name}</span>
                      {on && <span className={home.miCheck}>{ICONS["check"]}</span>}
                    </div>
                  );
                })}
              </div>
            )}
          </>,
          document.body,
        )}
    </>
  );
}
