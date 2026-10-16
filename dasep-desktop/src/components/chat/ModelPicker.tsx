import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useModelCatalog, type CatalogModelRow } from "../../hooks/useModelCatalog";
import { activeEffortId, autoEffortOptions, EFFORT_AUTO_ID, effortOptions } from "./catalogView.ts";
import { ICONS, IconCaret } from "../icons";
import home from "../../styles/home.module.scss";
import { friendlyModelError } from "../../services/modelProfile.ts";
import { createRpcClient, type RpcClient } from "../../services/client.ts";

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
 * 列表不是前端写死的：`useModelCatalog()` 走 DSH `session/modelCatalog`，
 * 即用户配好凭据的 provider 与其真实可用模型（含 reasoning 档位）。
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

/** 鼠标从模型行 / 面板移出后，多久才收起详情（跨缝桥接）。 */
const DETAIL_LEAVE_MS = 180;

export default function ModelPicker({
  onOpenSettings,
  sessionId,
}: {
  onOpenSettings: (page?: string) => void;
  /** 当前真实会话 id：传入时把模型选择同步到该会话（selectModel）；缺省只写本地指针。 */
  sessionId?: string | null;
}) {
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

  const { groups, failures, current, currentRow, status, error, reload, select, applying, applyError } =
    useModelCatalog();

  /** 推理档模式（config.yml reasoningEffortMode，缺省 auto）。 */
  const [effortMode, setEffortMode] = useState<"auto" | "manual">("auto");
  /** 手动档 id（config.yml reasoningEffortManual）。 */
  const [manualEffort, setManualEffort] = useState<string | undefined>(undefined);

  // 挂载时读一次当前策略（弹层打开期间不会有人改 yml，读一次足够；改动经本弹窗写入）。
  useEffect(() => {
    let alive = true;
    void client
      .getDesktopConfig()
      .then((cfg) => {
        if (!alive) return;
        const mode = cfg.reasoningEffortMode === "manual" ? "manual" : "auto";
        const manualRaw = cfg.reasoningEffortManual;
        setEffortMode(mode);
        setManualEffort(typeof manualRaw === "string" && manualRaw !== "" ? manualRaw : undefined);
      })
      .catch(() => {
        /* 读不到配置按 auto 兜底（与 host 口径一致），不弹错 */
      });
    return () => {
      alive = false;
    };
  }, []);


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
    setOpen(true);
    closeDetail();
  };

  // 按钮文字：目录里的显示名 → 回落 provider/model → 什么都没读到时给个占位
  const label =
    currentRow?.model.name ??
    (current !== null ? `${current.provider}/${current.model}` : status === "loading" ? "读取中…" : "选择模型");
  // tooltip 里的档位：优先用目录声明的显示名（如「高」），声明里找不到再亮原 id
  const activeEffort = activeEffortId(current, currentRow?.model);
  const effortLabel =
    activeEffort === null
      ? undefined
      : (effortOptions(currentRow?.model).find((e) => e.id === activeEffort)?.name ?? activeEffort);
  const effortTip =
    effortMode === "auto"
      ? " · 推理 自动"
      : effortLabel === undefined
        ? ""
        : ` · 推理 ${effortLabel}`;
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
  // 思考强度行上显示的名字：Auto 模式显示「自动」；手动模式用目录显示名（优先），
  // 生效档位 = config 手动档（manualEffort，策略真源）?? 会话显式选择 ?? 目录默认
  const detailEffortName =
    effortMode === "auto"
      ? "自动"
      : (manualEffort ?? detailActiveEffort) === null
        ? undefined
        : (detailEfforts.find((e) => e.id === (manualEffort ?? detailActiveEffort))?.name ??
          (manualEffort ?? detailActiveEffort));

  /** 悬停模型行：把详情面板定位到主弹层左侧、与该行齐顶（弹层贴屏幕右缘，只能向左弹）。
   *  面板恒弹（模型名 + 描述 + 思考强度行）：思考强度是**全局模式**（config 的 auto/manual），
   *  不是模型能力声明——模型没声明档位时子菜单只有「自动」一项，Auto 恒可选。 */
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

  /** 点档位：手动档 → 下发 selectModel + 写 config manual；Auto → 只写 config auto、
      并对该模型重发 selectModel（**不带 effort**，DSH 落 defaultEffort 底值，host 每请求覆盖）。 */
  const pickEffort = (effortId: string) => {
    if (detailRow === null || applying) return;
    if (effortId === EFFORT_AUTO_ID) {
      setEffortMode("auto");
      void client
        .setDesktopConfig({ reasoningEffortMode: "auto" })
        .catch(() => { /* 写失败不阻断切换：host 缺省即 auto，语义一致 */ });
      // Auto 不进 selectModel（DSH 会抛 UNSUPPORTED_REASONING_EFFORT）：下发模型本身即可，
      // 不带 reasoningEffort → DSH 用目录 defaultEffort 作合法底值，由 host 每请求覆盖。
      void select({ provider: detailRow.provider, model: detailRow.model.id }, sessionId ?? undefined);
      return;
    }
    setEffortMode("manual");
    setManualEffort(effortId);
    void client
      .setDesktopConfig({ reasoningEffortMode: "manual", reasoningEffortManual: effortId })
      .catch(() => { /* 写失败不阻断切换 */ });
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
                  {status === "loading" ? (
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
                <div className={home.modelList}>
                  {groups.map((group) => (
                    <div className={home.modelGroup} key={group.id}>
                      <div
                        className={home.modelGroupHead}
                        title={`provider 路由 ${group.id}`}
                      >
                        {group.name}
                      </div>
                      {group.models.map((model) => {
                        const on = current !== null && current.provider === group.id && current.model === model.id;
                        return (
                          <div
                            className={on ? `${home.mi} ${home.on}` : home.mi}
                            key={model.id}
                            onMouseEnter={(e) => hoverRow({ provider: group.id, providerName: group.name, model }, e.currentTarget)}
                            onClick={() => {
                              void select(
                                {
                                  provider: group.id,
                                  model: model.id,
                                  ...(model.reasoning?.defaultEffort === undefined
                                    ? {}
                                    : { reasoningEffort: model.reasoning.defaultEffort }),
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
                  ))}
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
                    思考强度行恒显示（Auto 是全局模式，恒可选）；模型**声明了**档位时子菜单才
                    追加具体档位（读不到 = 只有自动，见 catalogView.ts#autoEffortOptions）。 */}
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
                <div
                  className={home.modelDetailRow}
                  title="选择该模型的推理档位"
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    setEffortTop((v) => (v === null ? Math.max(8, r.top - 6) : null));
                  }}
                >
                  <span>思考强度</span>
                  <span className={home.modelDetailVal}>
                    {detailEffortName ?? "自动"}
                    <IconCaret />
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
                  // 高亮：Auto 模式只勾「自动」；手动模式勾当前生效档位（activeEffortId，
                  // 点手动档会经 select 写进 ModelSelection.reasoningEffort，故两者一致）。
                  const on =
                    effortMode === "auto"
                      ? effort.id === EFFORT_AUTO_ID
                      : (manualEffort ?? detailActiveEffort) === effort.id;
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
